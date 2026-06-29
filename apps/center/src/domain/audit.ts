/**
 * antibiotic-rule-fleet · 三链审计写入层（M5）
 *
 * 三链：
 *  - 规则变更链（rule_change_chain）：每次 RulePackage 状态转换（draft → pharmacy_signed → ... → retired）
 *    写入 change_event，含 pkg_id / from_state / to_state / signer_fingerprint / timestamp / prev_hash
 *    curr_hash = SM3(prev_hash + canonical(event_payload))
 *
 *  - 执行链（execution_chain）：每次拦截事件（pass/block/escalate）
 *    写入 execution_event，含 order_pseudo_id / decision / decision_ts / hospital_id / agent_id
 *    curr_hash = SM3(prev_hash + canonical(event_payload))
 *
 *  - 整改链（rectification_chain）：每次整改工单事件（create / assign / resolve / appeal / close）
 *    写入 rectification_event
 *    curr_hash = SM3(prev_hash + canonical(event_payload))
 *
 * 设计要点：
 *  - 内存存储（runtime AuditStore）+ 落盘能力：本轮 M5 任务以 in-memory 实现为主，
 *    留 storage interface 供后续 M11 Postgres 接入
 *  - 链根（chain root）= 最后一条事件的 curr_hash
 *  - 完整性校验：每条 prev_hash 必须等于前一条 curr_hash；首条 prev_hash 为 64 个 '0'
 *  - 与 M11 三链合并：computeAuditRoot({rule_change_root, execution_root, rectification_root})
 *
 * 反拟真纪律：
 *  - 所有事件 payload 不含真实 patient_id / order_id；用 <PSEUDO_ID> / <EXAMPLE_LOT> 占位
 */

import { sm3Hex, Sm3Stream, buildMerkleTree, computeAuditRoot, type ThreeChainRoots, type AuditRoot } from "./merkle.js";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class ChainIntegrityError extends Error {
  public readonly code: string;
  constructor(message: string, code = "CHAIN_INTEGRITY_FAILED") {
    super(message);
    this.name = "ChainIntegrityError";
    this.code = code;
  }
}

export class ChainNotFoundError extends Error {
  public readonly chainType: string;
  public readonly pkgId: string;
  constructor(chainType: string, pkgId: string) {
    super(`no ${chainType} chain found for pkg ${pkgId}`);
    this.name = "ChainNotFoundError";
    this.chainType = chainType;
    this.pkgId = pkgId;
  }
}

// ---------------------------------------------------------------------------
// 类型与常量
// ---------------------------------------------------------------------------

/** 三链类型 */
export type ChainType = "rule_change" | "execution" | "rectification";

/** 规则变更链事件 */
export interface RuleChangeEvent {
  pkg_id: string;
  from_state: string | null;
  to_state: string;
  signer_fingerprint: string | null;
  actor: string;
  timestamp: string; // ISO8601
  /** 任何附加上下文（如 sealed_at / rollback_reason） */
  metadata?: Record<string, unknown>;
}

/** 执行链事件 */
export interface ExecutionEvent {
  order_pseudo_id: string;
  decision: "pass" | "block" | "escalate";
  severity: "low" | "med" | "high";
  hospital_id: string;
  agent_id: string;
  atc5: string;
  prescriber_qual: string;
  decision_ts: string; // ISO8601
  rule_id?: string;
  reason?: string;
}

/** 整改链事件 */
export interface RectificationEvent {
  ticket_id: string;
  event_type:
    | "created"
    | "assigned"
    | "resolved"
    | "appealed"
    | "closed"
    | "reopened"
    | "escalated";
  actor: string;
  ts: string; // ISO8601
  hospital_id: string;
  responsible_dept?: string;
  payload?: Record<string, unknown>;
}

/** 链中带 hash 的事件（追加后形态） */
export interface HashEvent<T> {
  /** 自增序号，从 0 开始 */
  seq: number;
  /** 前一条 curr_hash（首条为 64 个 '0'） */
  prev_hash: string;
  /** 当前 hash = SM3(prev_hash + canonical(payload)) */
  curr_hash: string;
  /** 事件 payload */
  payload: T;
}

// ---------------------------------------------------------------------------
// 通用链存储（in-memory）
// ---------------------------------------------------------------------------

const GENESIS_HASH = "0".repeat(64);

/** 将 payload 序列化为稳定字符串（key 排序） */
function canonicalizePayload(payload: Record<string, unknown>): string {
  const sortedKeys = Object.keys(payload).sort();
  const obj: Record<string, unknown> = {};
  for (const k of sortedKeys) {
    const v = payload[k];
    if (v === undefined) continue;
    obj[k] = v;
  }
  return JSON.stringify(obj);
}

/** 计算单条事件 hash = SM3(prev_hash + canonical(payload)) */
function computeEventHash(prevHash: string, payload: Record<string, unknown>): string {
  const canonical = canonicalizePayload(payload);
  return new Sm3Stream().update(prevHash).update(canonical).digest();
}

/** 通用 append：返回带 hash 的事件 */
function appendToChain<T>(
  events: HashEvent<T>[],
  payload: T,
): HashEvent<T> {
  const prev = events.length === 0 ? GENESIS_HASH : events[events.length - 1].curr_hash;
  const payloadObj = payload as unknown as Record<string, unknown>;
  const curr = computeEventHash(prev, payloadObj);
  const seq = events.length;
  return { seq, prev_hash: prev, curr_hash: curr, payload };
}

// ---------------------------------------------------------------------------
// 审计存储（runtime in-memory）
// ---------------------------------------------------------------------------

