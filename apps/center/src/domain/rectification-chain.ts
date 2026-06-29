/**
 * antibiotic-rule-fleet · 整改链 + 申诉链（M5 · Task #30）
 *
 * 职责：记录每个整改工单的全生命周期事件（created / assigned / resolved /
 *       closed / reopened）以及独立的申诉分支事件，形成两条 SM3 流式哈希链。
 *
 * 两条链：
 *   1. 整改链 rectification_event
 *      - 主键：ticket_id（同 ticket 内 seq 0..n）
 *      - 哈希算法：curr_hash = SM3(prev_hash + canonical(payload))
 *   2. 申诉链 appeal_event
 *      - 主键：ticket_id（同 ticket 内 seq 0..n）
 *      - 哈希算法：curr_hash = SM3(prev_hash + canonical(payload))
 *      - 仅当申诉被触发时才会有事件；空链 = GENESIS_HASH
 *
 * 整合 hash：
 *   computeTicketHash(ticketId) = SM3(rectification_chain_root + appeal_chain_root)
 *   - 两链都为空 → SM3(GENESIS + GENESIS) — 单一稳定值
 *   - 仅整改无申诉 → SM3(root_rect + GENESIS)
 *   - 有申诉 → SM3(root_rect + root_appeal)
 *
 * 与 rectification.ts 的关系：
 *   - rectification.ts 负责工单状态机与 store；本模块负责链式哈希与申诉留痕
 *   - 业务操作（createTicket / assignTicket / …）在 rectification.ts 中按
 *     auditStore.appendRectification 写入；本模块提供独立的链存储，便于
 *     三链合并（merkle.ts#computeAuditRoot）与飞检报告导出
 *   - 二者并存：audit.ts 是「按 pkg_id 聚合」的总线；rectification-chain.ts
 *     是「按 ticket_id 维度」的专用门面，便于工单级哈希查询
 *
 * 与 rule-change-chain.ts / execution-chain.ts 的差异：
 *   - 主键是 ticket_id（非 pkg_id / hospital_id）
 *   - 额外维护 appeal_chain（独立子链）
 *   - computeTicketHash 整合两链根哈希
 *
 * 反拟真纪律：
 *   - 所有 ticket_id / hospital_id / order_pseudo_id 使用 <EXAMPLE_TICKET_*> /
 *     <EXAMPLE_HOSPITAL_ID> / <PSEUDO_ORDER_*> 占位
 */

import { Sm3Stream } from "./merkle.js";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class RectificationChainError extends Error {
  public readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "RectificationChainError";
    this.code = code;
  }
}

export class InvalidRectificationEventError extends RectificationChainError {
  constructor(reason: string) {
    super(`invalid rectification event: ${reason}`, "INVALID_RECTIFICATION_EVENT");
  }
}

export class InvalidAppealEventError extends RectificationChainError {
  constructor(reason: string) {
    super(`invalid appeal event: ${reason}`, "INVALID_APPEAL_EVENT");
  }
}

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 链 genesis（前一条 hash = 64 个 '0'） */
export const GENESIS_HASH = "0".repeat(64);

/** 整改事件类型（与 audit.ts#RectificationEvent.event_type 对齐） */
export const RECTIFICATION_EVENT_TYPES = [
  "created",
  "assigned",
  "resolved",
  "closed",
  "reopened",
] as const;
export type RectificationEventType = (typeof RECTIFICATION_EVENT_TYPES)[number];

/** 申诉事件类型 */
export const APPEAL_EVENT_TYPES = ["appeal_submitted", "appeal_reviewed"] as const;
export type AppealEventType = (typeof APPEAL_EVENT_TYPES)[number];

// ---------------------------------------------------------------------------
// 数据契约
// ---------------------------------------------------------------------------

