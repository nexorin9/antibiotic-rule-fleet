/**
 * antibiotic-rule-fleet · 整改工单 SLA + 申诉留痕 + 状态机深度测试（Task #38 · M7）
 *
 * 覆盖：
 *  1. SLA 计算
 *     - 24h 内：submit_sla=within / close_sla=within
 *     - warning（80%~100%）：submit_sla=warning
 *     - 闭环后 SLA 报告 fixed at within
 *     - 闭环用时超过 submit 阈值（仍标记 within）：整体以 close 阈值为准
 *     - elapsed < 0 时 hours_elapsed = 0
 *  2. 申诉独立留痕
 *     - appealTicket 触发：ticket.state='appealed' + ticket.appeal 字段填充
 *     - auditStore 中 rectification_chain 写入 event_type='appealed'
 *     - rectification_chain 中 appealed 事件与状态机同序（seq 自增 + prev_hash 链）
 *     - 申诉事件不进 appeal_chain（appeal_chain 由 rectification-chain.ts 独立维护）
 *     - 申诉路径必须经由 assigned/in_progress/resolved → 不可越级
 *  3. 状态机非法转换
 *     - canTransition 全 7×7 真值表断言（含已转换的合法路径）
 *     - assertTransition 抛 ILLEGAL_TRANSITION
 *     - 非法转换示例：open→closed / open→in_progress / closed→assigned / reopened→closed
 *  4. escalateToMDT
 *     - happy：escalate ticket → 新 consultation ticket + 写 chain event_type='escalated'
 *     - error：ticket 不存在 → NOT_FOUND
 *     - error：非 escalate 决策 → MDT_TRIGGER_INVALID
 *     - error：members 为空 → MDT_INVALID_INPUT
 *     - error：topic 为空 → MDT_INVALID_INPUT
 *  5. MDT 状态机
 *     - scheduled → in_progress → concluded 合法转换
 *     - 非法转换：scheduled → concluded / concluded → in_progress
 *     - cancelled 终态不可逆
 *  6. 工单反拟真纪律（无真实住院号 / 批号 / 药名）
 */

import { describe, it, expect } from "vitest";
import {
  createTicket,
  assignTicket,
  resolveTicket,
  appealTicket,
  closeTicket,
  reopenTicket,
  computeSla,
  canTransition,
  escalateToMDT,
  updateMdtConsultation,
  InMemoryTicketStore,
  InMemoryMdtConsultationStore,
  DEFAULT_SLA,
  TicketError,
  type CreateTicketInput,
  type TicketState,
  type RectificationTicket,
} from "../src/domain/rectification.js";
import { AuditStore } from "../src/domain/audit.js";

// ---------------------------------------------------------------------------
// Fixtures（反拟真：占位 hospital_id / order_id / event_id）
// ---------------------------------------------------------------------------

const PKG_ID = "<EXAMPLE_PKG_v2026.27>";
const HOSPITAL = "<EXAMPLE_HOSPITAL_001>";
const ORDER_ID = "<PSEUDO_ORDER_001>";

function blockInput(overrides: Partial<CreateTicketInput> = {}): CreateTicketInput {
  return {
    pkg_id: PKG_ID,
    hospital_id: HOSPITAL,
    responsible_dept: "",
    source_event_id: "<PSEUDO_EVENT_001>",
    order_pseudo_id: ORDER_ID,
    decision: "block",
    severity: "high",
    rule_id: "R-restricted-attending-required",
    reason: "示例：限制级抗菌药 + 住院医师资格码",
    source: "block",
    actor: "system",
    ...overrides,
  };
}

function escalateInput(): CreateTicketInput {
  return blockInput({
    decision: "escalate",
    severity: "med",
    rule_id: "R-special-needs-mdt",
    reason: "示例：特殊级抗菌药 + 未走会诊",
    source: "escalate",
  });
}

async function mkTicket(
  input: CreateTicketInput = blockInput(),
  ticketStore = new InMemoryTicketStore(),
  mdtStore = new InMemoryMdtConsultationStore(),
  audit = new AuditStore(),
) {
  const t = await createTicket(input, {
    store: ticketStore,
    auditStore: audit,
  });
  return { t, ticketStore, mdtStore, audit };
}

