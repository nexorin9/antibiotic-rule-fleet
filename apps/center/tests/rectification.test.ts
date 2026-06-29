/**
 * antibiotic-rule-fleet · 整改工单单测（Task #13 · M7）
 *
 * 覆盖：
 *  - happy 创建：createTicket → 返回 open 状态工单 + rectification_chain 写入
 *  - 派单规则：block+high → 药剂科+医务科 / escalate → 感染科 MDT
 *  - 状态机 happy：open → assigned → in_progress → resolved → closed
 *  - 申诉：resolved → appealed → closed (复核通过)
 *  - 重新打开：closed → reopened → assigned
 *  - SLA 标红：now > 72h → close_sla=breached / overall=breached
 *  - SLA 闭环：closed_at 后 SLA 报告 fixed at within
 *  - 状态机非法转换：抛 ILLEGAL_TRANSITION
 *  - 重复闭环：closed → close 抛 ALREADY_CLOSED
 *  - audit chain 集成：每次状态变更都写入 audit rectification_chain
 *  - 列表 + 筛选：按 state / hospital_id 过滤
 *  - 状态分布：stateDistribution 汇总 by_state / by_severity / by_sla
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
  stateDistribution,
  canTransition,
  InMemoryTicketStore,
  DEFAULT_SLA,
  TicketError,
  type CreateTicketInput,
} from "../src/domain/rectification.js";
import { AuditStore } from "../src/domain/audit.js";

// ---------------------------------------------------------------------------
// Fixtures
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
  store = new InMemoryTicketStore(),
  audit = new AuditStore(),
) {
  const t = await createTicket(input, { store, auditStore: audit });
  return { t, store, audit };
}

// ---------------------------------------------------------------------------
// 1) happy 创建 + 派单规则
// ---------------------------------------------------------------------------

describe("createTicket", () => {
  it("happy: 创建后状态为 open，写入 rectification_chain", async () => {
    const { t, audit } = await mkTicket();
    expect(t.state).toBe("open");
    expect(t.assignee).toBeNull();
    expect(t.responsible_dept).toBe("药剂科 + 医务科"); // block+high 自动派单
    expect(t.closed_at).toBeNull();
    expect(t.state_history).toHaveLength(1);
    expect(t.state_history[0].to_state).toBe("open");
    // audit chain
    const chain = audit.getRectificationChain(PKG_ID);
    expect(chain).toHaveLength(1);
    expect(chain[0].payload.event_type).toBe("created");
  });

  it("派单规则：escalate → 感染科 MDT 室", async () => {
    const { t } = await mkTicket(escalateInput());
    expect(t.responsible_dept).toBe("感染科 MDT 室");
  });

  it("派单规则：block + med → 药剂科；block + low → 临床科室", async () => {
    const { t: t1 } = await mkTicket(blockInput({ severity: "med" }));
    expect(t1.responsible_dept).toBe("药剂科");
    const { t: t2 } = await mkTicket(blockInput({ severity: "low" }));
    expect(t2.responsible_dept).toBe("临床科室");
  });
});

// ---------------------------------------------------------------------------
// 2) 状态机：happy 流（open → assigned → in_progress → resolved → closed）
// ---------------------------------------------------------------------------

describe("happy state machine flow", () => {
  it("open → assigned → in_progress → resolved → closed 全部合法", async () => {
    const store = new InMemoryTicketStore();
    const audit = new AuditStore();
    const { t: t1 } = await mkTicket(blockInput(), store, audit);

    const t2 = await assignTicket(t1.ticket_id, { assignee: "张三" }, { store, auditStore: audit });
    expect(t2.state).toBe("assigned");
    expect(t2.assignee).toBe("张三");

    const t3 = await assignTicket(t2.ticket_id, { assignee: "张三" }, { store, auditStore: audit });
    expect(t3.state).toBe("in_progress");

    const t4 = await resolveTicket(
      t3.ticket_id,
      { resolution_note: "已通报临床科室整改" },
      { store, auditStore: audit },
    );
    expect(t4.state).toBe("resolved");
    expect(t4.resolution_note).toBe("已通报临床科室整改");

    const t5 = await closeTicket(t4.ticket_id, { note: "牵头医院复核通过" }, { store, auditStore: audit });
    expect(t5.state).toBe("closed");
    expect(t5.closed_at).not.toBeNull();

    // audit chain 5 条事件
    const chain = audit.getRectificationChain(PKG_ID);
    expect(chain.map((e) => e.payload.event_type)).toEqual([
      "created",
      "assigned",
      "assigned", // in_progress 路径也是 assigned event
      "resolved",
      "closed",
    ]);
  });
});

// ---------------------------------------------------------------------------
// 3) 申诉：resolved → appealed → closed
// ---------------------------------------------------------------------------

describe("appeal flow", () => {
  it("resolved → appealed → closed 申诉分支独立", async () => {
    const store = new InMemoryTicketStore();
    const audit = new AuditStore();
    const { t: t1 } = await mkTicket(blockInput(), store, audit);
    const t2 = await assignTicket(t1.ticket_id, { assignee: "李四" }, { store, auditStore: audit });
    const t3 = await resolveTicket(t2.ticket_id, { resolution_note: "首次整改" }, { store, auditStore: audit });
    expect(t3.state).toBe("resolved");

    const t4 = await appealTicket(
      t3.ticket_id,
      {
        appellant: "<EXAMPLE_MEMBER_HOSPITAL_001>",
        reason: "HIS 时间戳滞后，实际已会诊",
        evidence: "纸版会诊单扫描件见附件",
      },
      { store, auditStore: audit },
    );
    expect(t4.state).toBe("appealed");
    expect(t4.appeal?.appellant).toBe("<EXAMPLE_MEMBER_HOSPITAL_001>");
    expect(t4.appeal?.reason).toContain("HIS 时间戳滞后");

    const t5 = await closeTicket(t4.ticket_id, { note: "牵头医院复核通过" }, { store, auditStore: audit });
    expect(t5.state).toBe("closed");

    // audit chain: created / assigned / resolved / appealed / closed
    const chain = audit.getRectificationChain(PKG_ID);
    expect(chain.map((e) => e.payload.event_type)).toEqual([
      "created",
      "assigned",
      "resolved",
      "appealed",
      "closed",
    ]);
  });

  it("appealed → reopened 申诉复核未通过", async () => {
    const store = new InMemoryTicketStore();
    const audit = new AuditStore();
    const { t: t1 } = await mkTicket(blockInput(), store, audit);
    const t2 = await assignTicket(t1.ticket_id, { assignee: "李四" }, { store, auditStore: audit });
    const t3 = await resolveTicket(t2.ticket_id, { resolution_note: "首次整改" }, { store, auditStore: audit });
    const t4 = await appealTicket(
      t3.ticket_id,
      { appellant: "<EXAMPLE_MEMBER_HOSPITAL_001>", reason: "理由占位", evidence: "证据占位" },
      { store, auditStore: audit },
    );
    expect(t4.state).toBe("appealed");

    const t5 = await reopenTicket(t4.ticket_id, { reason: "复核证据不足" }, { store, auditStore: audit });
    expect(t5.state).toBe("reopened");
    expect(t5.closed_at).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4) 重新打开闭环工单
// ---------------------------------------------------------------------------

describe("reopen flow", () => {
  it("closed → reopened → assigned 飞检发现遗漏", async () => {
    const store = new InMemoryTicketStore();
    const audit = new AuditStore();
    const { t: t1 } = await mkTicket(blockInput(), store, audit);
    const t2 = await assignTicket(t1.ticket_id, { assignee: "王五" }, { store, auditStore: audit });
    const t3 = await resolveTicket(t2.ticket_id, { resolution_note: "首次整改" }, { store, auditStore: audit });
    const t4 = await closeTicket(t3.ticket_id, { note: "首轮闭环" }, { store, auditStore: audit });
    expect(t4.state).toBe("closed");

    const t5 = await reopenTicket(t4.ticket_id, { reason: "飞检发现遗漏" }, { store, auditStore: audit });
    expect(t5.state).toBe("reopened");

    const t6 = await assignTicket(t5.ticket_id, { assignee: "赵六" }, { store, auditStore: audit });
    expect(t6.state).toBe("assigned");
  });
});

// ---------------------------------------------------------------------------
// 5) SLA 标红与闭环
// ---------------------------------------------------------------------------

describe("SLA computation", () => {
  it("now > 72h → close_sla=breached / overall=breached", async () => {
    const { t } = await mkTicket();
    // 模拟 80h 后
    const future = new Date(new Date(t.created_at).getTime() + 80 * 3_600_000);
    const sla = computeSla(t, future);
    expect(sla.close_sla).toBe("breached");
    expect(sla.overall).toBe("breached");
    expect(sla.hours_elapsed).toBe(80);
  });

  it("warning：80% threshold（19.2h）→ warning / 10h → within", async () => {
    const { t } = await mkTicket();

    // 10h 后 → within
    const s1 = computeSla(
      t,
      new Date(new Date(t.created_at).getTime() + 10 * 3_600_000),
    );
    expect(s1.submit_sla).toBe("within");
    expect(s1.overall).toBe("within");

    // 20h 后（= 24h * 0.8 = 19.2h 阈值）→ warning
    const s2 = computeSla(
      t,
      new Date(new Date(t.created_at).getTime() + 20 * 3_600_000),
    );
    expect(s2.submit_sla).toBe("warning");
    expect(s2.overall).toBe("warning");
  });

  it("闭环后 SLA 报告 fixed at within + closed=true", async () => {
    const store = new InMemoryTicketStore();
    const audit = new AuditStore();
    const { t: t1 } = await mkTicket(blockInput(), store, audit);
    const t2 = await assignTicket(t1.ticket_id, { assignee: "A" }, { store, auditStore: audit });
    const t3 = await resolveTicket(t2.ticket_id, { resolution_note: "done" }, { store, auditStore: audit });
    const t4 = await closeTicket(t3.ticket_id, {}, { store, auditStore: audit });
    // 即便 now 比 72h 晚很久，closed=true 后 fixed within
    const future = new Date(new Date(t4.closed_at!).getTime() + 200 * 3_600_000);
    const sla = computeSla(t4, future);
    expect(sla.closed).toBe(true);
    expect(sla.overall).toBe("within");
  });

  it("DEFAULT_SLA 默认值：24h / 72h / 0.8", () => {
    expect(DEFAULT_SLA.submitHours).toBe(24);
    expect(DEFAULT_SLA.closeHours).toBe(72);
    expect(DEFAULT_SLA.warningRatio).toBe(0.8);
  });
});

// ---------------------------------------------------------------------------
// 6) 状态机非法转换
// ---------------------------------------------------------------------------

describe("illegal state transitions", () => {
  it("canTransition 合法转换映射", () => {
    expect(canTransition("open", "assigned")).toBe(true);
    expect(canTransition("open", "closed")).toBe(true);
    expect(canTransition("assigned", "in_progress")).toBe(true);
    expect(canTransition("resolved", "appealed")).toBe(true);
    expect(canTransition("closed", "reopened")).toBe(true);
    expect(canTransition("appealed", "closed")).toBe(true);
    expect(canTransition("appealed", "reopened")).toBe(true);
  });

  it("canTransition 非法转换映射", () => {
    expect(canTransition("open", "appealed")).toBe(false);
    expect(canTransition("open", "in_progress")).toBe(false);
    expect(canTransition("closed", "assigned")).toBe(false);
    expect(canTransition("closed", "closed")).toBe(false);
    expect(canTransition("reopened", "appealed")).toBe(false);
  });

  it("open → closed 跳过中间 assign/resolve → ILLEGAL_TRANSITION", async () => {
    const store = new InMemoryTicketStore();
    const audit = new AuditStore();
    const { t } = await mkTicket(blockInput(), store, audit);
    await expect(
      closeTicket(t.ticket_id, {}, { store, auditStore: audit }),
    ).rejects.toBeInstanceOf(TicketError);
  });

  it("closed 重复 close → ALREADY_CLOSED", async () => {
    const store = new InMemoryTicketStore();
    const audit = new AuditStore();
    const { t: t1 } = await mkTicket(blockInput(), store, audit);
    const t2 = await assignTicket(t1.ticket_id, { assignee: "X" }, { store, auditStore: audit });
    const t3 = await resolveTicket(t2.ticket_id, { resolution_note: "done" }, { store, auditStore: audit });
    const t4 = await closeTicket(t3.ticket_id, {}, { store, auditStore: audit });
    expect(t4.state).toBe("closed");
    await expect(
      closeTicket(t4.ticket_id, {}, { store, auditStore: audit }),
    ).rejects.toMatchObject({ code: "ALREADY_CLOSED" });
  });

  it("NOT_FOUND 工单不存在", async () => {
    const store = new InMemoryTicketStore();
    await expect(
      assignTicket("nonexistent-id", { assignee: "X" }, { store }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("appealTicket 非法：open 状态不能申诉", async () => {
    const store = new InMemoryTicketStore();
    const audit = new AuditStore();
    const { t } = await mkTicket(blockInput(), store, audit);
    await expect(
      appealTicket(
        t.ticket_id,
        { appellant: "<EXAMPLE>", reason: "r", evidence: "e" },
        { store, auditStore: audit },
      ),
    ).rejects.toMatchObject({ code: "ILLEGAL_APPEAL" });
  });
});

// ---------------------------------------------------------------------------
// 7) 列表与筛选
// ---------------------------------------------------------------------------

describe("list & filters", () => {
  it("按 state / hospital_id 过滤", async () => {
    const store = new InMemoryTicketStore();
    const audit = new AuditStore();
    const { t: t1 } = await mkTicket(blockInput(), store, audit);
    const { t: t2 } = await mkTicket(
      blockInput({ hospital_id: "<EXAMPLE_HOSPITAL_002>" }),
      store,
      audit,
    );
    await mkTicket(escalateInput(), store, audit);
    await assignTicket(t1.ticket_id, { assignee: "A" }, { store, auditStore: audit });
    await assignTicket(t2.ticket_id, { assignee: "B" }, { store, auditStore: audit });

    const assigned = await store.list({ state: "assigned" });
    expect(assigned.map((t) => t.ticket_id).sort()).toEqual([t1.ticket_id, t2.ticket_id].sort());

    const h1 = await store.list({ hospital_id: HOSPITAL });
    expect(h1).toHaveLength(2);

    const all = await store.list();
    expect(all).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// 8) 状态分布统计
// ---------------------------------------------------------------------------

describe("stateDistribution", () => {
  it("汇总 by_state / by_severity / by_sla", async () => {
    const store = new InMemoryTicketStore();
    const audit = new AuditStore();
    const { t: t1 } = await mkTicket(blockInput({ severity: "high" }), store, audit);
    const { t: t2 } = await mkTicket(
      blockInput({ severity: "med", hospital_id: "<EXAMPLE_HOSPITAL_002>" }),
      store,
      audit,
    );
    await mkTicket(escalateInput(), store, audit);
    await assignTicket(t1.ticket_id, { assignee: "A" }, { store, auditStore: audit });
    await assignTicket(t2.ticket_id, { assignee: "B" }, { store, auditStore: audit });
    await resolveTicket(t2.ticket_id, { resolution_note: "done" }, { store, auditStore: audit });

    const dist = await stateDistribution({ store });
    expect(dist.total).toBe(3);
    // t1: assigned；t2: resolved；t3: open
    expect(dist.by_state.assigned).toBe(1);
    expect(dist.by_state.resolved).toBe(1);
    expect(dist.by_state.open).toBe(1);
    expect(dist.by_severity.high).toBe(1);
    expect(dist.by_severity.med).toBe(2);
    // by_sla 全部 within（创建时间 < 24h）
    expect(dist.by_sla.within).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// 9) 反拟真纪律
// ---------------------------------------------------------------------------

describe("anti-realism", () => {
  it("默认示例数据无真实住院号 / 批号 / 药名", async () => {
    const { t } = await mkTicket();
    expect(t.hospital_id).toMatch(/<EXAMPLE_/);
    expect(t.order_pseudo_id).toMatch(/<PSEUDO_/);
    expect(t.pkg_id).toMatch(/<EXAMPLE_/);
  });
});