/** 整改事件 payload */
export interface RectificationChainPayload {
  ticket_id: string;
  pkg_id: string;
  hospital_id: string;
  event_type: RectificationEventType;
  actor: string;
  ts: string; // ISO8601
  /** 自由 payload（如 assignee / resolution_note / reason 等） */
  metadata?: Record<string, unknown>;
}

/** 申诉事件 payload */
export interface AppealChainPayload {
  ticket_id: string;
  pkg_id: string;
  hospital_id: string;
  event_type: AppealEventType;
  appellant: string;
  actor: string;
  ts: string; // ISO8601
  /** 申诉理由 / 证据 / 复核结论 */
  metadata?: Record<string, unknown>;
}

/** 带 hash 的整改链事件 */
export interface HashedRectificationEvent {
  /** 自增序号（per ticket 内 0 起） */
  seq: number;
  /** 前一条 curr_hash（首条 = GENESIS_HASH） */
  prev_hash: string;
  /** 当前 hash = SM3(prev_hash + canonical(payload)) */
  curr_hash: string;
  payload: RectificationChainPayload;
}

/** 带 hash 的申诉链事件 */
export interface HashedAppealEvent {
  /** 自增序号（per ticket 内 0 起） */
  seq: number;
  prev_hash: string;
  curr_hash: string;
  payload: AppealChainPayload;
}

/** 校验结果 */
export interface RectificationVerifyResult {
  ok: boolean;
  /** 校验范围内事件条数 */
  checked: number;
  /** 链总条数 */
  total: number;
  brokenAt?: number;
  brokenReason?: "prev_hash_mismatch" | "curr_hash_mismatch";
}

// ---------------------------------------------------------------------------
// 工具：canonical 序列化
// ---------------------------------------------------------------------------

/** 与 rule-change-chain.ts#canonicalizeChangePayload 语义一致：key 升序、剔除 undefined */
export function canonicalizeRectificationPayload(payload: RectificationChainPayload): string {
  const obj: Record<string, unknown> = {};
  const keys = Object.keys(payload).sort();
  for (const k of keys) {
    const v = (payload as unknown as Record<string, unknown>)[k];
    if (v === undefined) continue;
    obj[k] = v;
  }
  return JSON.stringify(obj);
}

export function canonicalizeAppealPayload(payload: AppealChainPayload): string {
  const obj: Record<string, unknown> = {};
  const keys = Object.keys(payload).sort();
  for (const k of keys) {
    const v = (payload as unknown as Record<string, unknown>)[k];
    if (v === undefined) continue;
    obj[k] = v;
  }
  return JSON.stringify(obj);
}

/** 计算整改事件 hash */
export function computeRectificationEventHash(
  prevHash: string,
  payload: RectificationChainPayload,
): string {
  if (typeof prevHash !== "string" || !/^[0-9a-f]{64}$/i.test(prevHash)) {
    throw new RectificationChainError(
      `prevHash must be 64 hex chars, got: "${prevHash}"`,
      "INVALID_PREV_HASH",
    );
  }
  const canonical = canonicalizeRectificationPayload(payload);
  return new Sm3Stream().update(prevHash).update(canonical).digest();
}

/** 计算申诉事件 hash */
export function computeAppealEventHash(
  prevHash: string,
  payload: AppealChainPayload,
): string {
  if (typeof prevHash !== "string" || !/^[0-9a-f]{64}$/i.test(prevHash)) {
    throw new RectificationChainError(
      `prevHash must be 64 hex chars, got: "${prevHash}"`,
      "INVALID_PREV_HASH",
    );
  }
  const canonical = canonicalizeAppealPayload(payload);
  return new Sm3Stream().update(prevHash).update(canonical).digest();
}

// ---------------------------------------------------------------------------
// 字段校验
// ---------------------------------------------------------------------------

/** 强化 ISO8601 校验 */
export function isStrictIso8601(s: string): boolean {
  if (typeof s !== "string" || s.length === 0) return false;
  if (Number.isNaN(Date.parse(s))) return false;
  if (!/T/.test(s)) return false;
  return /(Z|[+-]\d{2}:?\d{2})$/.test(s);
}