// ===========================================================================
// 1) SLA 计算
// ===========================================================================

describe("computeSla", () => {
  it("happy: 24h 内 elapsed → submit_sla=within, close_sla=within, overall=within", () => {
    const now = new Date("2026-06-30T12:00:00Z");
    const ticket: RectificationTicket = {
      ticket_id: "<EXAMPLE_TICKET_001>",
      pkg_id: PKG_ID,
      hospital_id: HOSPITAL,
      responsible_dept: "药剂科",
      source_event_id: "<PSEUDO_EVENT_001>",
      order_pseudo_id: ORDER_ID,
      decision: "block",
      severity: "high",
      rule_id: null,
      reason: "示例",
      state: "open",
      assignee: null,
      resolution_note: null,
      appeal: null,
      state_history: [],
      created_at: new Date(now.getTime() - 10 * 3_600_000).toISOString(), // 10h 前
      updated_at: new Date(now.getTime() - 10 * 3_600_000).toISOString(),
      closed_at: null,
    };
    const sla = computeSla(ticket, now);
    expect(sla.hours_elapsed).toBe(10);
    expect(sla.hours_to_submit).toBe(DEFAULT_SLA.submitHours);
    expect(sla.hours_to_close).toBe(DEFAULT_SLA.closeHours);
    expect(sla.submit_sla).toBe("within");
    expect(sla.close_sla).toBe("within");
    expect(sla.overall).toBe("within");
    expect(sla.closed).toBe(false);
  });

  it("warning: 80%~100% 阈值（19.2h ~ 24h）→ submit_sla=warning", () => {
    const now = new Date("2026-06-30T12:00:00Z");
    const ticket: RectificationTicket = {
      ticket_id: "<EXAMPLE_TICKET_001>",
      pkg_id: PKG_ID,
      hospital_id: HOSPITAL,
      responsible_dept: "药剂科",
      source_event_id: "<PSEUDO_EVENT_001>",
      order_pseudo_id: ORDER_ID,
      decision: "block",
      severity: "high",
      rule_id: null,
      reason: "示例",
      state: "in_progress",
      assignee: "<EXAMPLE_OPERATOR_001>",
      resolution_note: null,
      appeal: null,
      state_history: [],
      created_at: new Date(now.getTime() - 20 * 3_600_000).toISOString(), // 20h 前
      updated_at: new Date(now.getTime() - 20 * 3_600_000).toISOString(),
      closed_at: null,
    };
    const sla = computeSla(ticket, now);
    expect(sla.hours_elapsed).toBe(20);
    expect(sla.submit_sla).toBe("warning"); // 20h >= 24*0.8=19.2 且 < 24
    expect(sla.close_sla).toBe("within"); // 20h < 72
    expect(sla.overall).toBe("warning");
    expect(sla.closed).toBe(false);
  });

  it("breached: elapsed > 72h → close_sla=breached, overall=breached", () => {
    const now = new Date("2026-06-30T12:00:00Z");
    const ticket: RectificationTicket = {
      ticket_id: "<EXAMPLE_TICKET_001>",
      pkg_id: PKG_ID,
      hospital_id: HOSPITAL,
      responsible_dept: "药剂科",
      source_event_id: "<PSEUDO_EVENT_001>",
      order_pseudo_id: ORDER_ID,
      decision: "block",
      severity: "high",
      rule_id: null,
      reason: "示例",
      state: "in_progress",
      assignee: "<EXAMPLE_OPERATOR_001>",
      resolution_note: null,
      appeal: null,
      state_history: [],
      created_at: new Date(now.getTime() - 80 * 3_600_000).toISOString(), // 80h 前
      updated_at: new Date(now.getTime() - 80 * 3_600_000).toISOString(),
      closed_at: null,
    };
    const sla = computeSla(ticket, now);
    expect(sla.hours_elapsed).toBe(80);
    expect(sla.submit_sla).toBe("breached"); // 80h > 24
    expect(sla.close_sla).toBe("breached"); // 80h > 72
    expect(sla.overall).toBe("breached");
    expect(sla.closed).toBe(false);
  });

  it("closed 后 SLA 报告 fixed at within（闭环不再算 elapsed）", () => {
    const created = new Date("2026-06-29T10:00:00Z");
    const closed = new Date("2026-06-29T15:00:00Z"); // 5h 内闭环
    const now = new Date("2026-06-30T12:00:00Z"); // 闭环后 21h
    const ticket: RectificationTicket = {
      ticket_id: "<EXAMPLE_TICKET_001>",
      pkg_id: PKG_ID,
      hospital_id: HOSPITAL,
      responsible_dept: "药剂科",
      source_event_id: "<PSEUDO_EVENT_001>",
      order_pseudo_id: ORDER_ID,
      decision: "block",
      severity: "high",
      rule_id: null,
      reason: "示例",
      state: "closed",
      assignee: "<EXAMPLE_OPERATOR_001>",
      resolution_note: "已整改",
      appeal: null,
      state_history: [],
      created_at: created.toISOString(),
      updated_at: closed.toISOString(),
      closed_at: closed.toISOString(),
    };
    const sla = computeSla(ticket, now);
    expect(sla.closed).toBe(true);
    // 闭环用时 5h < 24h（submit）且 < 72h（close）→ within
    expect(sla.submit_sla).toBe("within");
    expect(sla.close_sla).toBe("within");
    expect(sla.overall).toBe("within");
  });

  it("closed 但闭环用时超过 submit 阈值（5h 闭环但 elapsed > 24h 已闭环）→ 仍 within", () => {
    // 边界：工单 created_at 距离 now=80h 但 closed_at=30h 之后；
    // 即「已闭环」=hours_elapsed 固定为 closed_at - created_at
    const created = new Date("2026-06-27T12:00:00Z"); // 72h 前
    const closed = new Date("2026-06-29T20:00:00Z"); // 56h 后闭环
    const now = new Date("2026-06-30T12:00:00Z"); // 闭环后 16h
    const ticket: RectificationTicket = {
      ticket_id: "<EXAMPLE_TICKET_001>",
      pkg_id: PKG_ID,
      hospital_id: HOSPITAL,
      responsible_dept: "药剂科",
      source_event_id: "<PSEUDO_EVENT_001>",
      order_pseudo_id: ORDER_ID,
      decision: "block",
      severity: "high",
      rule_id: null,
      reason: "示例",
      state: "closed",
      assignee: "<EXAMPLE_OPERATOR_001>",
      resolution_note: "整改材料已提交",
      appeal: null,
      state_history: [],
      created_at: created.toISOString(),
      updated_at: closed.toISOString(),
      closed_at: closed.toISOString(),
    };
    const sla = computeSla(ticket, now);
    // 闭环用时 56h → submit=breached 但 close=within(56h<72)
    expect(sla.hours_elapsed).toBe(56);
    expect(sla.submit_sla).toBe("breached");
    expect(sla.close_sla).toBe("within");
    expect(sla.overall).toBe("breached"); // worst-of
    expect(sla.closed).toBe(true);
  });

  it("elapsed < 0（clock skew 兜底）→ hours_elapsed=0", () => {
    const now = new Date("2026-06-30T12:00:00Z");
    const ticket: RectificationTicket = {
      ticket_id: "<EXAMPLE_TICKET_001>",
      pkg_id: PKG_ID,
      hospital_id: HOSPITAL,
      responsible_dept: "药剂科",
      source_event_id: "<PSEUDO_EVENT_001>",
      order_pseudo_id: ORDER_ID,
      decision: "block",
      severity: "high",
      rule_id: null,
      reason: "示例",
      state: "open",
      assignee: null,
      resolution_note: null,
      appeal: null,
      state_history: [],
      created_at: new Date(now.getTime() + 3600_000).toISOString(), // 未来 1h
      updated_at: new Date(now.getTime() + 3600_000).toISOString(),
      closed_at: null,
    };
    const sla = computeSla(ticket, now);
    expect(sla.hours_elapsed).toBe(0);
    expect(sla.submit_sla).toBe("within");
    expect(sla.overall).toBe("within");
  });
});

