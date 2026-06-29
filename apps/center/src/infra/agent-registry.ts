/**
 * antibiotic-rule-fleet · 边缘 agent 注册表（Task #27 · M4）
 *
 * 设计要点：
 *  - 每条 agent 心跳（来自 edge agent.heartbeat.py）写入 agent_registry 表
 *  - 表 schema：
 *      agent_registry:
 *        agent_id            TEXT PRIMARY KEY       -- 设备唯一 ID
 *        hospital_id         TEXT NOT NULL          -- 成员医院 ID
 *        rule_version        TEXT NOT NULL          -- 当前生效规则版本 / <NO_PKG>
 *        queue_len           INT  NOT NULL          -- 离线队列 pending 数
 *        last_event_at       TIMESTAMPTZ            -- 最近一次拦截事件时间（可空）
 *        free_disk_mb        INT  NOT NULL          -- 探测到的可用磁盘 MB（-1 = 不可用）
 *        payload_hash        TEXT NOT NULL          -- 心跳 payload SM3 / SHA256 占位
 *        hash_alg            TEXT NOT NULL DEFAULT 'sha256'
 *        last_heartbeat_at   TIMESTAMPTZ NOT NULL DEFAULT now()   -- 写表时间
 *        status              TEXT NOT NULL DEFAULT 'green'        -- green / yellow / red / unknown
 *        first_seen_at       TIMESTAMPTZ NOT NULL DEFAULT now()
 *  - 同时维护 agent_alert 表（心跳缺失告警 / 资源告警），与 cert-monitor.ts
 *    的 AlertStore 风格一致
 *  - 提供 InMemoryAgentRegistry（默认 / 测试）+ 兼容 PgStore 占位（用 pg 客户端即可）
 *  - 幂等迁移：IF NOT EXISTS；不依赖外部 schema 文件
 *
 * 与 heartbeat-monitor.ts 关系：
 *  - agent-registry  → 写入心跳
 *  - heartbeat-monitor → 周期扫描 status（green/yellow/red）+ 触发告警
 */

import { randomUUID } from "node:crypto";

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export type HeartbeatStatus = "green" | "yellow" | "red" | "unknown";

export interface HeartbeatRecord {
  agent_id: string;
  hospital_id: string;
  rule_version: string;
  queue_len: number;
  last_event_at: string | null;
  free_disk_mb: number;
  payload_hash: string;
  hash_alg: string;
  last_heartbeat_at: string;
  status: HeartbeatStatus;
  first_seen_at: string;
}

export interface HeartbeatInput {
  agent_id: string;
  hospital_id: string;
  rule_version: string;
  queue_len: number;
  last_event_at: string | null;
  free_disk_mb: number;
  payload_hash: string;
  hash_alg?: string;
}