/** 校验整改事件 payload */
export function validateRectificationEventPayload(
  payload: RectificationChainPayload,
): void {
  if (!payload || typeof payload !== "object") {
    throw new InvalidRectificationEventError("payload is not an object");
  }
  const required: (keyof RectificationChainPayload)[] = [
    "ticket_id",
    "pkg_id",
    "hospital_id",
    "event_type",
    "actor",
    "ts",
  ];
  for (const k of required) {
    const v = payload[k];
    if (v === undefined || v === null || v === "") {
      throw new InvalidRectificationEventError(`missing field: ${k}`);
    }
  }
  if (!RECTIFICATION_EVENT_TYPES.includes(payload.event_type)) {
    throw new InvalidRectificationEventError(
      `invalid event_type: ${payload.event_type} (expected one of ${RECTIFICATION_EVENT_TYPES.join(", ")})`,
    );
  }
  if (!isStrictIso8601(payload.ts)) {
    throw new InvalidRectificationEventError(
      `invalid ts: ${payload.ts} (must be strict ISO8601)`,
    );
  }
}

/** 校验申诉事件 payload */
export function validateAppealEventPayload(payload: AppealChainPayload): void {
  if (!payload || typeof payload !== "object") {
    throw new InvalidAppealEventError("payload is not an object");
  }
  const required: (keyof AppealChainPayload)[] = [
    "ticket_id",
    "pkg_id",
    "hospital_id",
    "event_type",
    "appellant",
    "actor",
    "ts",
  ];
  for (const k of required) {
    const v = payload[k];
    if (v === undefined || v === null || v === "") {
      throw new InvalidAppealEventError(`missing field: ${k}`);
    }
  }
  if (!APPEAL_EVENT_TYPES.includes(payload.event_type)) {
    throw new InvalidAppealEventError(
      `invalid event_type: ${payload.event_type} (expected one of ${APPEAL_EVENT_TYPES.join(", ")})`,
    );
  }
  if (!isStrictIso8601(payload.ts)) {
    throw new InvalidAppealEventError(
      `invalid ts: ${payload.ts} (must be strict ISO8601)`,
    );
  }
}

// ---------------------------------------------------------------------------
// 整改链存储
// ---------------------------------------------------------------------------

/**
 * 整改链存储（in-memory）。
 * - Map<ticketId, events[]>：按工单 ID 分组追加
 * - 与 audit.ts#AuditStore 同源但独立；提供 ticket 级完整性校验
 */
export class RectificationChainStore {
  private chains: Map<string, HashedRectificationEvent[]> = new Map();

  // ---- 基础 CRUD ----
  append(
    payload: RectificationChainPayload,
    opts: { skipFieldValidation?: boolean } = {},
  ): HashedRectificationEvent {
    if (!opts.skipFieldValidation) {
      validateRectificationEventPayload(payload);
    }
    const ticketId = payload.ticket_id;
    if (!ticketId) {
      throw new InvalidRectificationEventError("ticket_id is required for chain key");
    }
    const arr = this.getOrCreate(ticketId);
    const prev = arr.length === 0 ? GENESIS_HASH : arr[arr.length - 1].curr_hash;
    const curr = computeRectificationEventHash(prev, payload);
    const hashed: HashedRectificationEvent = {
      seq: arr.length,
      prev_hash: prev,
      curr_hash: curr,
      payload: { ...payload },
    };
    arr.push(hashed);
    return hashed;
  }

  get(ticketId: string): HashedRectificationEvent[] {
    const arr = this.chains.get(ticketId);
    if (!arr) return [];
    return arr.map((ev) => ({
      seq: ev.seq,
      prev_hash: ev.prev_hash,
      curr_hash: ev.curr_hash,
      payload: {
        ...ev.payload,
        metadata: ev.payload.metadata ? { ...ev.payload.metadata } : undefined,
      },
    }));
  }

