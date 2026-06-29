/**
 * antibiotic-rule-fleet · 规则变更链（M5 · Task #28）
 *
 * 职责：记录 RulePackage 状态转换（draft → pharmacy_signed → medical_signed →
 *       sealed → distributing → retired）并以 SM3 流式哈希构成不可篡改链。
 *
 * 链式追加算法：
 *   curr_hash = SM3(prev_hash + canonical(payload))
 *   - prev_hash = 上一条事件的 curr_hash（首条 = 64 个 '0'）
 *   - canonical = 字段稳定序列化（key 排序）
 *
 * 核心 API：
 *   - appendChangeEvent(pkgId, fromState, toState, signerFp, opts?)
 *     校验状态机合法 → 计算 curr_hash → 写入 → 返回带 hash 的事件
 *   - verifyRuleChangeChain(pkgId) → { ok, brokenAt?, total }
 *     逐条重算 prev_hash + curr_hash 校验完整性
 *   - getRuleChangeChain(pkgId) → events
 *   - listAllPkgIds() / chainRoot(pkgId) → 根哈希
 *
 * 与 audit.ts 的关系：
 *   - 本模块为「规则变更链」专用门面，专注于状态转换事件
 *   - audit.ts 是三链聚合视图（执行链 / 整改链 / 变更链），appendRuleChange 转发到本模块
 *   - 单一来源：RuleChangeStore 内存表（与 audit.ts 共享 GENESIS_HASH 习惯）
 *
 * 反拟真纪律：
 *   - 所有默认 hospital_id / pkg_id / signer_fingerprint 使用 <EXAMPLE_*> 占位
 *   - 实际部署中 pkg_id 为 UUID v4，signer_fingerprint 为 SM3 摘要
 */

import { Sm3Stream } from "./merkle.js";
import {
  canTransition as canTransitionFromSigner,
  RULE_PACKAGE_STATES,
  type RulePackageState,
} from "./signer.js";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class InvalidStateTransitionError extends Error {
  public readonly code = "INVALID_STATE_TRANSITION";
  public readonly fromState: string | null;
  public readonly toState: string;
  constructor(fromState: string | null, toState: string) {
    super(
      `invalid state transition: ${fromState ?? "<null>"} -> ${toState} ` +
        `(allowed transitions are enforced by signer.ts canTransition)`,
    );
    this.name = "InvalidStateTransitionError";
    this.fromState = fromState;
    this.toState = toState;
  }
}

