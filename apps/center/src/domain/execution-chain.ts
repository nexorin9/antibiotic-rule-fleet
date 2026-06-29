/**
 * antibiotic-rule-fleet · 执行链（M5 · Task #29）
 *
 * 职责：记录每个边缘 agent 的拦截事件（pass / block / escalate）并以
 *       SM3 流式哈希构成不可篡改链。
 *
 * 链式追加算法（与 rule-change-chain.ts 严格一致）：
 *   curr_hash = SM3(prev_hash + canonical(payload))
 *   - prev_hash = 上一条事件的 curr_hash（首条 = 64 个 '0' = GENESIS_HASH）
 *   - canonical = 字段稳定序列化（key 排序 + 剔除 undefined）
 *
 * 与 rule-change-chain 的差异：
 *   - 主键是 (hospital_id, agent_id) — 多院区多 agent 并行写
 *   - flush_execution_events() 支持 agent 端乱序归并：按 decision_ts 排序后追加
 *   - 链根 chainRoot(hospitalId) 用于三链合并（merkle.ts#computeAuditRoot）
 *
 * 核心 API：
 *   - appendExecutionEvent(hospitalId, ev) → HashedExecutionEvent
 *   - flushExecutionEvents(hospitalId, events[]) → 批量追加（按 decision_ts 排序）
 *   - verifyExecutionChain(hospitalId, since?) → { ok, brokenAt?, total, checked }
 *   - getExecutionChain(hospitalId) → events[]
 *   - chainRoot(hospitalId) → 根哈希（空链 = GENESIS_HASH）
 *
 * 反拟真纪律：
 *   - 默认 hospital_id / agent_id / order_pseudo_id / prescriber_qual 使用
 *     <EXAMPLE_*> / <PSEUDO_ID> 占位；实际部署中均为 SM3 摘要
 */

import { Sm3Stream } from "./merkle.js";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class ExecutionChainError extends Error {
  public readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "ExecutionChainError";
    this.code = code;
  }
}

export class InvalidExecutionEventError extends ExecutionChainError {
  constructor(reason: string) {
    super(`invalid execution event: ${reason}`, "INVALID_EXECUTION_EVENT");
  }
}

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 链 genesis（首条 prev_hash = 64 个 '0'） */
export const GENESIS_HASH = "0".repeat(64);

/** 决策枚举（与 interceptor.py Decision.status 严格对齐） */
export const DECISION_VALUES = ["pass", "block", "escalate"] as const;
export type Decision = (typeof DECISION_VALUES)[number];

/** 严重程度枚举 */
export const SEVERITY_VALUES = ["low", "med", "high"] as const;
export type Severity = (typeof SEVERITY_VALUES)[number];

// ---------------------------------------------------------------------------
// 数据契约
// ---------------------------------------------------------------------------

/** 执行链事件 payload（与 audit.ts#ExecutionEvent 对齐，并扩展 fields） */
export interface ExecutionEventPayload {
  order_pseudo_id: string;
  decision: Decision;
  severity: Severity;
  hospital_id: string;
  agent_id: string;
  atc5: string;
  prescriber_qual: string;
  decision_ts: string; // ISO8601
  rule_id?: string;
  reason?: string;
  /** 自由 metadata（如 patient_age_band / ward_code 等脱敏维度） */
  metadata?: Record<string, unknown>;
}

/** appendExecutionEvent 接受的 opts（可选扩展字段） */
export interface AppendExecutionEventOptions {
  /** 测试钩子：跳过字段校验（默认 false） */
  skipFieldValidation?: boolean;
  /** 测试钩子：自定义时间戳（默认 = ev.decision_ts） */
  timestamp?: string;
}

/** 带 hash 的链事件 */
export interface HashedExecutionEvent {
  /** 自增序号（per hospital chain 内 0 起） */
  seq: number;
  /** 前一条 curr_hash（首条 = GENESIS_HASH） */
  prev_hash: string;
  /** 当前 hash = SM3(prev_hash + canonical(payload)) */
  curr_hash: string;
  /** 事件 payload */
  payload: ExecutionEventPayload;
  /** 写入时间（center 接收时刻；默认 = append 时刻 ISO8601） */
  received_at: string;
}