  listTicketIds(): string[] {
    return Array.from(this.chains.keys()).sort();
  }

  size(ticketId: string): number {
    return this.chains.get(ticketId)?.length ?? 0;
  }

  clear(): void {
    this.chains.clear();
  }

  /** 链根（最后一条 curr_hash；空链 = GENESIS_HASH） */
  chainRoot(ticketId: string): string {
    const arr = this.chains.get(ticketId);
    if (!arr || arr.length === 0) return GENESIS_HASH;
    return arr[arr.length - 1].curr_hash;
  }

  /** 完整性校验 */
  verify(ticketId: string): RectificationVerifyResult {
    const arr = this.chains.get(ticketId) ?? [];
    for (let i = 0; i < arr.length; i++) {
      const ev = arr[i];
      const expectedPrev = i === 0 ? GENESIS_HASH : arr[i - 1].curr_hash;
      if (ev.prev_hash !== expectedPrev) {
        return {
          ok: false,
          checked: i,
          total: arr.length,
          brokenAt: i,
          brokenReason: "prev_hash_mismatch",
        };
      }
      const recomputed = computeRectificationEventHash(ev.prev_hash, ev.payload);
      if (recomputed !== ev.curr_hash) {
        return {
          ok: false,
          checked: i,
          total: arr.length,
          brokenAt: i,
          brokenReason: "curr_hash_mismatch",
        };
      }
    }
    return { ok: true, checked: arr.length, total: arr.length };
  }

  private getOrCreate(ticketId: string): HashedRectificationEvent[] {
    let arr = this.chains.get(ticketId);
    if (!arr) {
      arr = [];
      this.chains.set(ticketId, arr);
    }
    return arr;
  }
}

// ---------------------------------------------------------------------------
// 申诉链存储（独立子链）
// ---------------------------------------------------------------------------

/**
 * 申诉链存储（in-memory，独立于整改链）。
 * - 仅记录申诉相关事件（appeal_submitted / appeal_reviewed）
 * - 同一 ticket 可多次申诉（每次独立 seq）
 */
export class AppealChainStore {
  private chains: Map<string, HashedAppealEvent[]> = new Map();

  append(
    payload: AppealChainPayload,
    opts: { skipFieldValidation?: boolean } = {},
  ): HashedAppealEvent {
    if (!opts.skipFieldValidation) {
      validateAppealEventPayload(payload);
    }
    const ticketId = payload.ticket_id;
    if (!ticketId) {
      throw new InvalidAppealEventError("ticket_id is required for chain key");
    }
    const arr = this.getOrCreate(ticketId);
    const prev = arr.length === 0 ? GENESIS_HASH : arr[arr.length - 1].curr_hash;
    const curr = computeAppealEventHash(prev, payload);
    const hashed: HashedAppealEvent = {
      seq: arr.length,
      prev_hash: prev,
      curr_hash: curr,
      payload: { ...payload },
    };
    arr.push(hashed);
    return hashed;
  }

  get(ticketId: string): HashedAppealEvent[] {
    const arr = this.chains.get(ticketId);
    if (!arr) return [];
    return arr.map((ev) => ({
      seq: ev.seq,
      prev_hash: ev.prev_hash,
      curr_hash: ev.curr_hash,
      payload: {
        ...ev.payload,
        metadata: ev.payload.metadata ? { ...ev.payload.metadata } : undefined,
      },
    }));
  }

  listTicketIds(): string[] {
    return Array.from(this.chains.keys()).sort();
  }

  size(ticketId: string): number {
    return this.chains.get(ticketId)?.length ?? 0;
  }

  clear(): void {
    this.chains.clear();
  }

  chainRoot(ticketId: string): string {
    const arr = this.chains.get(ticketId);
    if (!arr || arr.length === 0) return GENESIS_HASH;
    return arr[arr.length - 1].curr_hash;
  }

