/**
 * antibiotic-rule-fleet · 通道健康监控器（Task #17 · M2）
 *
 * 设计目标：
 *  - 每 30 秒（可配）轮询一次 ChannelRegistry 中所有 adapter 的 health()
 *  - 将快照写入 health_log 表（Postgres or in-memory）
 *  - 提供 start() / stop() 控制生命周期
 *  - 提供 getLatestSnapshots() / getHistory() 给 dashboard / 告警用
 *  - 进程退出时优雅停（避免 unref 定时器泄漏）
 *
 * 表结构（health_log）：
 *   id BIGSERIAL PRIMARY KEY
 *   channel TEXT NOT NULL
 *   available BOOLEAN NOT NULL
 *   latency_ms INT NOT NULL
 *   packet_loss REAL NOT NULL
 *   score REAL NOT NULL
 *   error TEXT
 *   checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
 *
 * 集成：
 *  - 中心 API 启动时（apps/center/src/index.ts）调用 startHealthMonitor
 *  - 路由 routes/health.ts 直接调用 getLatestSnapshots 返回
 *  - 测试通过 useFakeTimers 或短 interval（200ms）验证轮询行为
 */

import { computeHealthScore, type ChannelRegistry, type ChannelScoreSnapshot, snapshotAllChannels } from "../domain/channel-scheduler.js";

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export interface HealthMonitorOptions {
  /** 轮询间隔（ms）；默认 30000 */
  intervalMs?: number;
  /** 单次超时（ms）；默认 5000 */
  perCheckTimeoutMs?: number;
  /** 启动后立即执行一次 */
  runImmediately?: boolean;
  /** 注入时间源（测试用） */
  now?: () => Date;
  /** 写入回调（DB / log）；未提供时仅 in-memory */
  onSnapshot?: (snap: ChannelScoreSnapshot & { checked_at: string }) => void | Promise<void>;
  /** logger */
  logger?: (msg: string) => void;
}

export const DEFAULT_HEALTH_INTERVAL_MS = 30000;
export const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 5000;

// ---------------------------------------------------------------------------
// 内存 store（fallback；同时给测试用）
// ---------------------------------------------------------------------------

interface InMemoryHealthLog {
  id: number;
  channel: string;
  available: boolean;
  latency_ms: number;
  packet_loss: number;
  score: number;
  error: string | null;
  checked_at: string;
}

class InMemoryHealthStore {
  private rows: InMemoryHealthLog[] = [];
  private nextId = 1;
  private readonly maxRows: number;
  constructor(maxRows = 1024) {
    this.maxRows = maxRows;
  }
  insert(row: Omit<InMemoryHealthLog, "id">): InMemoryHealthLog {
    const r: InMemoryHealthLog = { ...row, id: this.nextId++ };
    this.rows.push(r);
    if (this.rows.length > this.maxRows) {
      this.rows.splice(0, this.rows.length - this.maxRows);
    }
    return r;
  }
  latestByChannel(): Map<string, InMemoryHealthLog> {
    const out = new Map<string, InMemoryHealthLog>();
    for (const r of this.rows) {
      out.set(r.channel, r);
    }
    return out;
  }
  history(channel?: string, limit = 50): InMemoryHealthLog[] {
    const filtered = channel
      ? this.rows.filter((r) => r.channel === channel)
      : this.rows;
    return filtered.slice(-limit).reverse();
  }
  clear(): void {
    this.rows = [];
    this.nextId = 1;
  }
}

// ---------------------------------------------------------------------------
// HealthMonitor
// ---------------------------------------------------------------------------

export class HealthMonitor {
  private readonly registry: ChannelRegistry;
  private readonly options: Required<Omit<HealthMonitorOptions, "onSnapshot" | "logger">> & {
    onSnapshot?: HealthMonitorOptions["onSnapshot"];
    logger?: HealthMonitorOptions["logger"];
  };
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private running = false;
  private readonly store = new InMemoryHealthStore();

