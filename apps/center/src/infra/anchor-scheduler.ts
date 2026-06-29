/**
 * antibiotic-rule-fleet · 锚定 scheduler（M5 多锚定后端定时器）
 *
 * 设计要点：
 *  - 每 10 分钟（默认）调用 AnchorRegistry.register() 锚定当前 audit_root。
 *  - audit_root 来源：抽象的 AuditRootProvider（生产可注入三链审计聚合器）；
 *    本模块不依赖具体三链实现，避免循环依赖（按 Phase 3c 测试驱动设计）。
 *  - 失败处理：
 *      - provider 抛错 → 记录告警事件（onAlert 回调）+ 不阻断下次 tick
 *      - register 抛错 → 同样记录告警；fallback 路径已在 registry 内部处理
 *      - alert rate limit：同 reason 在 5min 内只发一次，避免告警风暴
 *  - 接口：
 *      - start() / stop() / status()
 *      - runOnce()  手动触发一次（测试用）
 *  - 测试钩子：注入 clock（Date.now）与 setTimeout 替代，便于单测不真等 10min
 *
 * 与 M5 锚定管线契约：
 *  - audit-scheduler 在应用启动时由 index.ts start()，由 SIGTERM handler 调 stop()
 *  - 告警事件 payload：{ kind: 'anchor', severity, reason, last_audit_root, attempted_backends, ts }
 */

import type { AnchorBackend, AnchorRegistry, AnchorRecord } from "./anchor-registry.ts";

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 抽象 audit_root 提供者（生产 = 三链聚合器；测试 = mock） */
export interface AuditRootProvider {
  /** 返回当前三链合并的 audit_root；null = 三链尚未就绪，跳过本次 tick */
  getCurrentAuditRoot(): Promise<string | null>;
}

/** 告警事件 */
export interface AnchorAlertEvent {
  kind: "anchor";
  severity: "warning" | "error";
  reason: string;
  last_audit_root: string | null;
  attempted_backends: AnchorBackend[];
  ts: string;
}

export interface AnchorSchedulerOptions {
  /** 锚定间隔（ms）；默认 600_000（10min） */
  intervalMs?: number;
  /** 默认 backend 列表；默认 ["worm", "mock-tsa"]（生产 = ["worm", "rfc3161-tsa"]） */
  backends?: AnchorBackend[];
  /** 告警回调；测试可注入 spy */
  onAlert?: (e: AnchorAlertEvent) => void;
  /** 锚定成功回调；测试可注入 spy */
  onAnchored?: (rec: AnchorRecord) => void;
  /** 时间注入；测试用；默认 () => Date.now() */
  now?: () => number;
  /** setTimeout 注入；测试用；默认 globalThis.setTimeout */
  setTimeoutFn?: typeof setTimeout;
  /** clearTimeout 注入；测试用 */
  clearTimeoutFn?: typeof clearTimeout;
}

export interface AnchorSchedulerStatus {
  running: boolean;
  /** 距上次 tick 多久（ms） */
  ms_since_last_tick: number | null;
  /** 累计 tick 数 */
  tick_count: number;
  /** 累计成功锚定数 */
  anchored_count: number;
  /** 累计失败数 */
  failed_count: number;
  /** 最后一次锚定的 audit_root */
  last_audit_root: string | null;
  /** 最后一次告警原因 */
  last_alert_reason: string | null;
}

// ---------------------------------------------------------------------------
// 默认 provider：固定 root（便于测试）
// ---------------------------------------------------------------------------

export class FixedAuditRootProvider implements AuditRootProvider {
  constructor(private readonly root: string | null) {}
  async getCurrentAuditRoot(): Promise<string | null> {
    return this.root;
  }
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

export class AnchorScheduler {
  private readonly registry: AnchorRegistry;
  private readonly provider: AuditRootProvider;
  private readonly intervalMs: number;
  private readonly backends: AnchorBackend[];
  private readonly onAlert?: (e: AnchorAlertEvent) => void;
  private readonly onAnchored?: (rec: AnchorRecord) => void;
  private readonly now: () => number;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private lastTickAt: number | null = null;
  private tickCount = 0;
  private anchoredCount = 0;
  private failedCount = 0;
  private lastAuditRoot: string | null = null;
  private lastAlertReason: string | null = null;
  /** 告警 rate limit：reason -> 上次告警时间 */
  private readonly alertCache = new Map<string, number>();
  private readonly alertRateLimitMs = 5 * 60 * 1000;