export class RuleChangeChainError extends Error {
  public readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "RuleChangeChainError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 链 genesis（前一条 hash = 64 个 '0'） */
export const GENESIS_HASH = "0".repeat(64);

/** SM3 digest 长度（hex chars） */
const HASH_HEX_LEN = 64;

// ---------------------------------------------------------------------------
// 数据契约
// ---------------------------------------------------------------------------

/** appendChangeEvent 接受的 opts（可选扩展字段） */
export interface AppendChangeEventOptions {
  /** 操作者（一般为 system / pharmacy_director / medical_director / 中心调度） */
  actor?: string;
  /** 转换时间戳（默认 = now() ISO8601） */
  timestamp?: string;
  /** 自由 metadata（sealed_at / rollback_reason / distribution_id 等） */
  metadata?: Record<string, unknown>;
  /** 测试钩子：跳过状态机校验（默认 false） */
  skipStateMachineValidation?: boolean;
}

/** 规则变更事件 payload（与 audit.ts#RuleChangeEvent 对齐） */
export interface ChangeEventPayload {
  pkg_id: string;
  from_state: string | null;
  to_state: string;
  signer_fingerprint: string | null;
  actor: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

/** 带 hash 的链事件 */
export interface HashedChangeEvent {
  /** 自增序号（0 起） */
  seq: number;
  /** 前一条 curr_hash（首条 = GENESIS_HASH） */
  prev_hash: string;
  /** 当前 hash = SM3(prev_hash + canonical(payload)) */
  curr_hash: string;
  /** 事件 payload */
  payload: ChangeEventPayload;
}

/** verifyRuleChangeChain 返回 */
export interface VerifyResult {
  ok: boolean;
  /** 链总条数 */
  total: number;
  /** 检测到破坏的位置（0-based；无破坏时为 undefined） */
  brokenAt?: number;
  /** 破坏原因（hash mismatch / prev_hash mismatch） */
  brokenReason?: "prev_hash_mismatch" | "curr_hash_mismatch";
}

// ---------------------------------------------------------------------------
// 工具：canonical 序列化
// ---------------------------------------------------------------------------

/**
 * 将 payload 序列化为稳定字符串：key 升序、undefined 字段剔除。
 * 与 audit.ts#canonicalizePayload 保持语义一致（独立实现以避免循环依赖）。
 */
export function canonicalizeChangePayload(payload: ChangeEventPayload): string {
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
export function computeChangeEventHash(
  prevHash: string,
  payload: ChangeEventPayload,
): string {
  if (typeof prevHash !== "string" || !/^[0-9a-f]{64}$/i.test(prevHash)) {
    throw new RuleChangeChainError(
      `prevHash must be 64 hex chars, got: "${prevHash}"`,
      "INVALID_PREV_HASH",
    );
  }
  const canonical = canonicalizeChangePayload(payload);
  return new Sm3Stream().update(prevHash).update(canonical).digest();
}

// ---------------------------------------------------------------------------
// 内存存储 + 门面
// ---------------------------------------------------------------------------

/**
 * 规则变更链存储（in-memory）。
 * - Map<pkgId, events[]>：按规则包分组追加
 * - 单一来源：appendChangeEvent 写入时计算 hash，verify 时重算
 * - 与 audit.ts#AuditStore 同源但独立（便于状态机集成 + 状态机测试）
 */
export class RuleChangeChainStore {
  private chains: Map<string, HashedChangeEvent[]> = new Map();

  // ---- 基础 CRUD ----
  append(payload: ChangeEventPayload): HashedChangeEvent {
    const arr = this.getOrCreate(this.keyOf(payload.pkg_id));
    const prev = arr.length === 0 ? GENESIS_HASH : arr[arr.length - 1].curr_hash;
    const curr = computeChangeEventHash(prev, payload);
    const hashed: HashedChangeEvent = {
      seq: arr.length,
      prev_hash: prev,
      curr_hash: curr,
      payload: { ...payload },
    };
    arr.push(hashed);
    return hashed;
  }

  get(pkgId: string): HashedChangeEvent[] {
    const arr = this.chains.get(this.keyOf(pkgId));
    if (!arr) return [];
    // 返回深拷贝：避免外部突变破坏链完整性契约
    return arr.map((ev) => ({
      seq: ev.seq,
      prev_hash: ev.prev_hash,
      curr_hash: ev.curr_hash,
      payload: { ...ev.payload, metadata: ev.payload.metadata ? { ...ev.payload.metadata } : undefined },
    }));
  }

  listPkgIds(): string[] {
    return Array.from(this.chains.keys()).sort();
  }

  clear(): void {
    this.chains.clear();
  }

  size(pkgId: string): number {
    return this.chains.get(this.keyOf(pkgId))?.length ?? 0;
  }

  // ---- 链根 ----
  chainRoot(pkgId: string): string {
    const arr = this.chains.get(this.keyOf(pkgId));
    if (!arr || arr.length === 0) return GENESIS_HASH;
    return arr[arr.length - 1].curr_hash;
  }

  // ---- 完整性校验 ----
  verify(pkgId: string): VerifyResult {
    const arr = this.chains.get(this.keyOf(pkgId)) ?? [];
    for (let i = 0; i < arr.length; i++) {
      const ev = arr[i];
      const expectedPrev = i === 0 ? GENESIS_HASH : arr[i - 1].curr_hash;
      if (ev.prev_hash !== expectedPrev) {
        return {
          ok: false,
          total: arr.length,
          brokenAt: i,
          brokenReason: "prev_hash_mismatch",
        };
      }
      const recomputed = computeChangeEventHash(ev.prev_hash, ev.payload);
      if (recomputed !== ev.curr_hash) {
        return {
          ok: false,
          total: arr.length,
          brokenAt: i,
          brokenReason: "curr_hash_mismatch",
        };
      }
    }
    return { ok: true, total: arr.length };
  }

  // ---- 内部 ----
  private keyOf(pkgId: string): string {
    if (!pkgId || typeof pkgId !== "string") {
      throw new RuleChangeChainError("pkg_id must be non-empty string", "INVALID_PKG_ID");
    }
    return pkgId;
  }

  private getOrCreate(pkgId: string): HashedChangeEvent[] {
    let arr = this.chains.get(pkgId);
    if (!arr) {
      arr = [];
      this.chains.set(pkgId, arr);
    }
    return arr;
  }
}

// ---------------------------------------------------------------------------
// 顶层门面
// ---------------------------------------------------------------------------

/** 默认 store 单例（供脚本与测试共用） */
let _defaultStore: RuleChangeChainStore | null = null;
export function getDefaultRuleChangeChainStore(): RuleChangeChainStore {
  if (!_defaultStore) _defaultStore = new RuleChangeChainStore();
  return _defaultStore;
}
export function resetDefaultRuleChangeChainStore(): void {
  _defaultStore = new RuleChangeChainStore();
}

/**
 * 顶层门面：appendChangeEvent
 *
 * 流程：
 *   1) 校验状态机合法（除非 opts.skipStateMachineValidation）
 *   2) 构造 payload（自动注入 actor / timestamp）
 *   3) 计算 curr_hash
 *   4) 写入 store → 返回 HashedChangeEvent
 *
 * @param pkgId             规则包 UUID（建议 UUID v4）
 * @param fromState         起始状态；首次状态转换（draft 创建）传 null
 * @param toState           目标状态
 * @param signerFingerprint 签核者 SM3 指纹（系统自动转换传 null）
 * @param opts              扩展选项
 */
export function appendChangeEvent(
  pkgId: string,
  fromState: string | null,
  toState: string,
  signerFingerprint: string | null,
  opts: AppendChangeEventOptions = {},
): HashedChangeEvent {
  // 1) 状态机校验
  if (!opts.skipStateMachineValidation) {
    validateStateMachineTransition(fromState, toState);
  }

  // 2) 构造 payload
  const payload: ChangeEventPayload = {
    pkg_id: pkgId,
    from_state: fromState,
    to_state: toState,
    signer_fingerprint: signerFingerprint,
    actor: opts.actor ?? "<SYSTEM>",
    timestamp: opts.timestamp ?? new Date().toISOString(),
    metadata: opts.metadata,
  };

  // 3) + 4) 写入
  return getDefaultRuleChangeChainStore().append(payload);
}

/** 校验状态机转换合法性（包装 signer.ts#canTransition） */
export function validateStateMachineTransition(
  fromState: string | null,
  toState: string,
): void {
  // 合法状态枚举
  if (!RULE_PACKAGE_STATES.includes(toState as RulePackageState)) {
    throw new InvalidStateTransitionError(fromState, toState);
  }
  // null -> draft 是 genesis 转换，特殊放行
  if (fromState === null) {
    if (toState !== "draft" && toState !== "sealed") {
      // sealed 直接创建（重建旧包）也允许；其他转换必须有 fromState
      throw new InvalidStateTransitionError(null, toState);
    }
    return;
  }
  // from 状态必须是合法状态
  if (!RULE_PACKAGE_STATES.includes(fromState as RulePackageState)) {
    throw new InvalidStateTransitionError(fromState, toState);
  }
  if (!canTransitionFromSigner(fromState as RulePackageState, toState as RulePackageState)) {
    throw new InvalidStateTransitionError(fromState, toState);
  }
}

// ---------------------------------------------------------------------------
// 顶层查询门面
// ---------------------------------------------------------------------------

/** 获取某 pkg 的全部链事件（副本） */
export function getRuleChangeChain(pkgId: string): HashedChangeEvent[] {
  return getDefaultRuleChangeChainStore().get(pkgId);
}

/** 顶层 verifyRuleChangeChain：完整链完整性校验 */
export function verifyRuleChangeChain(pkgId: string): VerifyResult {
  return getDefaultRuleChangeChainStore().verify(pkgId);
}

/** 链根哈希（最后一条 curr_hash；空链 = GENESIS_HASH） */
export function getRuleChangeChainRoot(pkgId: string): string {
  return getDefaultRuleChangeChainStore().chainRoot(pkgId);
}

/** 列出所有 pkgId */
export function listRuleChangeChainPkgIds(): string[] {
  return getDefaultRuleChangeChainStore().listPkgIds();
}

// ---------------------------------------------------------------------------
// 便捷类：RuleChangeChain（可注入 store）
// ---------------------------------------------------------------------------

/**
 * 可注入 store 的链管理器（适合 DI / 测试隔离场景）。
 *  - 默认使用 getDefaultRuleChangeChainStore()
 *  - 构造时也可传入独立 store（用于多 store 并存测试）
 */
export class RuleChangeChain {
  private readonly store: RuleChangeChainStore;

  constructor(store?: RuleChangeChainStore) {
    this.store = store ?? new RuleChangeChainStore();
  }

  append(
    pkgId: string,
    fromState: string | null,
    toState: string,
    signerFingerprint: string | null,
    opts: AppendChangeEventOptions = {},
  ): HashedChangeEvent {
    if (!opts.skipStateMachineValidation) {
      validateStateMachineTransition(fromState, toState);
    }
    const payload: ChangeEventPayload = {
      pkg_id: pkgId,
      from_state: fromState,
      to_state: toState,
      signer_fingerprint: signerFingerprint,
      actor: opts.actor ?? "<SYSTEM>",
      timestamp: opts.timestamp ?? new Date().toISOString(),
      metadata: opts.metadata,
    };
    return this.store.append(payload);
  }

  get(pkgId: string): HashedChangeEvent[] {
    return this.store.get(pkgId);
  }

  verify(pkgId: string): VerifyResult {
    return this.store.verify(pkgId);
  }

  chainRoot(pkgId: string): string {
    return this.store.chainRoot(pkgId);
  }

  listPkgIds(): string[] {
    return this.store.listPkgIds();
  }

  size(pkgId: string): number {
    return this.store.size(pkgId);
  }

  getStore(): RuleChangeChainStore {
    return this.store;
  }
}