  constructor(registry: ChannelRegistry, options: HealthMonitorOptions = {}) {
    this.registry = registry;
    this.options = {
      intervalMs: options.intervalMs ?? DEFAULT_HEALTH_INTERVAL_MS,
      perCheckTimeoutMs:
        options.perCheckTimeoutMs ?? DEFAULT_HEALTH_CHECK_TIMEOUT_MS,
      runImmediately: options.runImmediately ?? true,
      now: options.now ?? (() => new Date()),
      onSnapshot: options.onSnapshot,
      logger: options.logger,
    };
  }

  /** 启动轮询 */
  start(): void {
    if (this.running) return;
    this.running = true;
    if (this.options.runImmediately) {
      void this.tick();
    }
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.intervalMs);
    // 不阻止进程退出
    this.timer.unref?.();
  }

  /** 停止轮询 */
  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 单次轮询（可独立调用 / 测试） */
  async tick(): Promise<ChannelScoreSnapshot[]> {
    if (this.inFlight) {
      return [];
    }
    this.inFlight = true;
    try {
      // 整体 timeout 防止某个 adapter.health() 卡死
      const timeoutMs = this.options.perCheckTimeoutMs;
      const snapshots = await Promise.race<ChannelScoreSnapshot[]>([
        snapshotAllChannels(this.registry),
        new Promise<ChannelScoreSnapshot[]>((resolve) =>
          setTimeout(() => resolve([]), timeoutMs).unref?.(),
        ),
      ]);

      for (const snap of snapshots) {
        const row: InMemoryHealthLog = this.store.insert({
          channel: snap.name,
          available: snap.available,
          latency_ms: snap.latency_ms,
          packet_loss: snap.packet_loss,
          score: snap.score,
          error: snap.error ?? null,
          checked_at: snap.last_check,
        });
        if (this.options.onSnapshot) {
          try {
            await this.options.onSnapshot({
              ...snap,
              checked_at: row.checked_at,
            });
          } catch (e) {
            this.options.logger?.(
              `[health-monitor] onSnapshot error: ${(e as Error).message}`,
            );
          }
        }
      }
      return snapshots;
    } finally {
      this.inFlight = false;
    }
  }

  /** 通道最新快照 */
  getLatestSnapshots(): ChannelScoreSnapshot[] {
    const map = this.store.latestByChannel();
    return [...map.values()].map((r) => ({
      name: r.channel,
      available: r.available,
      latency_ms: r.latency_ms,
      packet_loss: r.packet_loss,
      score: r.score,
      last_check: r.checked_at,
      error: r.error ?? undefined,
    }));
  }

  /** 通道历史 */
  getHistory(channel?: string, limit = 50): InMemoryHealthLog[] {
    return this.store.history(channel, limit);
  }

  /** 测试用：清空 store */
  clearForTest(): void {
    this.store.clear();
  }

  /** 是否在运行 */
  isRunning(): boolean {
    return this.running;
  }
}

// ---------------------------------------------------------------------------
// 全局默认实例（singleton-ish；测试中可重新创建）
// ---------------------------------------------------------------------------

let defaultMonitor: HealthMonitor | null = null;

export function startHealthMonitor(
  registry: ChannelRegistry,
  options?: HealthMonitorOptions,
): HealthMonitor {
  if (defaultMonitor) {
    defaultMonitor.stop();
  }
  defaultMonitor = new HealthMonitor(registry, options);
  defaultMonitor.start();
  return defaultMonitor;
}

export function stopHealthMonitor(): void {
  if (defaultMonitor) {
    defaultMonitor.stop();
    defaultMonitor = null;
  }
}

export function getDefaultHealthMonitor(): HealthMonitor | null {
  return defaultMonitor;
}

// 重导出常用类型（避免上层多 import）
export type { ChannelScoreSnapshot };
export { computeHealthScore };
