/**
 * antibiotic-rule-fleet · 心跳状态监控器（Task #27 · M4）
 *
 * 设计要点：
 *  - 周期扫描 agent_registry 表，根据 last_heartbeat_at 与当前时间差判定状态：
 *      green   ≤ green_max_age（默认 5 min）
 *      yellow  > green_max_age 且 ≤ red_max_age（默认 30 min）
 *      red     > red_max_age（默认 30 min）
 *      unknown 首次注册但尚无足够数据
 *  - 状态变化时触发告警：
 *      green → yellow → HEARTBEAT_YELLOW 告警
 *      yellow → red    → HEARTBEAT_RED / OFFLINE_TIMEOUT 告警
 *      red → green     → 自动恢复（不发告警，但写恢复事件到 history）
 *  - 告警去重：按 agent_id+alert_type+date_key（与 cert-monitor.ts 风格一致）
 *  - 资源告警：queue_len ≥ 1000 / free_disk_mb < 100 MB → 写入 QUEUE_OVERFLOW / DISK_LOW
 *  - scheduler 友好：支持外部 ticker 主动 tick()（避免长期 sleep 阻塞）
 *  - run loop 可选：调用方决定是否启 daemon（默认仅暴露 tick 逻辑）
 *
 * 与 agent-registry.ts 关系：
 *  - registry → 心跳写入 + alert push
 *  - heartbeat-monitor → 扫描 + 状态计算 + 告警触发
 */

import { randomUUID } from "node:crypto";
import {
  getDefaultAgentRegistry,
  type AgentAlert,
  type AgentRegistryRepo,
  type HeartbeatRecord,
  type HeartbeatStatus,
} from "../infra/agent-registry.js";

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export interface HeartbeatMonitorOptions {
  /** green 阈值：last_heartbeat_at 距 now ≤ green_max_age_s → green */
  greenMaxAgeS?: number;
  /** red 阈值：> red_max_age_s → red（green < yellow < red） */
  redMaxAgeS?: number;
  /** now() 注入（便于单测冻结时间） */
  now?: () => Date;
  /** 注入 repo（默认 InMemoryAgentRegistry） */
  registry?: AgentRegistryRepo;
}

export const DEFAULT_GREEN_MAX_AGE_S = 5 * 60;     // 5 min
export const DEFAULT_RED_MAX_AGE_S = 30 * 60;      // 30 min

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