export interface AgentAlert {
  alert_id: string;
  agent_id: string;
  hospital_id: string;
  alert_type: "HEARTBEAT_YELLOW" | "HEARTBEAT_RED" | "OFFLINE_TIMEOUT" | "QUEUE_OVERFLOW" | "DISK_LOW";
  severity: "info" | "warning" | "critical";
  detected_at: string;
  dedupe_key: string;
  message: string;
  context: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

export class AgentRegistryError extends Error {
  public readonly code: string;
  constructor(message: string, code = "AGENT_REGISTRY_ERROR") {
    super(message);
    this.name = "AgentRegistryError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Repo 接口
// ---------------------------------------------------------------------------

export interface AgentRegistryRepo {
  readonly backend: string;
  health(): Promise<{ ok: boolean; backend: string }>;
  migrate(): Promise<void>;
  close(): Promise<void>;

  // heartbeat
  upsertHeartbeat(input: HeartbeatInput): Promise<HeartbeatRecord>;
  getHeartbeat(agentId: string): Promise<HeartbeatRecord | null>;
  listHeartbeats(filter?: {
    hospital_id?: string;
    status?: HeartbeatStatus;
    since?: string;
    limit?: number;
  }): Promise<HeartbeatRecord[]>;
  updateHeartbeatStatus(agentId: string, status: HeartbeatStatus, at: string): Promise<void>;
  deleteHeartbeat(agentId: string): Promise<boolean>;
  countByStatus(): Promise<Record<HeartbeatStatus, number>>;

  // alerts
  pushAlert(alert: AgentAlert): Promise<boolean>;
  listAlerts(filter?: { agent_id?: string; alert_type?: AgentAlert["alert_type"]; limit?: number }): Promise<AgentAlert[]>;
  clearAlerts(agentId?: string): Promise<number>;
}

// ---------------------------------------------------------------------------
// 内存实现
// ---------------------------------------------------------------------------

const ALERTABLE_QUEUE_LEN_THRESHOLD = 1000; // 队列堆积告警阈值
const ALERTABLE_DISK_MB_THRESHOLD = 100;    // 磁盘可用 <100 MB 告警

function dateKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function makeDedupeKey(agentId: string, alertType: AgentAlert["alert_type"], d: Date): string {
  return `${agentId}|${alertType}|${dateKey(d)}`;
}

export class InMemoryAgentRegistry implements AgentRegistryRepo {
  public readonly backend = "memory";
  private readonly heartbeats = new Map<string, HeartbeatRecord>();
  private readonly alerts: AgentAlert[] = [];
  private readonly seenAlertKeys = new Set<string>();

  async health(): Promise<{ ok: boolean; backend: string }> {
    return { ok: true, backend: this.backend };
  }

  async migrate(): Promise<void> {
    return;
  }

  async close(): Promise<void> {
    this.heartbeats.clear();
    this.alerts.length = 0;
    this.seenAlertKeys.clear();
  }

  async upsertHeartbeat(input: HeartbeatInput): Promise<HeartbeatRecord> {
    const now = new Date().toISOString();
    const existing = this.heartbeats.get(input.agent_id);
    if (existing) {
      // 更新
      const updated: HeartbeatRecord = {
        ...existing,
        hospital_id: input.hospital_id,
        rule_version: input.rule_version,
        queue_len: input.queue_len,
        last_event_at: input.last_event_at,
        free_disk_mb: input.free_disk_mb,
        payload_hash: input.payload_hash,
        hash_alg: input.hash_alg ?? existing.hash_alg ?? "sha256",
        last_heartbeat_at: now,
      };
      this.heartbeats.set(updated.agent_id, updated);
      return updated;
    }
    // 新增
    const created: HeartbeatRecord = {
      agent_id: input.agent_id,
      hospital_id: input.hospital_id,
      rule_version: input.rule_version,
      queue_len: input.queue_len,
      last_event_at: input.last_event_at,
      free_disk_mb: input.free_disk_mb,
      payload_hash: input.payload_hash,
      hash_alg: input.hash_alg ?? "sha256",
      last_heartbeat_at: now,
      status: "unknown",
      first_seen_at: now,
    };
    this.heartbeats.set(created.agent_id, created);
    return created;
  }

  async getHeartbeat(agentId: string): Promise<HeartbeatRecord | null> {
    return this.heartbeats.get(agentId) ?? null;
  }

  async listHeartbeats(
    filter: { hospital_id?: string; status?: HeartbeatStatus; since?: string; limit?: number } = {},
  ): Promise<HeartbeatRecord[]> {
    let rows = Array.from(this.heartbeats.values());
    if (filter.hospital_id) rows = rows.filter((r) => r.hospital_id === filter.hospital_id);
    if (filter.status) rows = rows.filter((r) => r.status === filter.status);
    if (filter.since) rows = rows.filter((r) => r.last_heartbeat_at >= filter.since!);
    rows.sort((a, b) => (a.last_heartbeat_at < b.last_heartbeat_at ? 1 : -1));
    if (filter.limit && filter.limit > 0) rows = rows.slice(0, filter.limit);
    return rows;
  }

  async updateHeartbeatStatus(agentId: string, status: HeartbeatStatus, at: string): Promise<void> {
    const row = this.heartbeats.get(agentId);
    if (!row) throw new AgentRegistryError(`heartbeat ${agentId} not found`, "HEARTBEAT_NOT_FOUND");
    row.status = status;
    row.last_heartbeat_at = at;
  }

  async deleteHeartbeat(agentId: string): Promise<boolean> {
    return this.heartbeats.delete(agentId);
  }

  async countByStatus(): Promise<Record<HeartbeatStatus, number>> {
    const out: Record<HeartbeatStatus, number> = { green: 0, yellow: 0, red: 0, unknown: 0 };
    for (const r of this.heartbeats.values()) {
      out[r.status] = (out[r.status] ?? 0) + 1;
    }
    return out;
  }

  async pushAlert(alert: AgentAlert): Promise<boolean> {
    if (this.seenAlertKeys.has(alert.dedupe_key)) return false;
    this.seenAlertKeys.add(alert.dedupe_key);
    this.alerts.push(alert);
    return true;
  }

  async listAlerts(
    filter: { agent_id?: string; alert_type?: AgentAlert["alert_type"]; limit?: number } = {},
  ): Promise<AgentAlert[]> {
    let rows = [...this.alerts];
    if (filter.agent_id) rows = rows.filter((a) => a.agent_id === filter.agent_id);
    if (filter.alert_type) rows = rows.filter((a) => a.alert_type === filter.alert_type);
    if (filter.limit && filter.limit > 0) rows = rows.slice(-filter.limit);
    return rows;
  }

  async clearAlerts(agentId?: string): Promise<number> {
    if (!agentId) {
      const n = this.alerts.length;
      this.alerts.length = 0;
      this.seenAlertKeys.clear();
      return n;
    }
    let removed = 0;
    for (let i = this.alerts.length - 1; i >= 0; i--) {
      if (this.alerts[i].agent_id === agentId) {
        this.seenAlertKeys.delete(this.alerts[i].dedupe_key);
        this.alerts.splice(i, 1);
        removed++;
      }
    }
    return removed;
  }

  // ---------------------- 内部辅助（test / monitor 调用） ----------------------

  /**
   * 资源告警扫描：仅基于 *单次* 心跳 snapshot 推 queue_len / free_disk_mb；
   * 不写库（供 heartbeat-monitor.ts / 测试用）。
   */
  scanResourceAlerts(record: HeartbeatRecord, now: Date = new Date()): AgentAlert[] {
    const out: AgentAlert[] = [];
    if (record.queue_len >= ALERTABLE_QUEUE_LEN_THRESHOLD) {
      out.push({
        alert_id: randomUUID(),
        agent_id: record.agent_id,
        hospital_id: record.hospital_id,
        alert_type: "QUEUE_OVERFLOW",
        severity: record.queue_len >= ALERTABLE_QUEUE_LEN_THRESHOLD * 2 ? "critical" : "warning",
        detected_at: now.toISOString(),
        dedupe_key: makeDedupeKey(record.agent_id, "QUEUE_OVERFLOW", now),
        message: `offline queue 堆积 ${record.queue_len} 条（阈值=${ALERTABLE_QUEUE_LEN_THRESHOLD}）`,
        context: { queue_len: record.queue_len, threshold: ALERTABLE_QUEUE_LEN_THRESHOLD },
      });
    }
    if (record.free_disk_mb >= 0 && record.free_disk_mb < ALERTABLE_DISK_MB_THRESHOLD) {
      out.push({
        alert_id: randomUUID(),
        agent_id: record.agent_id,
        hospital_id: record.hospital_id,
        alert_type: "DISK_LOW",
        severity: record.free_disk_mb < ALERTABLE_DISK_MB_THRESHOLD / 2 ? "critical" : "warning",
        detected_at: now.toISOString(),
        dedupe_key: makeDedupeKey(record.agent_id, "DISK_LOW", now),
        message: `可用磁盘 ${record.free_disk_mb} MB（阈值=${ALERTABLE_DISK_MB_THRESHOLD}）`,
        context: { free_disk_mb: record.free_disk_mb, threshold: ALERTABLE_DISK_MB_THRESHOLD },
      });
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// 默认 registry
// ---------------------------------------------------------------------------

let _default: AgentRegistryRepo | null = null;

export function getDefaultAgentRegistry(): AgentRegistryRepo {
  if (!_default) {
    _default = new InMemoryAgentRegistry();
  }
  return _default;
}

export function setDefaultAgentRegistry(repo: AgentRegistryRepo): void {
  _default = repo;
}

export function resetDefaultAgentRegistryForTest(): void {
  _default = null;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export const AGENT_REGISTRY_THRESHOLDS = {
  QUEUE_OVERFLOW: ALERTABLE_QUEUE_LEN_THRESHOLD,
  DISK_LOW_MB: ALERTABLE_DISK_MB_THRESHOLD,
} as const;