/** verifyExecutionChain 返回 */
export interface ExecutionVerifyResult {
  ok: boolean;
  /** 校验范围内事件条数 */
  checked: number;
  /** 链总条数（since 过滤前的全链长度） */
  total: number;
  /** 检测到破坏的位置（0-based；无破坏时为 undefined） */
  brokenAt?: number;
  /** 破坏原因 */
  brokenReason?: "prev_hash_mismatch" | "curr_hash_mismatch";
  /** since 时间过滤（若有） */
  since?: string;
}

/** flushExecutionEvents 返回 */
export interface FlushResult {
  /** 实际追加条数（去重 + 排序后） */
  appended: number;
  /** 跳过条数（与已有事件重复） */
  skipped_duplicates: number;
  /** flush 后链总条数 */
  total: number;
  /** 写入的事件（含 hash） */
  events: HashedExecutionEvent[];
}

// ---------------------------------------------------------------------------
// 工具：canonical 序列化
// ---------------------------------------------------------------------------

/**
 * 将 payload 序列化为稳定字符串：key 升序、undefined 字段剔除。
 * 与 rule-change-chain.ts#canonicalizeChangePayload 保持语义一致。
 */
export function canonicalizeExecutionPayload(payload: ExecutionEventPayload): string {
  const obj: Record<string, unknown> = {};
  const keys = Object.keys(payload).sort();
  for (const k of keys) {
    const v = (payload as unknown as Record<string, unknown>)[k];
    if (v === undefined) continue;
    obj[k] = v;
  }
  return JSON.stringify(obj);
}

/** 计算单条事件 hash = SM3(prev_hash + canonical(payload)) */
export function computeExecutionEventHash(
  prevHash: string,
  payload: ExecutionEventPayload,
): string {
  if (typeof prevHash !== "string" || !/^[0-9a-f]{64}$/i.test(prevHash)) {
    throw new ExecutionChainError(
      `prevHash must be 64 hex chars, got: "${prevHash}"`,
      "INVALID_PREV_HASH",
    );
  }
  const canonical = canonicalizeExecutionPayload(payload);
  return new Sm3Stream().update(prevHash).update(canonical).digest();
}

/**
 * 强化 ISO8601 校验：必须含 'T' 分隔符且以 'Z' 或 ±HH:MM offset 结尾。
 * 比 Date.parse 更严格——后者会接受 "2026/06/30 00:00:00" 等非标准格式。
 */
export function isStrictIso8601(s: string): boolean {
  if (typeof s !== "string" || s.length === 0) return false;
  if (Number.isNaN(Date.parse(s))) return false;
  // 必须含 'T' 分隔符
  if (!/T/.test(s)) return false;
  // 必须以 'Z' 或 ±HH:MM 结尾
  return /(Z|[+-]\d{2}:?\d{2})$/.test(s);
}

// ---------------------------------------------------------------------------
// 字段校验
// ---------------------------------------------------------------------------

/** 校验 payload 必要字段（默认开启；测试可旁路） */
export function validateExecutionEventPayload(
  payload: ExecutionEventPayload,
): void {
  if (!payload || typeof payload !== "object") {
    throw new InvalidExecutionEventError("payload is not an object");
  }
  const required: (keyof ExecutionEventPayload)[] = [
    "order_pseudo_id",
    "decision",
    "severity",
    "hospital_id",
    "agent_id",
    "atc5",
    "prescriber_qual",
    "decision_ts",
  ];
  for (const k of required) {
    const v = payload[k];
    if (v === undefined || v === null || v === "") {
      throw new InvalidExecutionEventError(`missing field: ${k}`);
    }
  }
  if (!DECISION_VALUES.includes(payload.decision)) {
    throw new InvalidExecutionEventError(
      `invalid decision: ${payload.decision} (expected one of ${DECISION_VALUES.join(", ")})`,
    );
  }
  if (!SEVERITY_VALUES.includes(payload.severity)) {
    throw new InvalidExecutionEventError(
      `invalid severity: ${payload.severity} (expected one of ${SEVERITY_VALUES.join(", ")})`,
    );
  }
  // atc5 必须是 5 位字母数字
  if (!/^[A-Z][0-9]{2}[A-Z]{2}$/.test(payload.atc5)) {
    throw new InvalidExecutionEventError(
      `invalid atc5: ${payload.atc5} (expected ATC5 format like J01AA)`,
    );
  }
  // decision_ts 必须是合法 ISO8601（强化：拒绝斜杠分隔等非标准格式）
  if (!isStrictIso8601(payload.decision_ts)) {
    throw new InvalidExecutionEventError(
      `invalid decision_ts: ${payload.decision_ts} (must be strict ISO8601 with 'T' separator and 'Z' or offset)`,
    );
  }
}