export class HeartbeatMonitorError extends Error {
  public readonly code: string;
  constructor(message: string, code = "HEARTBEAT_MONITOR_ERROR") {
    super(message);
    this.name = "HeartbeatMonitorError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// 状态机
// ---------------------------------------------------------------------------

/**
 * 根据 last_heartbeat_at 与当前时间差判定状态。
 *  - 缺失 last_heartbeat_at 视为 unknown（首次注册且尚无心跳的边角情况）
 *  - 正常路径：last_heartbeat_at 距 now 的 age 决定 green / yellow / red
 */
export function classifyHeartbeatStatus(
  record: HeartbeatRecord,
  now: Date,
  greenMaxAgeS: number,
  redMaxAgeS: number,
): HeartbeatStatus {
  if (!record || !record.last_heartbeat_at) return "unknown";
  const ageS = (now.getTime() - new Date(record.last_heartbeat_at).getTime()) / 1000;
  if (ageS <= greenMaxAgeS) return "green";
  if (ageS <= redMaxAgeS) return "yellow";
  return "red";
}

// ---------------------------------------------------------------------------
// 状态变更事件
// ---------------------------------------------------------------------------

export type StatusChangeKind = "ESCALATE" | "RECOVER" | "NO_CHANGE";

export interface StatusChange {
  agent_id: string;
  hospital_id: string;
  prev_status: HeartbeatStatus;
  next_status: HeartbeatStatus;
  kind: StatusChangeKind;
  age_s: number;
  detected_at: string;
  message: string;
}

export interface HeartbeatScanResult {
  scanned: number;
  by_status: Record<HeartbeatStatus, number>;
  changes: StatusChange[];
  alerts_added: number;
  alerts: AgentAlert[];
}

// ---------------------------------------------------------------------------
// 监控器
// ---------------------------------------------------------------------------

export class HeartbeatMonitor {
  private readonly registry: AgentRegistryRepo;
  private readonly greenMaxAgeS: number;
  private readonly redMaxAgeS: number;
  private readonly nowFn: () => Date;
  private running = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: HeartbeatMonitorOptions = {}) {
    this.registry = opts.registry ?? getDefaultAgentRegistry();
    this.greenMaxAgeS = opts.greenMaxAgeS ?? DEFAULT_GREEN_MAX_AGE_S;
    this.redMaxAgeS = opts.redMaxAgeS ?? DEFAULT_RED_MAX_AGE_S;
    if (this.greenMaxAgeS >= this.redMaxAgeS) {
      throw new HeartbeatMonitorError(
        `greenMaxAgeS (${this.greenMaxAgeS}) must be < redMaxAgeS (${this.redMaxAgeS})`,
        "INVALID_THRESHOLDS",
      );
    }
    this.nowFn = opts.now ?? (() => new Date());
  }

  getGreenMaxAgeS(): number {
    return this.greenMaxAgeS;
  }

  getRedMaxAgeS(): number {
    return this.redMaxAgeS;
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * 启动后台 ticker（每 intervalS 一次；仅做 tick()，不返回 Promise）。
   * 默认 intervalS = max(5, greenMaxAgeS / 6)。
   */
  start(intervalS?: number): void {
    if (this.running) return;
    const interval = Math.max(5, intervalS ?? Math.floor(this.greenMaxAgeS / 6));
    this.running = true;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (err) {
        // swallow; ticker 自身永不抛出
        // eslint-disable-next-line no-console
        console.warn("[heartbeat-monitor] tick failed", err);
      }
    }, interval * 1000);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.running = false;
  }

  /**
   * 单次扫描：分类所有 agent 心跳，更新 status，写告警。
   * 不可变返回（HeartbeatScanResult），便于集成测试断言。
   */
  async tick(): Promise<HeartbeatScanResult> {
    const now = this.nowFn();
    const all = await this.registry.listHeartbeats({});
    const byStatus: Record<HeartbeatStatus, number> = { green: 0, yellow: 0, red: 0, unknown: 0 };
    const changes: StatusChange[] = [];
    const newAlerts: AgentAlert[] = [];

    for (const record of all) {
      const next = classifyHeartbeatStatus(record, now, this.greenMaxAgeS, this.redMaxAgeS);
      const prev = record.status;
      byStatus[next] = (byStatus[next] ?? 0) + 1;

      const ageS = Math.max(0, (now.getTime() - new Date(record.last_heartbeat_at).getTime()) / 1000);

      // 状态变更
      let kind: StatusChangeKind = "NO_CHANGE";
      if (next !== prev) {
        if (severityRank(next) > severityRank(prev)) {
          kind = "ESCALATE";
        } else if (severityRank(next) < severityRank(prev)) {
          kind = "RECOVER";
        }
        if (kind !== "NO_CHANGE") {
          changes.push({
            agent_id: record.agent_id,
            hospital_id: record.hospital_id,
            prev_status: prev,
            next_status: next,
            kind,
            age_s: Math.round(ageS * 100) / 100,
            detected_at: now.toISOString(),
            message: buildChangeMessage(record, prev, next, ageS, this.greenMaxAgeS, this.redMaxAgeS),
          });
        }
        // 更新 status（best-effort；不抛错）
        try {
          await this.registry.updateHeartbeatStatus(record.agent_id, next, now.toISOString());
        } catch {
          // record 可能被并发删除；忽略
        }
      }

      // 触发告警：仅当 *新的* 状态是 yellow / red 且 *之前* 不是 unknown
      // （即「已上线的 agent 退化」场景；unknown→green 不告警，避免首次注册即告警）
      if (next === "yellow" || next === "red") {
        if (prev !== "unknown") {
          const alertType: AgentAlert["alert_type"] =
            next === "red"
              ? ageS > this.redMaxAgeS * 2
                ? "OFFLINE_TIMEOUT"
                : "HEARTBEAT_RED"
              : "HEARTBEAT_YELLOW";
          const alert: AgentAlert = {
            alert_id: randomUUID(),
            agent_id: record.agent_id,
            hospital_id: record.hospital_id,
            alert_type: alertType,
            severity: next === "red" ? "critical" : "warning",
            detected_at: now.toISOString(),
            dedupe_key: `${record.agent_id}|${alertType}|${dateKey(now)}`,
            message: buildChangeMessage(record, prev, next, ageS, this.greenMaxAgeS, this.redMaxAgeS),
            context: { prev_status: prev, next_status: next, age_s: ageS },
          };
          const ok = await this.registry.pushAlert(alert);
          if (ok) newAlerts.push(alert);
        }
      }

      // 资源告警（每次都评估，但只 push 一次 / day / key）
      const scanFn = (this.registry as unknown as { scanResourceAlerts?: (r: HeartbeatRecord, n: Date) => AgentAlert[] })
        .scanResourceAlerts;
      if (typeof scanFn === "function") {
        for (const resourceAlert of scanFn.call(this.registry, record, now)) {
          const ok = await this.registry.pushAlert(resourceAlert);
          if (ok) newAlerts.push(resourceAlert);
        }
      }
    }

    return {
      scanned: all.length,
      by_status: byStatus,
      changes,
      alerts_added: newAlerts.length,
      alerts: newAlerts,
    };
  }

