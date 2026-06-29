/**
 * M7 · 整改工单 dashboard（Task #39 · 完善版）
 *
 * 视图：
 *  - 顶部 KPI：总工单 / 待处理 / 闭环 / 申诉中
 *  - 状态分布饼图（按 state）+ 院区分布柱图
 *  - SLA 状态分布饼图（按 within / warning / breached）
 *  - 筛选器：状态 + SLA + 责任科室 + 院区 + 排序（SLA 优先 / 创建时间）
 *  - 工单列表（TicketRow 行级 + SLA 色条）
 *  - 操作按钮：解决 / 申诉 / 重新分配 / 重开
 *  - 联动：点击工单行 → RectificationChainDetail 弹层（含 SM3 整改链）
 *  - 占位 PLACEHOLDER_DATA：API 失败时降级
 *
 * 数据来源：fetch /api/v1/tickets 与 /api/v1/tickets/distribution
 */

import React, { useEffect, useMemo, useState } from "react";
import ReactECharts from "echarts-for-react";
import { TicketRow, type TicketAction } from "../components/TicketRow.js";
import { RectificationChainDetail } from "../components/RectificationChainDetail.js";

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export type TicketState =
  | "open"
  | "assigned"
  | "in_progress"
  | "resolved"
  | "appealed"
  | "closed"
  | "reopened";

export type SlaStatus = "within" | "warning" | "breached";

export interface SlaReport {
  hours_elapsed: number;
  hours_to_submit: number;
  hours_to_close: number;
  submit_sla: SlaStatus;
  close_sla: SlaStatus;
  overall: SlaStatus;
  closed: boolean;
}

export interface RectificationTicket {
  ticket_id: string;
  pkg_id: string;
  hospital_id: string;
  responsible_dept: string;
  order_pseudo_id: string;
  decision: "block" | "escalate";
  severity: "low" | "med" | "high";
  rule_id: string | null;
  reason: string;
  state: TicketState;
  assignee: string | null;
  resolution_note: string | null;
  appeal: {
    appellant: string;
    reason: string;
    evidence: string;
    appealed_at: string;
  } | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  sla?: SlaReport;
}

export interface StateDistribution {
  by_state: Record<TicketState, number>;
  by_severity: Record<"low" | "med" | "high", number>;
  by_sla: Record<SlaStatus, number>;
  total: number;
}

type SortKey = "created_desc" | "created_asc" | "sla_breach" | "severity";

// ---------------------------------------------------------------------------
// 占位数据
// ---------------------------------------------------------------------------

export const PLACEHOLDER_HOSPITALS: string[] = [
  "<EXAMPLE_MEMBER_HOSPITAL_001>",
  "<EXAMPLE_MEMBER_HOSPITAL_002>",
  "<EXAMPLE_MEMBER_HOSPITAL_003>",
  "<EXAMPLE_MEMBER_HOSPITAL_004>",
  "<EXAMPLE_MEMBER_HOSPITAL_005>",
  "<EXAMPLE_MEMBER_HOSPITAL_006>"
];

export const PLACEHOLDER_DEPTS: string[] = [
  "药剂科",
  "药剂科 + 医务科",
  "感染科 MDT 室",
  "呼吸科",
  "重症医学科",
  "信息科"
];

