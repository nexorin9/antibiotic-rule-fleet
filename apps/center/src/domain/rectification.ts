/**
 * antibiotic-rule-fleet · 整改工单域（Task #13 · M7）
 *
 * 业务流：
 *  越权处方事件（block / escalate 决策）
 *    → 自动创建整改工单
 *    → SLA 计时（24h 提交 / 72h 闭环）
 *    → 申诉通道（成员医院可通过 API 提交申诉理由，重新进入审核流）
 *    → 整改链 hash 写入 M5 audit (RectificationEvent)
 *    → dashboard 显示工单状态分布
 *
 * 状态机（state machine）：
 *   open       — 已创建，未分配
 *   assigned   — 已分配给责任科室 / 处理人
 *   in_progress— 处理中（已收到提交材料）
 *   resolved   — 已解决（提交整改说明）
 *   appealed   — 申诉中（独立分支，由牵头医院复核）
 *   closed     — 闭环（resolve 后默认闭环；或申诉后复核完成）
 *   reopened   — 重新打开（复核后认为未整改）
 *
 * 合法转换：
 *   open       → assigned | resolved | closed
 *   assigned   → in_progress | resolved | appealed
 *   in_progress→ resolved | appealed
 *   resolved   → closed | appealed | reopened
 *   appealed   → closed (复核通过) | reopened (复核未通过)
 *   closed     → reopened (飞检发现遗漏)
 *   reopened   → assigned | resolved
 *
 * SLA：
 *   - hours_to_submit = now - created_at，阈值 24h；超时标红
 *   - hours_to_close  = now - created_at，阈值 72h；超时标红
 *   - sla_status: 'within' | 'warning' (>=80% threshold) | 'breached'
 *
 * 申诉（appeal）：
 *   - 独立分支：MemberHospital 提交 reason + evidence → status=appealed
 *   - 申诉事件入 rectification_chain（hash_event 由 audit.ts 写入）
 *   - 牵头医院复核：reopen → 重新走整改；或 close → 申诉失败
 *
 * 反拟真纪律：
 *   - 所有 order_pseudo_id / patient_pseudo_id 必为占位（如 <PSEUDO_ORDER_001>）
 *   - 默认 hospital_id / department 必为占位（<EXAMPLE_HOSPITAL_ID> / <EXAMPLE_DEPT>）
 */

import { randomUUID } from "node:crypto";
import type { RectificationEvent, AuditStore } from "./audit.js";

// ---------------------------------------------------------------------------
// 类型与常量
// ---------------------------------------------------------------------------

/** 工单状态枚举 */
export type TicketState =
  | "open"
  | "assigned"
  | "in_progress"
  | "resolved"
  | "appealed"
  | "closed"
  | "reopened";

/** 越权决策来源：拦截器或 escalate MDT 会诊 */
export type TicketSource = "block" | "escalate" | "manual";

/** SLA 状态 */
export type SlaStatus = "within" | "warning" | "breached";