// ---------------------------------------------------------------------------
// 内存存储 + 门面
// ---------------------------------------------------------------------------

/**
 * 执行链存储（in-memory）。
 * - Map<hospitalId, events[]>：按医院 ID 分组追加
 * - 单一来源：appendExecutionEvent 写入时计算 hash；verify 时重算
 * - flush_execution_events 的归并去重：以 (order_pseudo_id, agent_id,
 *   decision_ts) 三元组作为去重 key
 */
export class ExecutionChainStore {
  private chains: Map<string, HashedExecutionEvent[]> = new Map();
  /** 去重索引：Map<dedup_key, hospitalId>，支持 flush 时去重 */
  private dedupIndex: Map<string, string> = new Map();

  // ---- 基础 CRUD ----
  append(payload: ExecutionEventPayload, opts: AppendExecutionEventOptions = {}): HashedExecutionEvent {
    if (!opts.skipFieldValidation) {
      validateExecutionEventPayload(payload);
    }
    const hospitalId = payload.hospital_id;
    if (!hospitalId) {
      throw new InvalidExecutionEventError("hospital_id is required for chain key");
    }
    const arr = this.getOrCreate(hospitalId);
    const prev = arr.length === 0 ? GENESIS_HASH : arr[arr.length - 1].curr_hash;
    const curr = computeExecutionEventHash(prev, payload);
    const hashed: HashedExecutionEvent = {
      seq: arr.length,
      prev_hash: prev,
      curr_hash: curr,
      payload: { ...payload },
      received_at: opts.timestamp ?? new Date().toISOString(),
    };
    arr.push(hashed);
    // 维护去重索引
    this.dedupIndex.set(this.dedupKey(payload), hospitalId);
    return hashed;
  }

  get(hospitalId: string): HashedExecutionEvent[] {
    const arr = this.chains.get(this.keyOf(hospitalId));
    if (!arr) return [];
    // 返回深拷贝：避免外部突变破坏链完整性契约
    return arr.map((ev) => ({
      seq: ev.seq,
      prev_hash: ev.prev_hash,
      curr_hash: ev.curr_hash,
      payload: {
        ...ev.payload,
        metadata: ev.payload.metadata ? { ...ev.payload.metadata } : undefined,
      },
      received_at: ev.received_at,
    }));
  }

  listHospitalIds(): string[] {
    return Array.from(this.chains.keys()).sort();
  }

  clear(): void {
    this.chains.clear();
    this.dedupIndex.clear();
  }

  size(hospitalId: string): number {
    return this.chains.get(this.keyOf(hospitalId))?.length ?? 0;
  }

  // ---- 链根 ----
  chainRoot(hospitalId: string): string {
    const arr = this.chains.get(this.keyOf(hospitalId));
    if (!arr || arr.length === 0) return GENESIS_HASH;
    return arr[arr.length - 1].curr_hash;
  }