export const PLACEHOLDER_TICKETS: RectificationTicket[] = [
  {
    ticket_id: "<PSEUDO_TICKET_001>",
    pkg_id: "<EXAMPLE_PKG_v2026.27>",
    hospital_id: "<EXAMPLE_HOSPITAL_001>",
    responsible_dept: "药剂科 + 医务科",
    order_pseudo_id: "<PSEUDO_ORDER_001>",
    decision: "block",
    severity: "high",
    rule_id: "R-restricted-attending-required",
    reason: "示例：限制级抗菌药 + 住院医师资格码",
    state: "in_progress",
    assignee: "张三（药剂科主任）",
    resolution_note: null,
    appeal: null,
    created_at: "2026-06-25T08:00:00+08:00",
    updated_at: "2026-06-26T10:30:00+08:00",
    closed_at: null,
    sla: {
      hours_elapsed: 26.5,
      hours_to_submit: 24,
      hours_to_close: 72,
      submit_sla: "breached",
      close_sla: "within",
      overall: "breached",
      closed: false
    }
  },
  {
    ticket_id: "<PSEUDO_TICKET_002>",
    pkg_id: "<EXAMPLE_PKG_v2026.27>",
    hospital_id: "<EXAMPLE_HOSPITAL_002>",
    responsible_dept: "感染科 MDT 室",
    order_pseudo_id: "<PSEUDO_ORDER_002>",
    decision: "escalate",
    severity: "med",
    rule_id: "R-special-needs-mdt",
    reason: "示例：特殊级抗菌药 + 未走会诊",
    state: "appealed",
    assignee: "李四（临床药师）",
    resolution_note: "已补充会诊记录",
    appeal: {
      appellant: "<EXAMPLE_MEMBER_HOSPITAL_002>",
      reason: "会诊已于当日完成，但 HIS 时间戳滞后",
      evidence: "纸版会诊单扫描件见附件",
      appealed_at: "2026-06-27T14:20:00+08:00"
    },
    created_at: "2026-06-26T09:00:00+08:00",
    updated_at: "2026-06-27T14:20:00+08:00",
    closed_at: null,
    sla: {
      hours_elapsed: 30.0,
      hours_to_submit: 24,
      hours_to_close: 72,
      submit_sla: "breached",
      close_sla: "within",
      overall: "breached",
      closed: false
    }
  },
  {
    ticket_id: "<PSEUDO_TICKET_003>",
    pkg_id: "<EXAMPLE_PKG_v2026.27>",
    hospital_id: "<EXAMPLE_HOSPITAL_003>",
    responsible_dept: "药剂科",
    order_pseudo_id: "<PSEUDO_ORDER_003>",
    decision: "block",
    severity: "med",
    rule_id: "R-qual-not-allowed",
    reason: "示例：资格码不在允许范围内",
    state: "closed",
    assignee: "王五（药剂科质控员）",
    resolution_note: "已通报临床科室，处方医师已补充培训记录",
    appeal: null,
    created_at: "2026-06-20T08:00:00+08:00",
    updated_at: "2026-06-22T16:00:00+08:00",
    closed_at: "2026-06-22T16:00:00+08:00",
    sla: {
      hours_elapsed: 56,
      hours_to_submit: 24,
      hours_to_close: 72,
      submit_sla: "breached",
      close_sla: "within",
      overall: "breached",
      closed: true
    }
  },
  {
    ticket_id: "<PSEUDO_TICKET_004>",
    pkg_id: "<EXAMPLE_PKG_v2026.27>",
    hospital_id: "<EXAMPLE_HOSPITAL_004>",
    responsible_dept: "呼吸科",
    order_pseudo_id: "<PSEUDO_ORDER_004>",
    decision: "block",
    severity: "low",
    rule_id: "R-tier-mismatch",
    reason: "示例：非限制级处方，处方医师资格码合法但目录级别不匹配",
    state: "open",
    assignee: null,
    resolution_note: null,
    appeal: null,
    created_at: "2026-06-28T11:00:00+08:00",
    updated_at: "2026-06-28T11:00:00+08:00",
    closed_at: null,
    sla: {
      hours_elapsed: 2.0,
      hours_to_submit: 24,
      hours_to_close: 72,
      submit_sla: "within",
      close_sla: "within",
      overall: "within",
      closed: false
    }
  }
];

const PLACEHOLDER_DISTRIBUTION: StateDistribution = {
  by_state: {
    open: 3,
    assigned: 5,
    in_progress: 4,
    resolved: 2,
    appealed: 1,
    closed: 12,
    reopened: 1
  },
  by_severity: { low: 6, med: 14, high: 8 },
  by_sla: { within: 18, warning: 6, breached: 4 },
  total: 28
};

// ---------------------------------------------------------------------------
// 颜色 / 标签
// ---------------------------------------------------------------------------

const SLA_COLOR: Record<SlaStatus, string> = {
  within: "#389e0d", // 绿
  warning: "#d48806", // 黄
  breached: "#cf1322" // 红
};