  verify(ticketId: string): RectificationVerifyResult {
    const arr = this.chains.get(ticketId) ?? [];
    for (let i = 0; i < arr.length; i++) {
      const ev = arr[i];
      const expectedPrev = i === 0 ? GENESIS_HASH : arr[i - 1].curr_hash;
      if (ev.prev_hash !== expectedPrev) {
        return {
          ok: false,
          checked: i,
          total: arr.length,
          brokenAt: i,
          brokenReason: "prev_hash_mismatch",
        };
      }
      const recomputed = computeAppealEventHash(ev.prev_hash, ev.payload);
      if (recomputed !== ev.curr_hash) {
        return {
          ok: false,
          checked: i,
          total: arr.length,
          brokenAt: i,
          brokenReason: "curr_hash_mismatch",
        };
      }
    }
    return { ok: true, checked: arr.length, total: arr.length };
  }

  private getOrCreate(ticketId: string): HashedAppealEvent[] {
    let arr = this.chains.get(ticketId);
    if (!arr) {
      arr = [];
      this.chains.set(ticketId, arr);
    }
    return arr;
  }
}

// ---------------------------------------------------------------------------
// 整合 ticket hash：SM3(rect_root + appeal_root)
// ---------------------------------------------------------------------------

/**
 * 整合工单 hash = SM3(rectification_chain_root + appeal_chain_root)
 *
 *  - 双链均空：SM3(GENESIS + GENESIS) — 稳定占位
 *  - 仅整改无申诉：SM3(root_rect + GENESIS)
 *  - 整改 + 申诉：SM3(root_rect + root_appeal)
 *
 * 用于飞检报告中的 ticket 整合哈希（与 rectification_chain 分支独立）。
 */
export function computeTicketHash(
  ticketId: string,
  stores: {
    rectification: RectificationChainStore;
    appeal: AppealChainStore;
  },
): string {
  const rectRoot = stores.rectification.chainRoot(ticketId);
  const appealRoot = stores.appeal.chainRoot(ticketId);
  return new Sm3Stream().update(rectRoot).update(appealRoot).digest();
}

// ---------------------------------------------------------------------------
// 顶层门面：默认 store
// ---------------------------------------------------------------------------

let _defaultRectStore: RectificationChainStore | null = null;
let _defaultAppealStore: AppealChainStore | null = null;

export function getDefaultRectificationChainStore(): RectificationChainStore {
  if (!_defaultRectStore) _defaultRectStore = new RectificationChainStore();
  return _defaultRectStore;
}
export function resetDefaultRectificationChainStore(): void {
  _defaultRectStore = new RectificationChainStore();
}

export function getDefaultAppealChainStore(): AppealChainStore {
  if (!_defaultAppealStore) _defaultAppealStore = new AppealChainStore();
  return _defaultAppealStore;
}
export function resetDefaultAppealChainStore(): void {
  _defaultAppealStore = new AppealChainStore();
}

// ---------------------------------------------------------------------------
// 顶层 API（基于默认 store）
// ---------------------------------------------------------------------------

/** 顶层 appendRectificationEvent */
export function appendRectificationEvent(
  payload: RectificationChainPayload,
  opts: { skipFieldValidation?: boolean } = {},
): HashedRectificationEvent {
  return getDefaultRectificationChainStore().append(payload, opts);
}

/** 顶层 appendAppealEvent */
export function appendAppealEvent(
  payload: AppealChainPayload,
  opts: { skipFieldValidation?: boolean } = {},
): HashedAppealEvent {
  return getDefaultAppealChainStore().append(payload, opts);
}

/** 获取整改链 */
export function getRectificationChain(ticketId: string): HashedRectificationEvent[] {
  return getDefaultRectificationChainStore().get(ticketId);
}

/** 获取申诉链 */
export function getAppealChain(ticketId: string): HashedAppealEvent[] {
  return getDefaultAppealChainStore().get(ticketId);
}