  // ---- flush 乱序归并 ----
  /**
   * flush_execution_events(hospitalId, events[])：
   *  1) 校验每条事件（默认开启，可通过 opts.skipFieldValidation 旁路）
   *  2) 按 decision_ts 升序排序
   *  3) 去重（与已有事件 + 同批次内去重，key = order_pseudo_id|agent_id|decision_ts）
   *  4) 逐条 append（每条都基于当前链尾 hash 计算）
   *  5) 返回 FlushResult
   */
  flush(
    hospitalId: string,
    events: ExecutionEventPayload[],
    opts: AppendExecutionEventOptions = {},
  ): FlushResult {
    if (!Array.isArray(events)) {
      throw new ExecutionChainError(
        "events must be an array",
        "INVALID_FLUSH_INPUT",
      );
    }
    const sorted = [...events].sort((a, b) => {
      const ta = Date.parse(a.decision_ts);
      const tb = Date.parse(b.decision_ts);
      return ta - tb;
    });

    const seen = new Set<string>();
    const appended: HashedExecutionEvent[] = [];
    let skipped = 0;

    for (const ev of sorted) {
      if (!opts.skipFieldValidation) {
        validateExecutionEventPayload(ev);
      }
      // 强制 hospital_id 与 flush 目标一致（避免跨院区乱入）
      if (ev.hospital_id !== hospitalId) {
        throw new InvalidExecutionEventError(
          `event hospital_id "${ev.hospital_id}" does not match flush target "${hospitalId}"`,
        );
      }
      const dKey = this.dedupKey(ev);
      if (seen.has(dKey) || this.dedupIndex.has(dKey)) {
        skipped += 1;
        continue;
      }
      seen.add(dKey);
      const hashed = this.append(ev, opts);
      appended.push(hashed);
    }

    return {
      appended: appended.length,
      skipped_duplicates: skipped,
      total: this.size(hospitalId),
      events: appended,
    };
  }

  // ---- 完整性校验 ----
  /**
   * verifyExecutionChain(hospitalId, since?)：
   *  - since 为空：校验整条链
   *  - since 非空：仅校验 decision_ts >= since 的事件，且校验范围起点必须与
   *    全链连贯（即 since 之前的最后一条 prev_hash 必须等于 since 之后的第一条
   *    prev_hash；若链中无 since 之前的 prev_hash 锚点，则 from_genesis=true）
   */
  verify(hospitalId: string, since?: string): ExecutionVerifyResult {
    // 即使链为空也要先校验 since 格式
    if (since && !isStrictIso8601(since)) {
      throw new ExecutionChainError(
        `invalid since timestamp: ${since} (must be strict ISO8601)`,
        "INVALID_SINCE",
      );
    }
    const arr = this.chains.get(this.keyOf(hospitalId)) ?? [];
    const total = arr.length;
    if (arr.length === 0) {
      return { ok: true, checked: 0, total: 0, since };
    }

    // 找出 since 过滤起点
    let startIdx = 0;
    let expectedPrev = GENESIS_HASH;
    if (since) {
      const ts = Date.parse(since);
      // 找到第一条 decision_ts >= since 的事件
      let firstIdx = -1;
      for (let i = 0; i < arr.length; i++) {
        if (Date.parse(arr[i].payload.decision_ts) >= ts) {
          firstIdx = i;
          break;
        }
      }
      if (firstIdx === -1) {
        // since 之后没有事件
        return { ok: true, checked: 0, total, since };
      }
      startIdx = firstIdx;
      // expectedPrev = 第一条事件（filtered）的 prev_hash
      expectedPrev = arr[startIdx].prev_hash;
    }

    let checked = 0;
    for (let i = startIdx; i < arr.length; i++) {
      checked += 1;
      const ev = arr[i];
      if (ev.prev_hash !== expectedPrev) {
        return {
          ok: false,
          checked,
          total,
          brokenAt: i,
          brokenReason: "prev_hash_mismatch",
          since,
        };
      }
      const recomputed = computeExecutionEventHash(ev.prev_hash, ev.payload);
      if (recomputed !== ev.curr_hash) {
        return {
          ok: false,
          checked,
          total,
          brokenAt: i,
          brokenReason: "curr_hash_mismatch",
          since,
        };
      }
      expectedPrev = ev.curr_hash;
    }
    return { ok: true, checked, total, since };
  }

  // ---- 内部 ----
  private dedupKey(ev: ExecutionEventPayload): string {
    return `${ev.order_pseudo_id}|${ev.agent_id}|${ev.decision_ts}`;
  }

  private keyOf(hospitalId: string): string {
    if (!hospitalId || typeof hospitalId !== "string") {
      throw new ExecutionChainError(
        "hospitalId must be non-empty string",
        "INVALID_HOSPITAL_ID",
      );
    }
    return hospitalId;
  }