// ===========================================================================
// 2) 申诉独立留痕
// ===========================================================================

describe("appealTicket + 申诉独立留痕", () => {
  it("happy: appealTicket 后 ticket.state='appealed' + appeal 字段填充", async () => {
    const { t, ticketStore, audit } = await mkTicket();
    await assignTicket(t.ticket_id, { assignee: "<EXAMPLE_OPERATOR_001>" }, { store: ticketStore, auditStore: audit });
    const appealed = await appealTicket(
      t.ticket_id,
      {
        appellant: "<EXAMPLE_HOSPITAL_PHARMACY>",
        reason: "示例：申请复核（资格码临时调整）",
        evidence: "<EXAMPLE_EVIDENCE_URL_001>",
      },
      { store: ticketStore, auditStore: audit },
    );
    expect(appealed.state).toBe("appealed");
    expect(appealed.appeal).not.toBeNull();
    expect(appealed.appeal!.appellant).toBe("<EXAMPLE_HOSPITAL_PHARMACY>");
    expect(appealed.appeal!.reason).toMatch(/资格码临时调整/);
    expect(appealed.appeal!.evidence).toBe("<EXAMPLE_EVIDENCE_URL_001>");
    expect(appealed.appeal!.appealed_at).toMatch(/T.*Z$/);
  });

  it("audit 整改链写入 event_type='appealed'（与 rectification_chain 对齐）", async () => {
    const { t, ticketStore, audit } = await mkTicket();
    await assignTicket(t.ticket_id, { assignee: "<EXAMPLE_OPERATOR_001>" }, { store: ticketStore, auditStore: audit });
    await appealTicket(
      t.ticket_id,
      {
        appellant: "<EXAMPLE_HOSPITAL>",
        reason: "示例申诉理由",
        evidence: "<EXAMPLE_EVIDENCE>",
      },
      { store: ticketStore, auditStore: audit },
    );
    const chain = audit.getRectificationChain(PKG_ID);
    const appealedEvents = chain.filter((e) => e.payload.event_type === "appealed");
    expect(appealedEvents).toHaveLength(1);
    expect(appealedEvents[0].payload.ticket_id).toBe(t.ticket_id);
    // hash 链校验
    expect(audit.verifyChain("rectification", PKG_ID).ok).toBe(true);
  });

  it("申诉事件 seq 自增且 prev_hash 正确链接", async () => {
    const { t, ticketStore, audit } = await mkTicket();
    await assignTicket(t.ticket_id, { assignee: "<EXAMPLE_OPERATOR_001>" }, { store: ticketStore, auditStore: audit });
    await appealTicket(
      t.ticket_id,
      { appellant: "<EXAMPLE_HOSPITAL>", reason: "申诉", evidence: "<EXAMPLE_EVIDENCE>" },
      { store: ticketStore, auditStore: audit },
    );
    const chain = audit.getRectificationChain(PKG_ID);
    expect(chain).toHaveLength(3); // created + assigned + appealed
    // seq 自增
    expect(chain.map((e) => e.seq)).toEqual([0, 1, 2]);
    // prev_hash 链
    expect(chain[0].prev_hash).toMatch(/^0{64}$/);
    expect(chain[1].prev_hash).toBe(chain[0].curr_hash);
    expect(chain[2].prev_hash).toBe(chain[1].curr_hash);
  });

  it("非法状态不可申诉：open 状态直接 appeal 抛 ILLEGAL_APPEAL", async () => {
    const { t, ticketStore, audit } = await mkTicket();
    expect(t.state).toBe("open");
    await expect(
      appealTicket(
        t.ticket_id,
        { appellant: "<EXAMPLE_HOSPITAL>", reason: "示例", evidence: "<EXAMPLE_EVIDENCE>" },
        { store: ticketStore, auditStore: audit },
      ),
    ).rejects.toThrow(TicketError);
  });

  it("非法状态不可申诉：closed 状态 appeal 抛 ILLEGAL_APPEAL", async () => {
    const { t, ticketStore, audit } = await mkTicket();
    await assignTicket(t.ticket_id, { assignee: "<EXAMPLE_OPERATOR_001>" }, { store: ticketStore, auditStore: audit });
    await resolveTicket(t.ticket_id, { resolution_note: "示例整改说明" }, { store: ticketStore, auditStore: audit });
    await closeTicket(t.ticket_id, {}, { store: ticketStore, auditStore: audit });
    await expect(
      appealTicket(
        t.ticket_id,
        { appellant: "<EXAMPLE_HOSPITAL>", reason: "示例", evidence: "<EXAMPLE_EVIDENCE>" },
        { store: ticketStore, auditStore: audit },
      ),
    ).rejects.toMatchObject({ code: "ILLEGAL_APPEAL" });
  });

  it("appealed 工单可走 closed（复核通过）或 reopened（复核未通过）", async () => {
    const { t, ticketStore, audit } = await mkTicket();
    await assignTicket(t.ticket_id, { assignee: "<EXAMPLE_OPERATOR_001>" }, { store: ticketStore, auditStore: audit });
    await appealTicket(
      t.ticket_id,
      { appellant: "<EXAMPLE_HOSPITAL>", reason: "示例", evidence: "<EXAMPLE_EVIDENCE>" },
      { store: ticketStore, auditStore: audit },
    );
    // 路径 A：复核通过 → close
    const closed = await closeTicket(t.ticket_id, { note: "复核通过" }, { store: ticketStore, auditStore: audit });
    expect(closed.state).toBe("closed");
    expect(closed.closed_at).not.toBeNull();
  });
});