/** 校验整改链 */
export function verifyRectificationChain(ticketId: string): RectificationVerifyResult {
  return getDefaultRectificationChainStore().verify(ticketId);
}

/** 校验申诉链 */
export function verifyAppealChain(ticketId: string): RectificationVerifyResult {
  return getDefaultAppealChainStore().verify(ticketId);
}

/** 整改链根哈希 */
export function getRectificationChainRoot(ticketId: string): string {
  return getDefaultRectificationChainStore().chainRoot(ticketId);
}

/** 申诉链根哈希 */
export function getAppealChainRoot(ticketId: string): string {
  return getDefaultAppealChainStore().chainRoot(ticketId);
}

/** 工单整合 hash（双链根 SM3 合并） */
export function getTicketHash(ticketId: string): string {
  return computeTicketHash(ticketId, {
    rectification: getDefaultRectificationChainStore(),
    appeal: getDefaultAppealChainStore(),
  });
}

/** 列出所有 ticket_id */
export function listRectificationTicketIds(): string[] {
  return getDefaultRectificationChainStore().listTicketIds();
}

export function listAppealTicketIds(): string[] {
  return getDefaultAppealChainStore().listTicketIds();
}

// ---------------------------------------------------------------------------
// 便捷类：RectificationChain（可注入 store）
// ---------------------------------------------------------------------------

/**
 * 可注入 store 的链管理器（适合 DI / 测试隔离场景）。
 *  - 默认使用 getDefaultRectificationChainStore() / getDefaultAppealChainStore()
 *  - 构造时也可传入独立 stores（用于多 store 并存测试）
 */
export class RectificationChain {
  private readonly rectStore: RectificationChainStore;
  private readonly appealStore: AppealChainStore;

  constructor(
    rectStore?: RectificationChainStore,
    appealStore?: AppealChainStore,
  ) {
    this.rectStore = rectStore ?? new RectificationChainStore();
    this.appealStore = appealStore ?? new AppealChainStore();
  }

  // ---- 整改链 ----
  appendRectification(
    payload: RectificationChainPayload,
    opts: { skipFieldValidation?: boolean } = {},
  ): HashedRectificationEvent {
    return this.rectStore.append(payload, opts);
  }

  getRectification(ticketId: string): HashedRectificationEvent[] {
    return this.rectStore.get(ticketId);
  }

  verifyRectification(ticketId: string): RectificationVerifyResult {
    return this.rectStore.verify(ticketId);
  }

  rectificationRoot(ticketId: string): string {
    return this.rectStore.chainRoot(ticketId);
  }

  // ---- 申诉链 ----
  appendAppeal(
    payload: AppealChainPayload,
    opts: { skipFieldValidation?: boolean } = {},
  ): HashedAppealEvent {
    return this.appealStore.append(payload, opts);
  }

  getAppeal(ticketId: string): HashedAppealEvent[] {
    return this.appealStore.get(ticketId);
  }

  verifyAppeal(ticketId: string): RectificationVerifyResult {
    return this.appealStore.verify(ticketId);
  }

  appealRoot(ticketId: string): string {
    return this.appealStore.chainRoot(ticketId);
  }

  // ---- 整合 ----
  ticketHash(ticketId: string): string {
    return computeTicketHash(ticketId, {
      rectification: this.rectStore,
      appeal: this.appealStore,
    });
  }

  // ---- 元信息 ----
  rectificationSize(ticketId: string): number {
    return this.rectStore.size(ticketId);
  }

  appealSize(ticketId: string): number {
    return this.appealStore.size(ticketId);
  }

  listRectificationTicketIds(): string[] {
    return this.rectStore.listTicketIds();
  }

  listAppealTicketIds(): string[] {
    return this.appealStore.listTicketIds();
  }

  getRectificationStore(): RectificationChainStore {
    return this.rectStore;
  }

  getAppealStore(): AppealChainStore {
    return this.appealStore;
  }
}