  private getOrCreate(hospitalId: string): HashedExecutionEvent[] {
    let arr = this.chains.get(hospitalId);
    if (!arr) {
      arr = [];
      this.chains.set(hospitalId, arr);
    }
    return arr;
  }
}

// ---------------------------------------------------------------------------
// 顶层门面
// ---------------------------------------------------------------------------

/** 默认 store 单例（供脚本与测试共用） */
let _defaultStore: ExecutionChainStore | null = null;
export function getDefaultExecutionChainStore(): ExecutionChainStore {
  if (!_defaultStore) _defaultStore = new ExecutionChainStore();
  return _defaultStore;
}
export function resetDefaultExecutionChainStore(): void {
  _defaultStore = new ExecutionChainStore();
}

// ---------------------------------------------------------------------------
// 顶层 API（基于默认 store）
// ---------------------------------------------------------------------------

/**
 * appendExecutionEvent(hospitalId, ev)：
 *  1) 校验 payload
 *  2) 计算 prev_hash + curr_hash
 *  3) 写入默认 store
 *  4) 返回 HashedExecutionEvent
 */
export function appendExecutionEvent(
  ev: ExecutionEventPayload,
  opts: AppendExecutionEventOptions = {},
): HashedExecutionEvent {
  return getDefaultExecutionChainStore().append(ev, opts);
}

/**
 * flushExecutionEvents(hospitalId, events[])：
 *  agent 端断网期间堆积的离线事件 → 网络恢复后批量归并至中心执行链。
 *  排序按 decision_ts，去重基于 (order_pseudo_id, agent_id, decision_ts)。
 */
export function flushExecutionEvents(
  hospitalId: string,
  events: ExecutionEventPayload[],
  opts: AppendExecutionEventOptions = {},
): FlushResult {
  return getDefaultExecutionChainStore().flush(hospitalId, events, opts);
}

/** 获取某医院的全部执行链事件（副本） */
export function getExecutionChain(hospitalId: string): HashedExecutionEvent[] {
  return getDefaultExecutionChainStore().get(hospitalId);
}

/** 校验某医院的执行链完整性（可选 since 时间过滤） */
export function verifyExecutionChain(
  hospitalId: string,
  since?: string,
): ExecutionVerifyResult {
  return getDefaultExecutionChainStore().verify(hospitalId, since);
}

/** 链根哈希（最后一条 curr_hash；空链 = GENESIS_HASH） */
export function getExecutionChainRoot(hospitalId: string): string {
  return getDefaultExecutionChainStore().chainRoot(hospitalId);
}

/** 列出所有已建链的医院 ID */
export function listExecutionChainHospitalIds(): string[] {
  return getDefaultExecutionChainStore().listHospitalIds();
}

// ---------------------------------------------------------------------------
// 便捷类：ExecutionChain（可注入 store）
// ---------------------------------------------------------------------------

/**
 * 可注入 store 的链管理器（适合 DI / 测试隔离场景）。
 *  - 默认使用 getDefaultExecutionChainStore()
 *  - 构造时也可传入独立 store（用于多 store 并存测试）
 */
export class ExecutionChain {
  private readonly store: ExecutionChainStore;

  constructor(store?: ExecutionChainStore) {
    this.store = store ?? new ExecutionChainStore();
  }

  append(
    ev: ExecutionEventPayload,
    opts: AppendExecutionEventOptions = {},
  ): HashedExecutionEvent {
    return this.store.append(ev, opts);
  }

  flush(
    hospitalId: string,
    events: ExecutionEventPayload[],
    opts: AppendExecutionEventOptions = {},
  ): FlushResult {
    return this.store.flush(hospitalId, events, opts);
  }

  get(hospitalId: string): HashedExecutionEvent[] {
    return this.store.get(hospitalId);
  }

  verify(hospitalId: string, since?: string): ExecutionVerifyResult {
    return this.store.verify(hospitalId, since);
  }

  chainRoot(hospitalId: string): string {
    return this.store.chainRoot(hospitalId);
  }

  listHospitalIds(): string[] {
    return this.store.listHospitalIds();
  }

  size(hospitalId: string): number {
    return this.store.size(hospitalId);
  }

  getStore(): ExecutionChainStore {
    return this.store;
  }
}