/** 整改工单 */
export interface RectificationTicket {
  ticket_id: string;
  pkg_id: string;
  hospital_id: string;
  /** 责任科室（自动派单依据） */
  responsible_dept: string;
  /** 触发本工单的越权事件 ID（占位） */
  source_event_id: string;
  /** 触发本工单的处方 / 医嘱占位 ID */
  order_pseudo_id: string;
  /** 决策（pass / block / escalate） */
  decision: "block" | "escalate";
  severity: "low" | "med" | "high";
  /** 规则 ID（来自 interceptor / RulePackage） */
  rule_id: string | null;
  /** 拦截原因 */
  reason: string;
  state: TicketState;
  /** 处理人（assigned 后填入） */
  assignee: string | null;
  /** 整改说明（resolved 后填入） */
  resolution_note: string | null;
  /** 申诉理由与证据 */
  appeal: {
    appellant: string;
    reason: string;
    evidence: string;
    appealed_at: string;
  } | null;
  /** 状态历史 */
  state_history: TicketStateEvent[];
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

/** 状态历史事件 */
export interface TicketStateEvent {
  from_state: TicketState | null;
  to_state: TicketState;
  actor: string;
  ts: string;
  note?: string;
}

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class TicketError extends Error {
  public readonly code: string;
  constructor(message: string, code = "TICKET_ERROR") {
    super(message);
    this.name = "TicketError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// SLA 配置
// ---------------------------------------------------------------------------

/** SLA 阈值（小时） */
export const DEFAULT_SLA = {
  /** 提交整改材料（24h 内） */
  submitHours: 24,
  /** 闭环（72h 内） */
  closeHours: 72,
  /** 警告阈值（达到 80% 阈值时 yellow） */
  warningRatio: 0.8,
} as const;

/** SLA 状态计算结果 */
export interface SlaReport {
  /** 距 created_at 的实际小时数（保留 2 位小数） */
  hours_elapsed: number;
  hours_to_submit: number;
  hours_to_close: number;
  submit_sla: SlaStatus;
  close_sla: SlaStatus;
  /** 总体 SLA 状态（按最严格一档） */
  overall: SlaStatus;
  /** 工单是否已闭环（闭环后不再算 SLA） */
  closed: boolean;
}

/** 计算 SLA 报告 */
export function computeSla(
  ticket: RectificationTicket,
  now: Date = new Date(),
): SlaReport {
  const created = new Date(ticket.created_at).getTime();
  const elapsedMs = now.getTime() - created;
  const hours_elapsed = Math.max(0, Math.round((elapsedMs / 3_600_000) * 100) / 100);

  // 闭环后 SLA 报告固定为 within + closed=true
  if (ticket.closed_at) {
    const closedHours =
      Math.round(
        ((new Date(ticket.closed_at).getTime() - created) / 3_600_000) * 100,
      ) / 100;
    return {
      hours_elapsed: closedHours,
      hours_to_submit: DEFAULT_SLA.submitHours,
      hours_to_close: DEFAULT_SLA.closeHours,
      submit_sla: closedHours <= DEFAULT_SLA.submitHours ? "within" : "breached",
      close_sla: closedHours <= DEFAULT_SLA.closeHours ? "within" : "breached",
      overall:
        closedHours <= DEFAULT_SLA.submitHours && closedHours <= DEFAULT_SLA.closeHours
          ? "within"
          : "breached",
      closed: true,
    };
  }

  const submitStatus = slaStatusByHours(hours_elapsed, DEFAULT_SLA.submitHours);
  const closeStatus = slaStatusByHours(hours_elapsed, DEFAULT_SLA.closeHours);
  const overall = worstSla(submitStatus, closeStatus);

  return {
    hours_elapsed,
    hours_to_submit: DEFAULT_SLA.submitHours,
    hours_to_close: DEFAULT_SLA.closeHours,
    submit_sla: submitStatus,
    close_sla: closeStatus,
    overall,
    closed: false,
  };
}

function slaStatusByHours(elapsed: number, threshold: number): SlaStatus {
  if (elapsed >= threshold) return "breached";
  if (elapsed >= threshold * DEFAULT_SLA.warningRatio) return "warning";
  return "within";
}

function worstSla(a: SlaStatus, b: SlaStatus): SlaStatus {
  const rank: Record<SlaStatus, number> = { within: 0, warning: 1, breached: 2 };
  return rank[a] >= rank[b] ? a : b;
}

// ---------------------------------------------------------------------------
// 状态机
// ---------------------------------------------------------------------------

/** 合法状态转换表 */
const TRANSITIONS: Record<TicketState, ReadonlyArray<TicketState>> = {
  open: ["assigned", "resolved", "closed"],
  assigned: ["in_progress", "resolved", "appealed"],
  in_progress: ["resolved", "appealed"],
  resolved: ["closed", "appealed", "reopened"],
  appealed: ["closed", "reopened"],
  closed: ["reopened"],
  reopened: ["assigned", "resolved"],
};

/** 判断状态转换是否合法 */
export function canTransition(from: TicketState, to: TicketState): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

/** 状态机检查函数；非法转换抛 TicketError */
function assertTransition(from: TicketState, to: TicketState): void {
  if (!canTransition(from, to)) {
    throw new TicketError(
      `illegal ticket state transition: ${from} → ${to}`,
      "ILLEGAL_TRANSITION",
    );
  }
}

// ---------------------------------------------------------------------------
// 工单存储（in-memory；后续 Task #38 切换 PgStore）
// ---------------------------------------------------------------------------

export interface RectificationTicketStore {
  save(ticket: RectificationTicket): Promise<RectificationTicket>;
  get(ticketId: string): Promise<RectificationTicket | null>;
  list(filter?: ListTicketFilter): Promise<RectificationTicket[]>;
  update(ticketId: string, patch: Partial<RectificationTicket>): Promise<RectificationTicket>;
  count(): Promise<number>;
}

export interface ListTicketFilter {
  state?: TicketState;
  hospital_id?: string;
  responsible_dept?: string;
  /** 按 SLA 状态过滤（依赖 now） */
  sla?: SlaStatus;
  limit?: number;
}

/** 内存版工单存储（默认；测试用此） */
export class InMemoryTicketStore implements RectificationTicketStore {
  private tickets = new Map<string, RectificationTicket>();

  async save(ticket: RectificationTicket): Promise<RectificationTicket> {
    this.tickets.set(ticket.ticket_id, ticket);
    return ticket;
  }

  async get(ticketId: string): Promise<RectificationTicket | null> {
    return this.tickets.get(ticketId) ?? null;
  }

  async list(filter: ListTicketFilter = {}): Promise<RectificationTicket[]> {
    const limit = filter.limit ?? 200;
    const now = new Date();
    const out: RectificationTicket[] = [];
    for (const t of this.tickets.values()) {
      if (filter.state && t.state !== filter.state) continue;
      if (filter.hospital_id && t.hospital_id !== filter.hospital_id) continue;
      if (filter.responsible_dept && t.responsible_dept !== filter.responsible_dept) continue;
      if (filter.sla) {
        const sla = computeSla(t, now);
        if (sla.overall !== filter.sla) continue;
      }
      out.push(t);
    }
    out.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    return out.slice(0, limit);
  }

  async update(
    ticketId: string,
    patch: Partial<RectificationTicket>,
  ): Promise<RectificationTicket> {
    const cur = this.tickets.get(ticketId);
    if (!cur) throw new TicketError(`ticket ${ticketId} not found`, "NOT_FOUND");
    const next: RectificationTicket = {
      ...cur,
      ...patch,
      ticket_id: cur.ticket_id,
      created_at: cur.created_at,
      state_history: patch.state_history ?? cur.state_history,
    };
    this.tickets.set(ticketId, next);
    return next;
  }

  async count(): Promise<number> {
    return this.tickets.size;
  }

  /** 测试钩子：清空 */
  clear(): void {
    this.tickets.clear();
  }
}

// ---------------------------------------------------------------------------
// 全局默认 store
// ---------------------------------------------------------------------------

let _defaultStore: RectificationTicketStore | null = null;
export function getDefaultTicketStore(): RectificationTicketStore {
  if (!_defaultStore) _defaultStore = new InMemoryTicketStore();
  return _defaultStore;
}
export function setDefaultTicketStore(store: RectificationTicketStore): void {
  _defaultStore = store;
}
export function resetDefaultTicketStore(): void {
  _defaultStore = new InMemoryTicketStore();
}

// ---------------------------------------------------------------------------
// 业务操作
// ---------------------------------------------------------------------------

/** 创建工单的输入参数 */
export interface CreateTicketInput {
  pkg_id: string;
  hospital_id: string;
  responsible_dept: string;
  source_event_id: string;
  order_pseudo_id: string;
  decision: "block" | "escalate";
  severity: "low" | "med" | "high";
  rule_id: string | null;
  reason: string;
  /** 工单来源（拦截器 / escalate / 人工） */
  source?: TicketSource;
  /** 提交人（系统自动或人工） */
  actor?: string;
}

/**
 * 创建整改工单（自动派单 + 写 rectification_chain）。
 * 自动派单规则（M7 · 简化版）：
 *  - block + high   → 责任科室「药剂科 + 医务科」双派单
 *  - block + med    → 责任科室「药剂科」
 *  - block + low    → 责任科室「临床科室」（降级）
 *  - escalate       → 责任科室「感染科 MDT」
 *  - manual         → 责任科室按入参传递
 */
export async function createTicket(
  input: CreateTicketInput,
  opts: {
    store?: RectificationTicketStore;
    auditStore?: AuditStore;
    now?: Date;
  } = {},
): Promise<RectificationTicket> {
  const store = opts.store ?? getDefaultTicketStore();
  const auditStore = opts.auditStore;
  const now = (opts.now ?? new Date()).toISOString();
  const actor = input.actor ?? "system";

  // 责任科室派单：传入空字符串 / null / undefined 都会触发自动派单
  const dept =
    input.responsible_dept && input.responsible_dept.trim().length > 0
      ? input.responsible_dept
      : autoAssignDept(input);

  const ticket: RectificationTicket = {
    ticket_id: randomUUID(),
    pkg_id: input.pkg_id,
    hospital_id: input.hospital_id,
    responsible_dept: dept,
    source_event_id: input.source_event_id,
    order_pseudo_id: input.order_pseudo_id,
    decision: input.decision,
    severity: input.severity,
    rule_id: input.rule_id,
    reason: input.reason,
    state: "open",
    assignee: null,
    resolution_note: null,
    appeal: null,
    state_history: [
      {
        from_state: null,
        to_state: "open",
        actor,
        ts: now,
        note: `created from ${input.source ?? input.decision}`,
      },
    ],
    created_at: now,
    updated_at: now,
    closed_at: null,
  };

  await store.save(ticket);

  // 写 rectification_chain（M5 整合）
  if (auditStore) {
    auditStore.appendRectification(input.pkg_id, {
      ticket_id: ticket.ticket_id,
      event_type: "created",
      actor,
      ts: now,
      hospital_id: input.hospital_id,
      responsible_dept: dept,
      payload: {
        decision: input.decision,
        severity: input.severity,
        rule_id: input.rule_id,
        reason: input.reason,
        source: input.source ?? input.decision,
        order_pseudo_id: input.order_pseudo_id,
      },
    });
  }

  return ticket;
}

/** 内部：自动派单规则（根据 decision + severity 推导科室） */
function autoAssignDept(input: CreateTicketInput): string {
  if (input.decision === "escalate") return "感染科 MDT 室";
  if (input.severity === "high") return "药剂科 + 医务科";
  if (input.severity === "med") return "药剂科";
  return "临床科室";
}

/** 分派工单（open/assigned/reopened → assigned 或 in_progress） */
export async function assignTicket(
  ticketId: string,
  input: { assignee: string; note?: string; actor?: string },
  opts: {
    store?: RectificationTicketStore;
    auditStore?: AuditStore;
    now?: Date;
  } = {},
): Promise<RectificationTicket> {
  const store = opts.store ?? getDefaultTicketStore();
  const auditStore = opts.auditStore;
  const now = (opts.now ?? new Date()).toISOString();
  const actor = input.actor ?? "operator";

  const ticket = await store.get(ticketId);
  if (!ticket) throw new TicketError(`ticket ${ticketId} not found`, "NOT_FOUND");

  // 合法 next：assigned（open/reopened）或 in_progress（assigned）
  const next: TicketState = ticket.state === "open" || ticket.state === "reopened" ? "assigned" : "in_progress";
  assertTransition(ticket.state, next);

  const updated = await store.update(ticketId, {
    state: next,
    assignee: input.assignee,
    updated_at: now,
    state_history: [
      ...ticket.state_history,
      { from_state: ticket.state, to_state: next, actor, ts: now, note: input.note },
    ],
  });

  if (auditStore) {
    auditStore.appendRectification(ticket.pkg_id, {
      ticket_id: ticket.ticket_id,
      event_type: "assigned",
      actor,
      ts: now,
      hospital_id: ticket.hospital_id,
      responsible_dept: ticket.responsible_dept,
      payload: { assignee: input.assignee, note: input.note },
    });
  }

  return updated;
}

/** 解决工单（assigned/in_progress/reopened → resolved） */
export async function resolveTicket(
  ticketId: string,
  input: { resolution_note: string; actor?: string },
  opts: {
    store?: RectificationTicketStore;
    auditStore?: AuditStore;
    now?: Date;
  } = {},
): Promise<RectificationTicket> {
  const store = opts.store ?? getDefaultTicketStore();
  const auditStore = opts.auditStore;
  const now = (opts.now ?? new Date()).toISOString();
  const actor = input.actor ?? "operator";

  const ticket = await store.get(ticketId);
  if (!ticket) throw new TicketError(`ticket ${ticketId} not found`, "NOT_FOUND");

  if (ticket.state === "closed") {
    throw new TicketError(
      "ticket already closed; use reopenTicket to reopen",
      "ALREADY_CLOSED",
    );
  }
  if (ticket.state === "appealed") {
    throw new TicketError(
      "ticket is under appeal; close or reopen from appealed state",
      "UNDER_APPEAL",
    );
  }
  assertTransition(ticket.state, "resolved");

  const updated = await store.update(ticketId, {
    state: "resolved",
    resolution_note: input.resolution_note,
    updated_at: now,
    state_history: [
      ...ticket.state_history,
      {
        from_state: ticket.state,
        to_state: "resolved",
        actor,
        ts: now,
        note: input.resolution_note.slice(0, 60),
      },
    ],
  });

  if (auditStore) {
    auditStore.appendRectification(ticket.pkg_id, {
      ticket_id: ticket.ticket_id,
      event_type: "resolved",
      actor,
      ts: now,
      hospital_id: ticket.hospital_id,
      responsible_dept: ticket.responsible_dept,
      payload: { resolution_note: input.resolution_note },
    });
  }

  return updated;
}

/** 申诉工单（resolved/assigned/in_progress → appealed） */
export async function appealTicket(
  ticketId: string,
  input: { appellant: string; reason: string; evidence: string; actor?: string },
  opts: {
    store?: RectificationTicketStore;
    auditStore?: AuditStore;
    now?: Date;
  } = {},
): Promise<RectificationTicket> {
  const store = opts.store ?? getDefaultTicketStore();
  const auditStore = opts.auditStore;
  const now = (opts.now ?? new Date()).toISOString();
  const actor = input.actor ?? input.appellant;

  const ticket = await store.get(ticketId);
  if (!ticket) throw new TicketError(`ticket ${ticketId} not found`, "NOT_FOUND");
  if (!["assigned", "in_progress", "resolved"].includes(ticket.state)) {
    throw new TicketError(
      `cannot appeal from state ${ticket.state}`,
      "ILLEGAL_APPEAL",
    );
  }
  assertTransition(ticket.state, "appealed");

  const appeal = {
    appellant: input.appellant,
    reason: input.reason,
    evidence: input.evidence,
    appealed_at: now,
  };

  const updated = await store.update(ticketId, {
    state: "appealed",
    appeal,
    updated_at: now,
    state_history: [
      ...ticket.state_history,
      { from_state: ticket.state, to_state: "appealed", actor, ts: now, note: input.reason.slice(0, 60) },
    ],
  });

  if (auditStore) {
    auditStore.appendRectification(ticket.pkg_id, {
      ticket_id: ticket.ticket_id,
      event_type: "appealed",
      actor,
      ts: now,
      hospital_id: ticket.hospital_id,
      responsible_dept: ticket.responsible_dept,
      payload: { appellant: input.appellant, reason: input.reason },
    });
  }

  return updated;
}

/** 闭环工单（resolved/appealed → closed） */
export async function closeTicket(
  ticketId: string,
  input: { note?: string; actor?: string },
  opts: {
    store?: RectificationTicketStore;
    auditStore?: AuditStore;
    now?: Date;
  } = {},
): Promise<RectificationTicket> {
  const store = opts.store ?? getDefaultTicketStore();
  const auditStore = opts.auditStore;
  const now = (opts.now ?? new Date()).toISOString();
  const actor = input.actor ?? "operator";

  const ticket = await store.get(ticketId);
  if (!ticket) throw new TicketError(`ticket ${ticketId} not found`, "NOT_FOUND");
  if (ticket.state === "closed") {
    throw new TicketError(
      "ticket already closed; use reopenTicket to reopen",
      "ALREADY_CLOSED",
    );
  }
  if (!["resolved", "appealed"].includes(ticket.state)) {
    throw new TicketError(
      `cannot close from state ${ticket.state}; must be resolved or appealed`,
      "ILLEGAL_CLOSE",
    );
  }
  assertTransition(ticket.state, "closed");

  const updated = await store.update(ticketId, {
    state: "closed",
    closed_at: now,
    updated_at: now,
    state_history: [
      ...ticket.state_history,
      { from_state: ticket.state, to_state: "closed", actor, ts: now, note: input.note },
    ],
  });

  if (auditStore) {
    auditStore.appendRectification(ticket.pkg_id, {
      ticket_id: ticket.ticket_id,
      event_type: "closed",
      actor,
      ts: now,
      hospital_id: ticket.hospital_id,
      responsible_dept: ticket.responsible_dept,
      payload: { note: input.note },
    });
  }

  return updated;
}

/** 重新打开工单（closed/resolved/appealed → reopened） */
export async function reopenTicket(
  ticketId: string,
  input: { reason: string; actor?: string },
  opts: {
    store?: RectificationTicketStore;
    auditStore?: AuditStore;
    now?: Date;
  } = {},
): Promise<RectificationTicket> {
  const store = opts.store ?? getDefaultTicketStore();
  const auditStore = opts.auditStore;
  const now = (opts.now ?? new Date()).toISOString();
  const actor = input.actor ?? "operator";

  const ticket = await store.get(ticketId);
  if (!ticket) throw new TicketError(`ticket ${ticketId} not found`, "NOT_FOUND");
  if (!["closed", "resolved", "appealed"].includes(ticket.state)) {
    throw new TicketError(
      `cannot reopen from state ${ticket.state}`,
      "ILLEGAL_REOPEN",
    );
  }
  assertTransition(ticket.state, "reopened");

  const updated = await store.update(ticketId, {
    state: "reopened",
    closed_at: null,
    updated_at: now,
    state_history: [
      ...ticket.state_history,
      { from_state: ticket.state, to_state: "reopened", actor, ts: now, note: input.reason.slice(0, 60) },
    ],
  });

  if (auditStore) {
    auditStore.appendRectification(ticket.pkg_id, {
      ticket_id: ticket.ticket_id,
      event_type: "reopened",
      actor,
      ts: now,
      hospital_id: ticket.hospital_id,
      responsible_dept: ticket.responsible_dept,
      payload: { reason: input.reason },
    });
  }

  return updated;
}

// ---------------------------------------------------------------------------
// MDT 会诊工单（Task #38 · M7 深化）
// ---------------------------------------------------------------------------

/**
 * MDT（多学科会诊）会诊工单数据结构。
 *
 * 业务背景：
 *   当原整改工单的 decision='escalate'（特殊级抗菌药 / 边界用例 / 资质不足的越权处方）
 *   时，单纯药剂科或临床科室无法闭环，需触发院内 MDT 会诊。
 *   本结构为「占位」（详见 task.json step 5：占位结构），后续 Task 由医务处接管会诊
 *   流程：选主席、组员、议程、会议结论。
 *
 * 生命周期（独立于原工单）：
 *   draft       — 会诊申请已创建，未排会
 *   scheduled   — 已排会（指定 chair / scheduled_at）
 *   in_progress — 会诊进行中
 *   concluded   — 会诊结束，结论已出（accepted / rejected / partial）
 *   cancelled   — 取消（与原工单合并或撤销）
 *
 * 反拟真纪律：
 *   - chair / members / scheduled_at 默认全部 <EXAMPLE_*> 占位
 *   - 不含真实患者姓名 / 住院号 / 处方号
 */
export type MdtTicketState =
  | "draft"
  | "scheduled"
  | "in_progress"
  | "concluded"
  | "cancelled";

export type MdtConclusion = "accepted" | "rejected" | "partial";

export interface MdtConsultationTicket {
  /** MDT 会诊工单 ID（独立 UUID） */
  consultation_id: string;
  /** 关联的整改工单 ID（parent_ticket_id） */
  parent_ticket_id: string;
  /** 关联的 pkg_id（继承自 parent ticket） */
  pkg_id: string;
  hospital_id: string;
  /** 会诊主题（如「特殊级抗菌药越权处方复核」） */
  topic: string;
  /** MDT 团队（如「感染科 MDT 室」） */
  mdt_team: string;
  /** 会诊主席 */
  chair: string;
  /** 会诊成员（≥1） */
  members: string[];
  /** 计划会议时间（ISO8601），占位 */
  scheduled_at: string;
  /** 实际召开时间（占位） */
  held_at: string | null;
  /** 结论（concluded 后填入） */
  conclusion: MdtConclusion | null;
  /** 结论备注 */
  conclusion_note: string | null;
  state: MdtTicketState;
  created_at: string;
  updated_at: string;
  concluded_at: string | null;
}

/** MDT 会诊工单存储接口（in-memory 占位） */
export interface MdtConsultationStore {
  save(ticket: MdtConsultationTicket): Promise<MdtConsultationTicket>;
  get(consultationId: string): Promise<MdtConsultationTicket | null>;
  getByParent(parentTicketId: string): Promise<MdtConsultationTicket[]>;
  list(): Promise<MdtConsultationTicket[]>;
  count(): Promise<number>;
}

/** 默认内存版 MDT 会诊存储 */
export class InMemoryMdtConsultationStore implements MdtConsultationStore {
  private tickets = new Map<string, MdtConsultationTicket>();

  async save(ticket: MdtConsultationTicket): Promise<MdtConsultationTicket> {
    this.tickets.set(ticket.consultation_id, ticket);
    return ticket;
  }

  async get(consultationId: string): Promise<MdtConsultationTicket | null> {
    return this.tickets.get(consultationId) ?? null;
  }

  async getByParent(parentTicketId: string): Promise<MdtConsultationTicket[]> {
    const out: MdtConsultationTicket[] = [];
    for (const t of this.tickets.values()) {
      if (t.parent_ticket_id === parentTicketId) out.push(t);
    }
    return out.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  }

  async list(): Promise<MdtConsultationTicket[]> {
    return Array.from(this.tickets.values()).sort((a, b) =>
      a.created_at < b.created_at ? 1 : -1,
    );
  }

  async count(): Promise<number> {
    return this.tickets.size;
  }

  clear(): void {
    this.tickets.clear();
  }
}

let _defaultMdtStore: MdtConsultationStore | null = null;
export function getDefaultMdtConsultationStore(): MdtConsultationStore {
  if (!_defaultMdtStore) _defaultMdtStore = new InMemoryMdtConsultationStore();
  return _defaultMdtStore;
}
export function setDefaultMdtConsultationStore(store: MdtConsultationStore): void {
  _defaultMdtStore = store;
}
export function resetDefaultMdtConsultationStore(): void {
  _defaultMdtStore = new InMemoryMdtConsultationStore();
}

/** 触发 MDT 会诊工单的输入参数 */
export interface EscalateToMdtInput {
  /** 会诊主题（如「特殊级抗菌药越权处方复核」） */
  topic: string;
  /** MDT 团队（如「感染科 MDT 室」，默认沿用 ticket.responsible_dept） */
  mdt_team?: string;
  /** 会诊主席 */
  chair: string;
  /** 会诊成员（≥1） */
  members: string[];
  /** 计划会议时间（ISO8601），占位 */
  scheduled_at: string;
  /** 触发人（系统自动 / 临床科主任 / 医务处） */
  actor?: string;
}

/**
 * 触发 MDT 会诊工单（Task #38 深化）。
 *
 * 流程：
 *   1. 校验 parent ticket 存在且 decision='escalate'（其他类型抛 MDT_TRIGGER_INVALID）
 *   2. 在 MdtConsultationStore 中创建独立 consultation_ticket
 *   3. 写 escalation_event 到 rectification_chain（event_type='escalated'）
 *      同时供 M5 audit / 飞检报告使用
 *   4. 返回新会诊工单
 *
 * 注：本任务为占位实现；会诊召开 / 结论闭环由后续医务处流程接入（不在本任务范围）。
 */
export async function escalateToMDT(
  ticketId: string,
  input: EscalateToMdtInput,
  opts: {
    ticketStore?: RectificationTicketStore;
    mdtStore?: MdtConsultationStore;
    auditStore?: AuditStore;
    now?: Date;
  } = {},
): Promise<MdtConsultationTicket> {
  const ticketStore = opts.ticketStore ?? getDefaultTicketStore();
  const mdtStore = opts.mdtStore ?? getDefaultMdtConsultationStore();
  const auditStore = opts.auditStore;
  const now = (opts.now ?? new Date()).toISOString();
  const actor = input.actor ?? "system";

  const ticket = await ticketStore.get(ticketId);
  if (!ticket) throw new TicketError(`ticket ${ticketId} not found`, "NOT_FOUND");
  if (ticket.decision !== "escalate") {
    throw new TicketError(
      `only escalate-decision tickets can trigger MDT; got decision='${ticket.decision}'`,
      "MDT_TRIGGER_INVALID",
    );
  }
  if (!input.members || input.members.length === 0) {
    throw new TicketError(
      "MDT consultation requires at least 1 member",
      "MDT_INVALID_INPUT",
    );
  }
  if (!input.topic || input.topic.trim().length === 0) {
    throw new TicketError(
      "MDT consultation topic is required",
      "MDT_INVALID_INPUT",
    );
  }

  const consultation: MdtConsultationTicket = {
    consultation_id: randomUUID(),
    parent_ticket_id: ticket.ticket_id,
    pkg_id: ticket.pkg_id,
    hospital_id: ticket.hospital_id,
    topic: input.topic,
    mdt_team: input.mdt_team ?? ticket.responsible_dept,
    chair: input.chair,
    members: [...input.members],
    scheduled_at: input.scheduled_at,
    held_at: null,
    conclusion: null,
    conclusion_note: null,
    state: "scheduled",
    created_at: now,
    updated_at: now,
    concluded_at: null,
  };

  await mdtStore.save(consultation);

  // 写 rectification_chain（M5 audit 整合）
  if (auditStore) {
    auditStore.appendRectification(ticket.pkg_id, {
      ticket_id: ticket.ticket_id,
      event_type: "escalated",
      actor,
      ts: now,
      hospital_id: ticket.hospital_id,
      responsible_dept: ticket.responsible_dept,
      payload: {
        consultation_id: consultation.consultation_id,
        mdt_team: consultation.mdt_team,
        chair: consultation.chair,
        members: consultation.members,
        scheduled_at: consultation.scheduled_at,
        topic: consultation.topic,
      },
    });
  }

  return consultation;
}

/**
 * 推进 MDT 会诊工单状态（占位实现：仅状态机校验 + 写 chain）。
 * 后续 Task 由医务处会诊流程接入。
 */
export async function updateMdtConsultation(
  consultationId: string,
  input:
    | { state: "in_progress"; held_at: string; actor?: string }
    | { state: "concluded"; conclusion: MdtConclusion; conclusion_note: string; actor?: string }
    | { state: "cancelled"; reason: string; actor?: string },
  opts: {
    mdtStore?: MdtConsultationStore;
    ticketStore?: RectificationTicketStore;
    auditStore?: AuditStore;
    now?: Date;
  } = {},
): Promise<MdtConsultationTicket> {
  const mdtStore = opts.mdtStore ?? getDefaultMdtConsultationStore();
  const auditStore = opts.auditStore;
  const now = (opts.now ?? new Date()).toISOString();
  const actor = input.actor ?? "operator";

  const cur = await mdtStore.get(consultationId);
  if (!cur) {
    throw new TicketError(`MDT consultation ${consultationId} not found`, "NOT_FOUND");
  }

  // 状态机（简易）
  const transitions: Record<MdtTicketState, MdtTicketState[]> = {
    draft: ["scheduled", "cancelled"],
    scheduled: ["in_progress", "cancelled"],
    in_progress: ["concluded", "cancelled"],
    concluded: [],
    cancelled: [],
  };
  if (!transitions[cur.state].includes(input.state)) {
    throw new TicketError(
      `illegal MDT state transition: ${cur.state} → ${input.state}`,
      "ILLEGAL_TRANSITION",
    );
  }

  let updated: MdtConsultationTicket;
  if (input.state === "in_progress") {
    updated = { ...cur, state: "in_progress", held_at: input.held_at, updated_at: now };
  } else if (input.state === "concluded") {
    updated = {
      ...cur,
      state: "concluded",
      conclusion: input.conclusion,
      conclusion_note: input.conclusion_note,
      updated_at: now,
      concluded_at: now,
    };
  } else {
    // cancelled
    updated = { ...cur, state: "cancelled", updated_at: now };
  }

  await mdtStore.save(updated);

  if (auditStore) {
    auditStore.appendRectification(updated.pkg_id, {
      ticket_id: updated.parent_ticket_id,
      event_type: "escalated",
      actor,
      ts: now,
      hospital_id: updated.hospital_id,
      responsible_dept: updated.mdt_team,
      payload: {
        consultation_id: updated.consultation_id,
        mdt_state: updated.state,
        conclusion: updated.conclusion,
        conclusion_note: updated.conclusion_note,
      },
    });
  }

  return updated;
}

// ---------------------------------------------------------------------------
// 状态分布统计
// ---------------------------------------------------------------------------

/** 状态分布统计 */
export interface StateDistribution {
  by_state: Record<TicketState, number>;
  by_severity: Record<"low" | "med" | "high", number>;
  by_sla: Record<SlaStatus, number>;
  total: number;
}

/** 统计状态分布 */
export async function stateDistribution(
  opts: { store?: RectificationTicketStore; now?: Date } = {},
): Promise<StateDistribution> {
  const store = opts.store ?? getDefaultTicketStore();
  const now = opts.now ?? new Date();
  const tickets = await store.list();
  const dist: StateDistribution = {
    by_state: {
      open: 0,
      assigned: 0,
      in_progress: 0,
      resolved: 0,
      appealed: 0,
      closed: 0,
      reopened: 0,
    },
    by_severity: { low: 0, med: 0, high: 0 },
    by_sla: { within: 0, warning: 0, breached: 0 },
    total: tickets.length,
  };
  for (const t of tickets) {
    dist.by_state[t.state]++;
    dist.by_severity[t.severity]++;
    const sla = computeSla(t, now);
    dist.by_sla[sla.overall]++;
  }
  return dist;
}