const SLA_LABEL: Record<SlaStatus, string> = {
  within: "正常",
  warning: "临期",
  breached: "超时"
};

const STATE_LABEL: Record<TicketState, string> = {
  open: "已创建",
  assigned: "已分派",
  in_progress: "处理中",
  resolved: "已解决",
  appealed: "申诉中",
  closed: "已闭环",
  reopened: "已重开"
};

const SEVERITY_COLOR: Record<"low" | "med" | "high", string> = {
  low: "#52c41a",
  med: "#faad14",
  high: "#f5222d"
};

const SORT_LABEL: Record<SortKey, string> = {
  created_desc: "创建时间 ↓",
  created_asc: "创建时间 ↑",
  sla_breach: "SLA 超时优先",
  severity: "严重度 ↓"
};

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function RectificationBoard(): JSX.Element {
  const [tickets, setTickets] = useState<RectificationTicket[]>(PLACEHOLDER_TICKETS);
  const [dist, setDist] = useState<StateDistribution>(PLACEHOLDER_DISTRIBUTION);
  const [stateFilter, setStateFilter] = useState<TicketState | "all">("all");
  const [slaFilter, setSlaFilter] = useState<SlaStatus | "all">("all");
  const [deptFilter, setDeptFilter] = useState<string>("all");
  const [hospitalFilter, setHospitalFilter] = useState<string>("all");
  const [sortKey, setSortKey] = useState<SortKey>("sla_breach");
  const [loading, setLoading] = useState(false);
  const [selectedTicket, setSelectedTicket] = useState<RectificationTicket | null>(null);

  const fetchData = async (): Promise<void> => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (stateFilter !== "all") params.set("state", stateFilter);
      if (slaFilter !== "all") params.set("sla", slaFilter);
      if (deptFilter !== "all") params.set("responsible_dept", deptFilter);
      if (hospitalFilter !== "all") params.set("hospital_id", hospitalFilter);
      params.set("limit", "200");
      const [listResp, distResp] = await Promise.all([
        fetch(`/api/v1/tickets?${params.toString()}`),
        fetch("/api/v1/tickets/distribution")
      ]);
      if (listResp.ok) {
        const json = (await listResp.json()) as { items: RectificationTicket[] };
        setTickets(json.items.length > 0 ? json.items : PLACEHOLDER_TICKETS);
      }
      if (distResp.ok) {
        const json = (await distResp.json()) as StateDistribution;
        setDist(json.total > 0 ? json : PLACEHOLDER_DISTRIBUTION);
      }
    } catch {
      setTickets(PLACEHOLDER_TICKETS);
      setDist(PLACEHOLDER_DISTRIBUTION);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 责任科室候选（合并 PLACEHOLDER + 实际数据）
  const deptOptions = useMemo(() => {
    const set = new Set<string>(PLACEHOLDER_DEPTS);
    for (const t of tickets) {
      if (t.responsible_dept) set.add(t.responsible_dept);
    }
    return [...set].sort();
  }, [tickets]);

  // 院区候选
  const hospitalOptions = useMemo(() => {
    const set = new Set<string>(PLACEHOLDER_HOSPITALS);
    for (const t of tickets) {
      if (t.hospital_id) set.add(t.hospital_id);
    }
    return [...set].sort();
  }, [tickets]);

  // 筛选 + 排序
  const filtered = useMemo(() => {
    const list = tickets.filter((t) => {
      if (stateFilter !== "all" && t.state !== stateFilter) return false;
      if (slaFilter !== "all" && t.sla?.overall !== slaFilter) return false;
      if (deptFilter !== "all" && t.responsible_dept !== deptFilter) return false;
      if (hospitalFilter !== "all" && t.hospital_id !== hospitalFilter) return false;
      return true;
    });
    const sorted = [...list];
    sorted.sort((a, b) => {
      switch (sortKey) {
        case "created_desc":
          return b.created_at.localeCompare(a.created_at);
        case "created_asc":
          return a.created_at.localeCompare(b.created_at);
        case "sla_breach": {
          // breached → warning → within；同档按 created_at 倒序
          const order: Record<SlaStatus, number> = {
            breached: 0,
            warning: 1,
            within: 2
          };
          const oa = a.sla ? order[a.sla.overall] : 3;
          const ob = b.sla ? order[b.sla.overall] : 3;
          if (oa !== ob) return oa - ob;
          return b.created_at.localeCompare(a.created_at);
        }
        case "severity": {
          const order: Record<"low" | "med" | "high", number> = { high: 0, med: 1, low: 2 };
          const oa = order[a.severity];
          const ob = order[b.severity];
          if (oa !== ob) return oa - ob;
          return b.created_at.localeCompare(a.created_at);
        }
        default:
          return 0;
      }
    });
    return sorted;
  }, [tickets, stateFilter, slaFilter, deptFilter, hospitalFilter, sortKey]);

  // 状态分布饼图
  const statePieOption = useMemo(
    () => ({
      tooltip: { trigger: "item" },
      legend: { bottom: 0 },
      series: [
        {
          name: "工单状态",
          type: "pie",
          radius: ["40%", "70%"],
          data: Object.entries(dist.by_state).map(([k, v]) => ({
            name: STATE_LABEL[k as TicketState] ?? k,
            value: v
          }))
        }
      ]
    }),
    [dist]
  );

  // SLA 状态分布饼图
  const slaPieOption = useMemo(
    () => ({
      tooltip: { trigger: "item" },
      legend: { bottom: 0 },
      series: [
        {
          name: "SLA 状态",
          type: "pie",
          radius: ["40%", "70%"],
          data: Object.entries(dist.by_sla).map(([k, v]) => ({
            name: SLA_LABEL[k as SlaStatus] ?? k,
            value: v,
            itemStyle: { color: SLA_COLOR[k as SlaStatus] }
          }))
        }
      ]
    }),
    [dist]
  );

  // 院区分布柱图（按 hospital_id 聚合当前 filtered）
  const hospitalBarOption = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const t of filtered) {
      counts[t.hospital_id] = (counts[t.hospital_id] ?? 0) + 1;
    }
    const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    return {
      tooltip: { trigger: "axis" },
      grid: { left: 48, right: 24, top: 24, bottom: 48, containLabel: true },
      xAxis: { type: "category", data: entries.map((e) => e[0]) },
      yAxis: { type: "value", name: "工单数" },
      series: [
        {
          name: "工单数",
          type: "bar",
          data: entries.map((e) => e[1]),
          itemStyle: { color: "#1677ff" }
        }
      ]
    };
  }, [filtered]);

  // 严重度分布（按当前筛选）
  const severityCounts = useMemo(() => {
    const c = { low: 0, med: 0, high: 0 };
    for (const t of filtered) c[t.severity] += 1;
    return c;
  }, [filtered]);

  // ---------------------------------------------------------------------------
  // Action handler
  // ---------------------------------------------------------------------------
  const onAction = async (
    ticket: RectificationTicket,
    action: TicketAction
  ): Promise<void> => {
    if (action === "openChain") {
      setSelectedTicket(ticket);
      return;
    }
    if (action === "reassign") {
      // 重新分配：弹窗或 inline 提示由调用方决定；此处走 /assign 接口
      const assignee = window.prompt(
        `为工单 ${ticket.ticket_id} 指定新处理人`,
        ticket.assignee ?? ""
      );
      if (!assignee) return;
      try {
        const resp = await fetch(
          `/api/v1/tickets/${encodeURIComponent(ticket.ticket_id)}/assign`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ assignee, note: "dashboard 重新分配" })
          }
        );
        if (resp.ok) {
          await fetchData();
        } else {
          // eslint-disable-next-line no-console
          console.warn(`reassign failed: ${resp.status}`);
        }
      } catch {
        // 占位忽略
      }
      return;
    }
    const body =
      action === "resolve"
        ? { resolution_note: "占位：演示用整改说明" }
        : action === "appeal"
          ? {
              appellant: "<EXAMPLE_MEMBER_HOSPITAL>",
              reason: "占位：演示用申诉理由",
              evidence: "占位：演示用证据"
            }
          : { reason: "占位：演示用重开理由" };
    const url = `/api/v1/tickets/${encodeURIComponent(ticket.ticket_id)}/${action}`;
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      if (resp.ok) {
        await fetchData();
      } else {
        // eslint-disable-next-line no-console
        console.warn(`action ${action} failed: ${resp.status}`);
      }
    } catch {
      // ignore — UI 占位
    }
  };

  const resetFilters = (): void => {
    setStateFilter("all");
    setSlaFilter("all");
    setDeptFilter("all");
    setHospitalFilter("all");
  };

  const totalActiveFilterCount =
    (stateFilter !== "all" ? 1 : 0) +
    (slaFilter !== "all" ? 1 : 0) +
    (deptFilter !== "all" ? 1 : 0) +
    (hospitalFilter !== "all" ? 1 : 0);

  return (
    <div style={{ padding: 24, fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ marginBottom: 8 }}>整改工单 dashboard</h1>
      <div style={{ color: "#666", marginBottom: 16 }}>
        牵头医院药学办 + 医务科视图 · 数据来源 /api/v1/tickets · 工单总数{" "}
        <strong data-testid="total-count">{dist.total}</strong>
      </div>

      {/* KPI 卡片 */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(4, 1fr)",
          gap: 12,
          marginBottom: 24
        }}
      >
        <KpiCard
          label="总工单"
          value={dist.total}
          color="#1677ff"
          testId="kpi-total"
        />
        <KpiCard
          label="待处理 (open + assigned + in_progress)"
          value={dist.by_state.open + dist.by_state.assigned + dist.by_state.in_progress}
          color="#faad14"
          testId="kpi-pending"
        />
        <KpiCard
          label="已闭环"
          value={dist.by_state.closed}
          color="#389e0d"
          testId="kpi-closed"
        />
        <KpiCard
          label="申诉中"
          value={dist.by_state.appealed}
          color="#cf1322"
          testId="kpi-appealed"
        />
      </div>

      {/* 状态分布 + SLA 分布 + 严重度 + 院区 */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr 1fr 1fr",
          gap: 16,
          marginBottom: 24
        }}
      >
        <section style={sectionBox} data-testid="section-state-pie">
          <h2 style={sectionTitle}>工单状态分布</h2>
          <ReactECharts option={statePieOption} style={{ height: 220 }} />
        </section>
        <section style={sectionBox} data-testid="section-sla-pie">
          <h2 style={sectionTitle}>SLA 状态分布</h2>
          <ReactECharts option={slaPieOption} style={{ height: 220 }} />
        </section>
        <section style={sectionBox} data-testid="section-severity">
          <h2 style={sectionTitle}>严重度（当前筛选）</h2>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 12 }}>
            <SeverityBar label="高" count={severityCounts.high} color={SEVERITY_COLOR.high} />
            <SeverityBar label="中" count={severityCounts.med} color={SEVERITY_COLOR.med} />
            <SeverityBar label="低" count={severityCounts.low} color={SEVERITY_COLOR.low} />
          </div>
        </section>
        <section style={sectionBox} data-testid="section-hospital-bar">
          <h2 style={sectionTitle}>院区分布（当前筛选）</h2>
          <ReactECharts option={hospitalBarOption} style={{ height: 220 }} />
        </section>
      </div>

      {/* 筛选器 */}
      <section
        style={{
          ...sectionBox,
          marginBottom: 16,
          display: "flex",
          flexWrap: "wrap",
          gap: 16,
          alignItems: "center"
        }}
        data-testid="filter-bar"
      >
        <label>
          状态：
          <select
            data-testid="filter-state"
            value={stateFilter}
            onChange={(e) => setStateFilter(e.target.value as TicketState | "all")}
            style={{ marginLeft: 8 }}
          >
            <option value="all">全部</option>
            {Object.entries(STATE_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          SLA：
          <select
            data-testid="filter-sla"
            value={slaFilter}
            onChange={(e) => setSlaFilter(e.target.value as SlaStatus | "all")}
            style={{ marginLeft: 8 }}
          >
            <option value="all">全部</option>
            {Object.entries(SLA_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          责任科室：
          <select
            data-testid="filter-dept"
            value={deptFilter}
            onChange={(e) => setDeptFilter(e.target.value)}
            style={{ marginLeft: 8, minWidth: 160 }}
          >
            <option value="all">全部</option>
            {deptOptions.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </label>
        <label>
          院区：
          <select
            data-testid="filter-hospital"
            value={hospitalFilter}
            onChange={(e) => setHospitalFilter(e.target.value)}
            style={{ marginLeft: 8, minWidth: 220 }}
          >
            <option value="all">全部</option>
            {hospitalOptions.map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        </label>
        <label>
          排序：
          <select
            data-testid="filter-sort"
            value={sortKey}
            onChange={(e) => setSortKey(e.target.value as SortKey)}
            style={{ marginLeft: 8 }}
          >
            {Object.entries(SORT_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          data-testid="filter-reset"
          onClick={resetFilters}
          disabled={totalActiveFilterCount === 0}
          style={{ padding: "4px 12px" }}
        >
          重置筛选（{totalActiveFilterCount}）
        </button>
        <button
          type="button"
          data-testid="refresh-btn"
          onClick={() => void fetchData()}
          disabled={loading}
          style={{ padding: "4px 12px" }}
        >
          {loading ? "加载中…" : "刷新"}
        </button>
      </section>

      {/* 工单表格 */}
      <section style={sectionBox} data-testid="ticket-table-section">
        <h2 style={sectionTitle}>
          工单列表（{filtered.length} 条 · 排序：{SORT_LABEL[sortKey]}）
        </h2>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr>
              <th style={{ ...th, width: 4 }} />
              <th style={th}>工单 ID</th>
              <th style={th}>责任科室</th>
              <th style={th}>院区</th>
              <th style={th}>决策</th>
              <th style={th}>严重度</th>
              <th style={th}>状态</th>
              <th style={th}>SLA</th>
              <th style={th}>触发事件</th>
              <th style={th}>创建时间</th>
              <th style={th}>操作</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((t) => (
              <TicketRow
                key={t.ticket_id}
                ticket={t}
                selected={selectedTicket?.ticket_id === t.ticket_id}
                onAction={(tk, act) => void onAction(tk, act)}
              />
            ))}
          </tbody>
        </table>
        {filtered.length === 0 ? (
          <div
            data-testid="empty-hint"
            style={{ padding: 16, color: "#999" }}
          >
            无符合筛选条件的工单
          </div>
        ) : null}
      </section>

      {/* 审计链详情弹层 */}
      <RectificationChainDetail
        ticket={selectedTicket}
        onClose={() => setSelectedTicket(null)}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 组件小件
// ---------------------------------------------------------------------------

function KpiCard({
  label,
  value,
  color,
  testId
}: {
  label: string;
  value: number;
  color: string;
  testId?: string;
}): JSX.Element {
  return (
    <div
      data-testid={testId}
      style={{
        padding: "12px 16px",
        border: "1px solid #eee",
        borderLeft: `4px solid ${color}`,
        borderRadius: 4,
        background: "#fafafa"
      }}
    >
      <div style={{ color: "#666", fontSize: 12, marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 24, fontWeight: 700, color }}>{value}</div>
    </div>
  );
}

function SeverityBar({
  label,
  count,
  color
}: {
  label: string;
  count: number;
  color: string;
}): JSX.Element {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <span style={{ width: 30, color, fontWeight: 600 }}>{label}</span>
      <div
        style={{
          flex: 1,
          height: 14,
          background: "#f0f0f0",
          borderRadius: 7,
          overflow: "hidden"
        }}
      >
        <div
          style={{
            width: `${Math.min(100, count * 12)}%`,
            height: "100%",
            background: color,
            transition: "width 0.2s"
          }}
        />
      </div>
      <span style={{ width: 24, textAlign: "right" }}>{count}</span>
    </div>
  );
}

const sectionBox: React.CSSProperties = {
  padding: 16,
  border: "1px solid #eee",
  borderRadius: 4,
  background: "#fff"
};

const sectionTitle: React.CSSProperties = {
  marginTop: 0,
  marginBottom: 12,
  fontSize: 16,
  color: "#333"
};

const th: React.CSSProperties = {
  textAlign: "left",
  borderBottom: "1px solid #ddd",
  padding: "6px 8px",
  background: "#f5f5f5",
  fontSize: 12
};

export default RectificationBoard;
