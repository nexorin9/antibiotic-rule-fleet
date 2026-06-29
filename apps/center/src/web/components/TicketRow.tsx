/**
 * M7 · 工单行组件（Task #39）
 *
 * 用途：RectificationBoard 表格中的单行展示与操作。
 * 设计要点：
 *  - 纯展示 + 受控回调：父组件持有数据，TicketRow 只负责行渲染与动作按钮。
 *  - SLA 标色：行级左条 + SLA 单元文字颜色 + 状态 chip。
 *  - 审计链联动：整行可点击触发 onOpenChain 打开 RectificationChainDetail。
 *  - 操作按钮按 ticket.state 决定显隐：
 *      open/assigned/in_progress/reopened → 解决 / 重新分配
 *      assigned/in_progress/resolved      → 申诉
 *      resolved/appealed                   → 重开
 *  - 反拟真：所有工单 ID / 责任科室 / 院区均以 <EXAMPLE_*> / <PSEUDO_*> 占位，禁止写真实数据。
 */

import React from "react";
import type { RectificationTicket } from "../pages/RectificationBoard.js";

export type TicketAction = "resolve" | "appeal" | "reopen" | "reassign" | "openChain";

export interface TicketRowProps {
  ticket: RectificationTicket;
  /** 选中行：仅高亮用；与 onOpenChain 配合做整行可点 */
  selected?: boolean;
  onAction: (ticket: RectificationTicket, action: TicketAction) => void;
}

// ---------------------------------------------------------------------------
// 颜色 / 标签（与 RectificationBoard 共享的语义常量）
// ---------------------------------------------------------------------------

const SLA_COLOR: Record<string, string> = {
  within: "#389e0d",
  warning: "#d48806",
  breached: "#cf1322"
};

const SLA_LABEL: Record<string, string> = {
  within: "正常",
  warning: "临期",
  breached: "超时"
};

const SEVERITY_COLOR: Record<string, string> = {
  low: "#52c41a",
  med: "#faad14",
  high: "#f5222d"
};

const SEVERITY_LABEL: Record<string, string> = {
  low: "低",
  med: "中",
  high: "高"
};

const STATE_LABEL: Record<string, string> = {
  open: "已创建",
  assigned: "已分派",
  in_progress: "处理中",
  resolved: "已解决",
  appealed: "申诉中",
  closed: "已闭环",
  reopened: "已重开"
};

// ---------------------------------------------------------------------------
// 按钮样式（与父组件保持一致的内联色块）
// ---------------------------------------------------------------------------

const baseBtn: React.CSSProperties = {
  marginRight: 4,
  padding: "2px 8px",
  color: "#fff",
  border: "none",
  borderRadius: 3,
  cursor: "pointer",
  fontSize: 12
};

function actionBtnStyle(bg: string): React.CSSProperties {
  return { ...baseBtn, background: bg };
}

// ---------------------------------------------------------------------------
// 主组件
// ---------------------------------------------------------------------------

export function TicketRow(props: TicketRowProps): JSX.Element {
  const { ticket, selected, onAction } = props;
  const sla = ticket.sla;
  const slaColor = sla ? SLA_COLOR[sla.overall] ?? "#999" : "#999";
  const slaLabel = sla ? SLA_LABEL[sla.overall] ?? "—" : "—";
  const sevColor = SEVERITY_COLOR[ticket.severity] ?? "#666";
  const sevLabel = SEVERITY_LABEL[ticket.severity] ?? ticket.severity;
  const stateLabel = STATE_LABEL[ticket.state] ?? ticket.state;
  const isClosed = ticket.state === "closed";

  // 操作按钮显隐矩阵（与父组件表头动作列保持一致）
  const showResolve = ["open", "assigned", "in_progress", "reopened"].includes(ticket.state);
  const showAppeal = ["assigned", "in_progress", "resolved"].includes(ticket.state);
  const showReopen = ["resolved", "appealed"].includes(ticket.state);
  const showReassign = ["open", "assigned", "in_progress", "reopened"].includes(ticket.state);

  return (
    <tr
      data-testid={`ticket-row-${ticket.ticket_id}`}
      onClick={() => onAction(ticket, "openChain")}
      title="点击查看审计链"
      style={{
        cursor: "pointer",
        background: selected ? "#eaf3ff" : "transparent"
      }}
    >
      {/* 左色条：SLA 状态 */}
      <td
        style={{
          borderBottom: "1px solid #eee",
          padding: 0,
          width: 4,
          background: slaColor
        }}
      />
      <td style={tdMono}>{ticket.ticket_id}</td>
      <td style={td}>{ticket.responsible_dept || "—"}</td>
      <td style={td}>{ticket.hospital_id}</td>
      <td style={td}>{ticket.decision === "block" ? "拦截" : "升级"}</td>
      <td style={{ ...td, color: sevColor, fontWeight: 600 }}>{sevLabel}</td>
      <td style={td}>
        <span
          data-testid={`state-chip-${ticket.ticket_id}`}
          style={{
            display: "inline-block",
            padding: "1px 8px",
            background: isClosed ? "#f0f0f0" : "#fff7e6",
            border: "1px solid #ddd",
            borderRadius: 10,
            fontSize: 12
          }}
        >
          {stateLabel}
        </span>
      </td>
      <td
        data-testid={`sla-cell-${ticket.ticket_id}`}
        style={{ ...td, color: slaColor, fontWeight: 600 }}
      >
        {slaLabel}
        {sla && !sla.closed ? ` (${sla.hours_elapsed.toFixed(1)}h)` : ""}
      </td>
      <td style={tdMono}>{ticket.order_pseudo_id}</td>
      <td style={td}>{ticket.created_at.replace("T", " ").slice(0, 16)}</td>
      <td
        style={td}
        // 阻止行点击冒泡到 onAction(openChain)
        onClick={(e) => e.stopPropagation()}
      >
        {!isClosed && showResolve ? (
          <button
            type="button"
            data-testid={`btn-resolve-${ticket.ticket_id}`}
            onClick={() => onAction(ticket, "resolve")}
            style={actionBtnStyle("#389e0d")}
          >
            解决
          </button>
        ) : null}
        {!isClosed && showAppeal ? (
          <button
            type="button"
            data-testid={`btn-appeal-${ticket.ticket_id}`}
            onClick={() => onAction(ticket, "appeal")}
            style={actionBtnStyle("#1677ff")}
          >
            申诉
          </button>
        ) : null}
        {!isClosed && showReassign ? (
          <button
            type="button"
            data-testid={`btn-reassign-${ticket.ticket_id}`}
            onClick={() => onAction(ticket, "reassign")}
            style={actionBtnStyle("#722ed1")}
          >
            重新分配
          </button>
        ) : null}
        {!isClosed && showReopen ? (
          <button
            type="button"
            data-testid={`btn-reopen-${ticket.ticket_id}`}
            onClick={() => onAction(ticket, "reopen")}
            style={actionBtnStyle("#cf1322")}
          >
            重开
          </button>
        ) : null}
      </td>
    </tr>
  );
}

// ---------------------------------------------------------------------------
// 样式常量
// ---------------------------------------------------------------------------

const td: React.CSSProperties = {
  borderBottom: "1px solid #eee",
  padding: "6px 8px",
  fontSize: 13
};

const tdMono: React.CSSProperties = {
  ...td,
  fontFamily: "ui-monospace, Menlo, monospace",
  fontSize: 12
};

export default TicketRow;