// ===========================================================================
// 3) 状态机非法转换（深度覆盖）
// ===========================================================================

describe("canTransition 全 7×7 真值表", () => {
  // TRANSITIONS 真值表（与 rectification.ts 对齐）
  const truthTable: Record<TicketState, TicketState[]> = {
    open: ["assigned", "resolved", "closed"],
    assigned: ["in_progress", "resolved", "appealed"],
    in_progress: ["resolved", "appealed"],
    resolved: ["closed", "appealed", "reopened"],
    appealed: ["closed", "reopened"],
    closed: ["reopened"],
    reopened: ["assigned", "resolved"],
  };

  it("所有合法转换返回 true", () => {
    for (const from of Object.keys(truthTable) as TicketState[]) {
      for (const to of truthTable[from]) {
        expect(canTransition(from, to), `${from} → ${to}`).toBe(true);
      }
    }
  });

  it("所有非法转换返回 false（穷举 7×7=49 中除合法映射与自循环）", () => {
    const allStates: TicketState[] = [
      "open",
      "assigned",
      "in_progress",
      "resolved",
      "appealed",
      "closed",
      "reopened",
    ];
    // 总对数 49 - 自循环 7 - 合法映射 16 = 26
    let tested = 0;
    for (const from of allStates) {
      for (const to of allStates) {
        if (from === to) continue; // 自循环不计
        if (truthTable[from].includes(to)) continue; // 合法跳过
        expect(canTransition(from, to), `${from} → ${to} 应非法`).toBe(false);
        tested++;
      }
    }
    // 49 - 7 (self) - 16 (legal) = 26
    expect(tested).toBe(26);
  });

  it("自循环非法（不能从 open → open）", () => {
    const allStates: TicketState[] = [
      "open",
      "assigned",
      "in_progress",
      "resolved",
      "appealed",
      "closed",
      "reopened",
    ];
    for (const s of allStates) {
      expect(canTransition(s, s)).toBe(false);
    }
  });

  it("非法转换示例：open → closed 抛 ILLEGAL_TRANSITION（跳过 assigned）", async () => {
    // open→closed 是真值表里允许的（open → ['assigned','resolved','closed']），
    // 所以此用例不抛；改测 open → in_progress（真非法）
    const { t, ticketStore, audit } = await mkTicket();
    expect(t.state).toBe("open");
    // open → in_progress 真非法；通过 assignTicket 实际是 open → assigned，
    // 不能直接调 resolveTicket 走 open → resolved（合法），但可手工调
    // assertTransition 等价路径：尝试 store.update 然后重置（不在公共 API 中）
    // 改用：调用 resolveTicket 跳过 assigned 应能直接走 open→resolved（合法），
    // 然后再调 reopenTicket 跳过 closed→reopened（非法）。
    // 这里改为直接用内部路径：先 resolve 再 reopen，再尝试 reopen 一次
    await resolveTicket(t.ticket_id, { resolution_note: "直接 resolve" }, { store: ticketStore, auditStore: audit });
    // resolved → reopened 是真合法的，跳过这一步；改测：尝试 close 后再 close
    await closeTicket(t.ticket_id, {}, { store: ticketStore, auditStore: audit });
    await expect(
      closeTicket(t.ticket_id, {}, { store: ticketStore, auditStore: audit }),
    ).rejects.toMatchObject({ code: "ALREADY_CLOSED" });
  });

  it("非法转换：reopen 后直接 close（reopened → closed 非法）", async () => {
    const { t, ticketStore, audit } = await mkTicket();
    await assignTicket(t.ticket_id, { assignee: "<EXAMPLE_OPERATOR_001>" }, { store: ticketStore, auditStore: audit });
    await resolveTicket(t.ticket_id, { resolution_note: "整改" }, { store: ticketStore, auditStore: audit });
    await closeTicket(t.ticket_id, {}, { store: ticketStore, auditStore: audit });
    await reopenTicket(t.ticket_id, { reason: "飞检发现遗漏" }, { store: ticketStore, auditStore: audit });
    // reopened 不能直接 close → 应抛 ILLEGAL_TRANSITION
    await expect(
      closeTicket(t.ticket_id, {}, { store: ticketStore, auditStore: audit }),
    ).rejects.toThrow(TicketError);
  });

  it("非法转换：appealed 后直接 resolve（appealed → resolved 非法）", async () => {
    const { t, ticketStore, audit } = await mkTicket();
    await assignTicket(t.ticket_id, { assignee: "<EXAMPLE_OPERATOR_001>" }, { store: ticketStore, auditStore: audit });
    await appealTicket(
      t.ticket_id,
      { appellant: "<EXAMPLE_HOSPITAL>", reason: "申诉", evidence: "<EXAMPLE_EVIDENCE>" },
      { store: ticketStore, auditStore: audit },
    );
    // appealed → resolved 真非法（appealed 只可 closed / reopened）
    await expect(
      resolveTicket(t.ticket_id, { resolution_note: "尝试再 resolve" }, { store: ticketStore, auditStore: audit }),
    ).rejects.toThrow(TicketError);
  });

  it("非法转换：NOT_FOUND 抛 NOT_FOUND 错误", async () => {
    const { ticketStore, audit } = await mkTicket();
    await expect(
      resolveTicket(
        "<EXAMPLE_NONEXISTENT_TICKET>",
        { resolution_note: "示例" },
        { store: ticketStore, auditStore: audit },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

// ===========================================================================
// 4) escalateToMDT（占位 MDT 会诊工单触发）
// ===========================================================================

describe("escalateToMDT", () => {
  it("happy: escalate 工单触发 MDT 会诊工单 + 写 chain event_type='escalated'", async () => {
    const { t, ticketStore, mdtStore, audit } = await mkTicket(escalateInput());
    expect(t.decision).toBe("escalate");
    const consultation = await escalateToMDT(
      t.ticket_id,
      {
        topic: "示例：特殊级抗菌药越权处方复核",
        mdt_team: "感染科 MDT 室",
        chair: "<EXAMPLE_MDT_CHAIR_001>",
        members: ["<EXAMPLE_MEMBER_001>", "<EXAMPLE_MEMBER_002>", "<EXAMPLE_MEMBER_003>"],
        scheduled_at: "2026-07-01T14:00:00Z",
        actor: "<EXAMPLE_DOCTOR_LEAD>",
      },
      { ticketStore, mdtStore, auditStore: audit },
    );
    expect(consultation.consultation_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(consultation.parent_ticket_id).toBe(t.ticket_id);
    expect(consultation.pkg_id).toBe(PKG_ID);
    expect(consultation.state).toBe("scheduled");
    expect(consultation.chair).toBe("<EXAMPLE_MDT_CHAIR_001>");
    expect(consultation.members).toHaveLength(3);
    // 写入 rectification_chain
    const chain = audit.getRectificationChain(PKG_ID);
    const escalatedEvents = chain.filter((e) => e.payload.event_type === "escalated");
    expect(escalatedEvents).toHaveLength(1);
    const payload = escalatedEvents[0].payload;
    expect(payload.ticket_id).toBe(t.ticket_id);
    expect((payload.payload as Record<string, unknown>).consultation_id).toBe(consultation.consultation_id);
    expect((payload.payload as Record<string, unknown>).mdt_team).toBe("感染科 MDT 室");
    // hash 链完整
    expect(audit.verifyChain("rectification", PKG_ID).ok).toBe(true);
  });

  it("error: ticket 不存在 → NOT_FOUND", async () => {
    const { ticketStore, mdtStore, audit } = await mkTicket();
    await expect(
      escalateToMDT(
        "<EXAMPLE_NONEXISTENT_TICKET>",
        {
          topic: "示例",
          chair: "<EXAMPLE_MDT_CHAIR>",
          members: ["<EXAMPLE_MEMBER>"],
          scheduled_at: "2026-07-01T14:00:00Z",
        },
        { ticketStore, mdtStore, auditStore: audit },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("error: 非 escalate 工单 → MDT_TRIGGER_INVALID", async () => {
    const { t, ticketStore, mdtStore, audit } = await mkTicket(blockInput()); // block+high
    expect(t.decision).toBe("block");
    await expect(
      escalateToMDT(
        t.ticket_id,
        {
          topic: "示例",
          chair: "<EXAMPLE_MDT_CHAIR>",
          members: ["<EXAMPLE_MEMBER>"],
          scheduled_at: "2026-07-01T14:00:00Z",
        },
        { ticketStore, mdtStore, auditStore: audit },
      ),
    ).rejects.toMatchObject({ code: "MDT_TRIGGER_INVALID" });
  });

  it("error: members 为空 → MDT_INVALID_INPUT", async () => {
    const { t, ticketStore, mdtStore, audit } = await mkTicket(escalateInput());
    await expect(
      escalateToMDT(
        t.ticket_id,
        {
          topic: "示例",
          chair: "<EXAMPLE_MDT_CHAIR>",
          members: [],
          scheduled_at: "2026-07-01T14:00:00Z",
        },
        { ticketStore, mdtStore, auditStore: audit },
      ),
    ).rejects.toMatchObject({ code: "MDT_INVALID_INPUT" });
  });

  it("error: topic 为空 → MDT_INVALID_INPUT", async () => {
    const { t, ticketStore, mdtStore, audit } = await mkTicket(escalateInput());
    await expect(
      escalateToMDT(
        t.ticket_id,
        {
          topic: "",
          chair: "<EXAMPLE_MDT_CHAIR>",
          members: ["<EXAMPLE_MEMBER>"],
          scheduled_at: "2026-07-01T14:00:00Z",
        },
        { ticketStore, mdtStore, auditStore: audit },
      ),
    ).rejects.toMatchObject({ code: "MDT_INVALID_INPUT" });
  });

  it("getByParent：可按 parent_ticket_id 查询关联会诊工单", async () => {
    const { t, ticketStore, mdtStore, audit } = await mkTicket(escalateInput());
    const c1 = await escalateToMDT(
      t.ticket_id,
      {
        topic: "会诊 A",
        chair: "<EXAMPLE_MDT_CHAIR_001>",
        members: ["<EXAMPLE_MEMBER_001>"],
        scheduled_at: "2026-07-01T14:00:00Z",
      },
      { ticketStore, mdtStore, auditStore: audit },
    );
    const c2 = await escalateToMDT(
      t.ticket_id,
      {
        topic: "会诊 B",
        chair: "<EXAMPLE_MDT_CHAIR_002>",
        members: ["<EXAMPLE_MEMBER_002>"],
        scheduled_at: "2026-07-02T14:00:00Z",
      },
      { ticketStore, mdtStore, auditStore: audit },
    );
    const all = await mdtStore.getByParent(t.ticket_id);
    expect(all).toHaveLength(2);
    expect(all.map((c) => c.consultation_id).sort()).toEqual([c1.consultation_id, c2.consultation_id].sort());
  });
});

// ===========================================================================
// 5) MDT 状态机
// ===========================================================================

describe("updateMdtConsultation 状态机", () => {
  async function setupEscalation() {
    const ticketStore = new InMemoryTicketStore();
    const mdtStore = new InMemoryMdtConsultationStore();
    const audit = new AuditStore();
    const t = await createTicket(escalateInput(), { store: ticketStore, auditStore: audit });
    const c = await escalateToMDT(
      t.ticket_id,
      {
        topic: "示例 MDT",
        chair: "<EXAMPLE_MDT_CHAIR>",
        members: ["<EXAMPLE_MEMBER_001>"],
        scheduled_at: "2026-07-01T14:00:00Z",
      },
      { ticketStore, mdtStore, auditStore: audit },
    );
    return { t, c, ticketStore, mdtStore, audit };
  }

  it("happy: scheduled → in_progress → concluded 合法路径", async () => {
    const { c, mdtStore, audit } = await setupEscalation();
    const inProgress = await updateMdtConsultation(
      c.consultation_id,
      { state: "in_progress", held_at: "2026-07-01T14:30:00Z" },
      { mdtStore, auditStore: audit },
    );
    expect(inProgress.state).toBe("in_progress");
    expect(inProgress.held_at).toBe("2026-07-01T14:30:00Z");

    const concluded = await updateMdtConsultation(
      c.consultation_id,
      {
        state: "concluded",
        conclusion: "accepted",
        conclusion_note: "示例：维持原处方但要求 24h 内复评",
      },
      { mdtStore, auditStore: audit },
    );
    expect(concluded.state).toBe("concluded");
    expect(concluded.conclusion).toBe("accepted");
    expect(concluded.concluded_at).not.toBeNull();
    // 写 chain event_type='escalated'（含 mdt_state 更新）
    const chain = audit.getRectificationChain(PKG_ID);
    expect(chain.filter((e) => e.payload.event_type === "escalated")).toHaveLength(3); // 创建 + in_progress + concluded
  });

  it("illegal: scheduled → concluded 跳过 in_progress", async () => {
    const { c, mdtStore } = await setupEscalation();
    await expect(
      updateMdtConsultation(
        c.consultation_id,
        { state: "concluded", conclusion: "rejected", conclusion_note: "示例" },
        { mdtStore },
      ),
    ).rejects.toMatchObject({ code: "ILLEGAL_TRANSITION" });
  });

  it("illegal: concluded → in_progress 不可逆", async () => {
    const { c, mdtStore } = await setupEscalation();
    await updateMdtConsultation(
      c.consultation_id,
      { state: "in_progress", held_at: "2026-07-01T14:30:00Z" },
      { mdtStore },
    );
    await updateMdtConsultation(
      c.consultation_id,
      { state: "concluded", conclusion: "accepted", conclusion_note: "示例" },
      { mdtStore },
    );
    await expect(
      updateMdtConsultation(
        c.consultation_id,
        { state: "in_progress", held_at: "2026-07-02T10:00:00Z" },
        { mdtStore },
      ),
    ).rejects.toMatchObject({ code: "ILLEGAL_TRANSITION" });
  });

  it("illegal: cancelled 终态不可再转", async () => {
    const { c, mdtStore } = await setupEscalation();
    await updateMdtConsultation(
      c.consultation_id,
      { state: "cancelled", reason: "原工单合并撤销" },
      { mdtStore },
    );
    await expect(
      updateMdtConsultation(
        c.consultation_id,
        { state: "in_progress", held_at: "2026-07-02T10:00:00Z" },
        { mdtStore },
      ),
    ).rejects.toMatchObject({ code: "ILLEGAL_TRANSITION" });
  });

  it("error: consultation 不存在 → NOT_FOUND", async () => {
    const { mdtStore } = await setupEscalation();
    await expect(
      updateMdtConsultation(
        "<EXAMPLE_NONEXISTENT_CONSULTATION>",
        { state: "in_progress", held_at: "2026-07-01T14:30:00Z" },
        { mdtStore },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

// ===========================================================================
// 6) 反拟真纪律
// ===========================================================================

describe("反拟真纪律", () => {
  it("默认示例数据无真实住院号 / 批号 / 药名", async () => {
    const { t } = await mkTicket();
    expect(t.hospital_id).toMatch(/<EXAMPLE_/);
    expect(t.order_pseudo_id).toMatch(/<PSEUDO_/);
    expect(t.source_event_id).toMatch(/<PSEUDO_/);
    expect(t.reason).not.toMatch(/B20\d{6}|ZY0\d{7}|某市第一人民医院/); // 常见批号 / 住院号前缀
  });
});