  constructor(registry: AnchorRegistry, provider: AuditRootProvider, opts: AnchorSchedulerOptions = {}) {
    this.registry = registry;
    this.provider = provider;
    this.intervalMs = opts.intervalMs ?? 10 * 60 * 1000;
    this.backends = opts.backends ?? ["worm", "mock-tsa"];
    this.onAlert = opts.onAlert;
    this.onAnchored = opts.onAnchored;
    this.now = opts.now ?? (() => Date.now());
    this.setTimeoutFn = opts.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = opts.clearTimeoutFn ?? clearTimeout;
  }

  /** 启动 scheduler（立即执行一次 tick，然后按 interval 周期） */
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.scheduleNext(0);
  }

  /** 停止 scheduler */
  stop(): void {
    this.running = false;
    if (this.timer) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
  }

  /** 手动触发一次 tick（测试 / 紧急场景） */
  async runOnce(): Promise<{ anchored: AnchorRecord[]; alerts: AnchorAlertEvent[] }> {
    const anchored: AnchorRecord[] = [];
    const alerts: AnchorAlertEvent[] = [];
    await this.tick(anchored, alerts);
    return { anchored, alerts };
  }

  /** 当前状态 */
  status(): AnchorSchedulerStatus {
    return {
      running: this.running,
      ms_since_last_tick: this.lastTickAt ? this.now() - this.lastTickAt : null,
      tick_count: this.tickCount,
      anchored_count: this.anchoredCount,
      failed_count: this.failedCount,
      last_audit_root: this.lastAuditRoot,
      last_alert_reason: this.lastAlertReason,
    };
  }

  // -------------------------------------------------------------------------
  // 内部
  // -------------------------------------------------------------------------

  private scheduleNext(delay: number): void {
    if (!this.running) return;
    this.timer = this.setTimeoutFn(() => {
      void this.tick().finally(() => this.scheduleNext(this.intervalMs));
    }, delay);
  }

  private async tick(anchoredOut?: AnchorRecord[], alertsOut?: AnchorAlertEvent[]): Promise<void> {
    this.tickCount += 1;
    this.lastTickAt = this.now();

    let root: string | null;
    try {
      root = await this.provider.getCurrentAuditRoot();
    } catch (e) {
      this.emitAlert(
        {
          severity: "error",
          reason: `provider-error: ${(e as Error)?.message ?? String(e)}`,
          last_audit_root: this.lastAuditRoot,
          attempted_backends: [],
        },
        alertsOut,
      );
      this.failedCount += 1;
      return;
    }

    if (!root) {
      // 三链尚未就绪，跳过本次 tick（不发告警，避免启动期噪声）
      return;
    }
    this.lastAuditRoot = root;

    for (const backend of this.backends) {
      try {
        const rec = await this.registry.register(root, backend, { source: "anchor-scheduler" });
        this.anchoredCount += 1;
        anchoredOut?.push(rec);
        this.onAnchored?.(rec);
      } catch (e) {
        this.failedCount += 1;
        this.emitAlert(
          {
            severity: "error",
            reason: `register-${backend}-failed: ${(e as Error)?.message ?? String(e)}`,
            last_audit_root: root,
            attempted_backends: [backend],
          },
          alertsOut,
        );
      }
    }
  }

  private emitAlert(
    payload: Omit<AnchorAlertEvent, "kind" | "ts">,
    intoArr?: AnchorAlertEvent[],
  ): void {
    const reason = payload.reason;
    const now = this.now();
    const last = this.alertCache.get(reason);
    if (last && now - last < this.alertRateLimitMs) {
      // rate-limited
      return;
    }
    this.alertCache.set(reason, now);
    this.lastAlertReason = reason;
    const ev: AnchorAlertEvent = { ...payload, kind: "anchor", ts: new Date(now).toISOString() };
    intoArr?.push(ev);
    this.onAlert?.(ev);
  }
}