  /**
   * 查询某 agent 的最新 status（lazy classification，不写库）。
   */
  async currentStatus(agentId: string): Promise<{
    status: HeartbeatStatus;
    age_s: number;
    last_heartbeat_at: string | null;
  }> {
    const rec = await this.registry.getHeartbeat(agentId);
    if (!rec) {
      return { status: "unknown", age_s: -1, last_heartbeat_at: null };
    }
    const now = this.nowFn();
    const status = classifyHeartbeatStatus(rec, now, this.greenMaxAgeS, this.redMaxAgeS);
    const ageS = (now.getTime() - new Date(rec.last_heartbeat_at).getTime()) / 1000;
    return {
      status,
      age_s: Math.round(ageS * 100) / 100,
      last_heartbeat_at: rec.last_heartbeat_at,
    };
  }
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function severityRank(s: HeartbeatStatus): number {
  if (s === "unknown") return -1;
  if (s === "green") return 0;
  if (s === "yellow") return 1;
  if (s === "red") return 2;
  return -1;
}

function buildChangeMessage(
  rec: HeartbeatRecord,
  prev: HeartbeatStatus,
  next: HeartbeatStatus,
  ageS: number,
  greenMaxAgeS: number,
  redMaxAgeS: number,
): string {
  return `agent=${rec.agent_id} hospital=${rec.hospital_id} 心跳状态 ${prev} → ${next}（age=${ageS.toFixed(1)}s；阈值 ${greenMaxAgeS}/${redMaxAgeS}s）`;
}

function dateKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** 类型守卫：检查 repo 是否带 scanResourceAlerts（InMemoryAgentRegistry 提供） */
function hasScanResourceAlerts(r: AgentRegistryRepo): r is AgentRegistryRepo & {
  scanResourceAlerts: (rec: HeartbeatRecord, now: Date) => AgentAlert[];
} {
  return typeof (r as unknown as { scanResourceAlerts?: unknown }).scanResourceAlerts === "function";
}

// ---------------------------------------------------------------------------
// 默认 monitor（singleton）
// ---------------------------------------------------------------------------

let _default: HeartbeatMonitor | null = null;

export function getDefaultHeartbeatMonitor(): HeartbeatMonitor {
  if (!_default) {
    _default = new HeartbeatMonitor();
  }
  return _default;
}

export function setDefaultHeartbeatMonitor(m: HeartbeatMonitor): void {
  if (_default && _default.isRunning()) {
    _default.stop();
  }
  _default = m;
}

export function resetDefaultHeartbeatMonitorForTest(): void {
  if (_default && _default.isRunning()) _default.stop();
  _default = null;
}