/** 三链存储：按 chainType → Map<pkgId, events[]> */
export class AuditStore {
  private chains: Map<ChainType, Map<string, HashEvent<unknown>[]>> = new Map();

  constructor() {
    for (const t of ["rule_change", "execution", "rectification"] as ChainType[]) {
      this.chains.set(t, new Map());
    }
  }

  // ---- rule change chain ----
  appendRuleChange(pkgId: string, ev: RuleChangeEvent): HashEvent<RuleChangeEvent> {
    return this.append("rule_change", pkgId, ev) as HashEvent<RuleChangeEvent>;
  }

  getRuleChangeChain(pkgId: string): HashEvent<RuleChangeEvent>[] {
    return (this.chains.get("rule_change")?.get(pkgId) ?? []) as HashEvent<RuleChangeEvent>[];
  }

  // ---- execution chain ----
  appendExecution(pkgId: string, ev: ExecutionEvent): HashEvent<ExecutionEvent> {
    // execution 链可按 pkg + hospital 聚合；本版本统一挂在 pkgId 上
    return this.append("execution", pkgId, ev) as HashEvent<ExecutionEvent>;
  }

  getExecutionChain(pkgId: string): HashEvent<ExecutionEvent>[] {
    return (this.chains.get("execution")?.get(pkgId) ?? []) as HashEvent<ExecutionEvent>[];
  }

  // ---- rectification chain ----
  appendRectification(pkgId: string, ev: RectificationEvent): HashEvent<RectificationEvent> {
    return this.append("rectification", pkgId, ev) as HashEvent<RectificationEvent>;
  }

  getRectificationChain(pkgId: string): HashEvent<RectificationEvent>[] {
    return (this.chains.get("rectification")?.get(pkgId) ?? []) as HashEvent<RectificationEvent>[];
  }

  // ---- generic ----
  private append<T>(chainType: ChainType, pkgId: string, payload: T): HashEvent<T> {
    const bucket = this.chains.get(chainType);
    if (!bucket) throw new ChainIntegrityError(`unknown chain type: ${chainType}`, "UNKNOWN_CHAIN");
    let arr = bucket.get(pkgId);
    if (!arr) {
      arr = [];
      bucket.set(pkgId, arr);
    }
    const hashed = appendToChain(arr as HashEvent<unknown>[], payload) as HashEvent<T>;
    arr.push(hashed as HashEvent<unknown>);
    return hashed;
  }

  // ---- root hashes ----
  /**
   * 返回三条子链各自的根哈希（最后一条 curr_hash，无事件时为 GENESIS_HASH）。
   */
  getChainRoots(pkgId: string): ThreeChainRoots {
    const r = this.getRuleChangeChain(pkgId);
    const e = this.getExecutionChain(pkgId);
    const x = this.getRectificationChain(pkgId);
    return {
      rule_change_root: r.length === 0 ? GENESIS_HASH : r[r.length - 1].curr_hash,
      execution_root: e.length === 0 ? GENESIS_HASH : e[e.length - 1].curr_hash,
      rectification_root: x.length === 0 ? GENESIS_HASH : x[x.length - 1].curr_hash,
    };
  }

  /**
   * 计算 audit_root（合并三链根 Merkle 树）。
   */
  computeAuditRootFor(pkgId: string): AuditRoot {
    return computeAuditRoot(this.getChainRoots(pkgId));
  }

  // ---- verification ----
  verifyChain(chainType: ChainType, pkgId: string): { ok: boolean; brokenAt?: number } {
    const arr = this.chains.get(chainType)?.get(pkgId) ?? [];
    for (let i = 0; i < arr.length; i++) {
      const ev = arr[i];
      const expectedPrev = i === 0 ? GENESIS_HASH : arr[i - 1].curr_hash;
      if (ev.prev_hash !== expectedPrev) {
        return { ok: false, brokenAt: i };
      }
      const recomputed = computeEventHash(ev.prev_hash, ev.payload as unknown as Record<string, unknown>);
      if (recomputed !== ev.curr_hash) {
        return { ok: false, brokenAt: i };
      }
    }
    return { ok: true };
  }

  /** 调试用：所有 pkgId 列表 */
  listPkgIds(): string[] {
    const set = new Set<string>();
    for (const bucket of this.chains.values()) {
      for (const k of bucket.keys()) set.add(k);
    }
    return Array.from(set).sort();
  }
}

/** 全局默认 store（单例，便于脚本与测试共用） */
let _defaultStore: AuditStore | null = null;
export function getDefaultAuditStore(): AuditStore {
  if (!_defaultStore) _defaultStore = new AuditStore();
  return _defaultStore;
}

export function resetDefaultAuditStore(): void {
  _defaultStore = new AuditStore();
}

// ---------------------------------------------------------------------------
// Merkle 全链合并（用整条链的所有事件作为叶子构造 Merkle 树）
// ---------------------------------------------------------------------------

/**
 * 用整条链的事件 curr_hash 作为叶子，构造 Merkle 树（用于飞检报告「事件级完整性」展示）。
 *  - 输入：events 数组（带 curr_hash）
 *  - 输出：MerkleTree（root + height + leaves）
 */
export function buildChainMerkle<T>(
  events: HashEvent<T>[],
): { root: string; height: number; leaves: string[] } {
  if (events.length === 0) {
    return { root: GENESIS_HASH, height: 0, leaves: [] };
  }
  const leaves = events.map((e) => e.curr_hash);
  const tree = buildMerkleTree(leaves);
  return { root: tree.root, height: tree.height, leaves: tree.leaves };
}