/**
 * M7 · 整改工单审计链详情（Task #39）
 *
 * 用途：工单 ↔ 审计链联动。
 * 父组件（RectificationBoard）点击工单时打开本组件的弹层 / 抽屉；
 * 本组件负责：
 *   1) 展示工单元信息（pkg_id / hospital_id / decision / severity / 申诉 / 分派）
 *   2) 拉取 /api/v1/audit/rectification/:ticketId 获取 SM3 整改链
 *   3) 展示链上每个 event 的 prev_hash → curr_hash + 短指纹
 *   4) 失败/无链 → 占位（不抛错）
 *
 * 反拟真：所有 ID / hash 均以 <EXAMPLE_*> / <PSEUDO_*> 占位。
 */

import React, { useEffect, useState } from "react";
import type { RectificationTicket } from "../pages/RectificationBoard.js";

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

interface ChainEvent {
  event_id: string;
  event_type: "created" | "assigned" | "resolved" | "appealed" | "closed" | "reopened" | "mdt_escalated";
  prev_hash: string;
  curr_hash: string;
  actor: string | null;
  ts: string;
  payload: Record<string, unknown>;
}

interface ChainResponse {
  ticket_id: string;
  root_hash: string;
  events: ChainEvent[];
}

// ---------------------------------------------------------------------------
// 占位（API 失败时回退）
// ---------------------------------------------------------------------------

const PLACEHOLDER_CHAIN: ChainResponse = {
  ticket_id: "<PSEUDO_TICKET>",
  root_hash: "<PSEUDO_ROOT_HASH_SM3>",
  events: [
    {
      event_id: "<PSEUDO_EVT_001>",
      event_type: "created",
      prev_hash: "0".repeat(64),
      curr_hash: "<PSEUDO_HASH_001>",
      actor: "system:interceptor",
      ts: "2026-06-25T08:00:00+08:00",
      payload: { rule_id: "R-restricted-attending-required", reason: "示例" }
    },
    {
      event_id: "<PSEUDO_EVT_002>",
      event_type: "assigned",
      prev_hash: "<PSEUDO_HASH_001>",
      curr_hash: "<PSEUDO_HASH_002>",
      actor: "张三（药剂科主任）",
      ts: "2026-06-25T09:00:00+08:00",
      payload: { assignee: "张三（药剂科主任）" }
    }
  ]
};

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface RectificationChainDetailProps {
  ticket: RectificationTicket | null;
  onClose: () => void;
}

// ---------------------------------------------------------------------------
// 组件
// ---------------------------------------------------------------------------

export function RectificationChainDetail(props: RectificationChainDetailProps): JSX.Element | null {
  const { ticket, onClose } = props;
  const [chain, setChain] = useState<ChainResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!ticket) {
      setChain(null);
      return;
    }
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const resp = await fetch(
          `/api/v1/audit/rectification/${encodeURIComponent(ticket.ticket_id)}`
        );
        if (resp.ok) {
          const json = (await resp.json()) as ChainResponse;
          setChain(json.events.length > 0 ? json : PLACEHOLDER_CHAIN);
        } else {
          setChain(PLACEHOLDER_CHAIN);
        }
      } catch {
        setChain(PLACEHOLDER_CHAIN);
        setError("API 失败，使用占位链");
      } finally {
        setLoading(false);
      }
    })();
  }, [ticket]);

  if (!ticket) return null;

  return (
    <div
      data-testid="chain-detail-backdrop"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.35)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000
      }}
    >
      <div
        data-testid="chain-detail-panel"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(960px, 90vw)",
          maxHeight: "85vh",
          overflow: "auto",
          background: "#fff",
          borderRadius: 6,
          padding: 20,
          boxShadow: "0 8px 24px rgba(0,0,0,0.18)"
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h2 style={{ margin: 0 }}>
            审计链 · 工单 <code data-testid="chain-ticket-id">{ticket.ticket_id}</code>
          </h2>
          <button
            type="button"
            data-testid="chain-close-btn"
            onClick={onClose}
            style={{
              border: "1px solid #ddd",
              background: "#fafafa",
              padding: "4px 12px",
              borderRadius: 4,
              cursor: "pointer"
            }}
          >
            关闭
          </button>
        </div>

        <section style={{ marginTop: 16, padding: 12, background: "#fafafa", borderRadius: 4 }}>
          <div>
            <strong>院区：</strong>
            {ticket.hospital_id}
          </div>
          <div>
            <strong>责任科室：</strong>
            {ticket.responsible_dept || "—"}
          </div>
          <div>
            <strong>决策：</strong>
            {ticket.decision} / 严重度 {ticket.severity}
          </div>
          <div>
            <strong>SLA：</strong>
            {ticket.sla?.overall ?? "—"} ({ticket.sla?.hours_elapsed?.toFixed(1) ?? "—"}h)
          </div>
          {ticket.appeal ? (
            <div style={{ marginTop: 6, color: "#1677ff" }}>
              <strong>申诉：</strong>
              {ticket.appeal.appellant} — {ticket.appeal.reason}
            </div>
          ) : null}
        </section>

        <h3 style={{ marginTop: 16 }}>整改链（SM3 哈希链）</h3>
        {loading ? (
          <div data-testid="chain-loading">加载中…</div>
        ) : (
          <>
            <div
              data-testid="chain-root"
              style={{
                fontFamily: "ui-monospace, Menlo, monospace",
                fontSize: 12,
                padding: 8,
                background: "#f0f5ff",
                border: "1px solid #adc6ff",
                borderRadius: 4,
                marginBottom: 12
              }}
            >
              <strong>root_hash:</strong> {chain?.root_hash ?? "—"}
            </div>
            {error ? (
              <div style={{ color: "#fa8c16", fontSize: 12, marginBottom: 8 }}>{error}</div>
            ) : null}
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  <th style={th}>序号</th>
                  <th style={th}>事件类型</th>
                  <th style={th}>prev_hash</th>
                  <th style={th}>curr_hash</th>
                  <th style={th}>操作人</th>
                  <th style={th}>时间</th>
                </tr>
              </thead>
              <tbody>
                {(chain?.events ?? []).map((e, idx) => (
                  <tr key={e.event_id} data-testid={`chain-event-${idx}`}>
                    <td style={td}>{idx + 1}</td>
                    <td style={td}>{e.event_type}</td>
                    <td style={tdMono}>{shortHash(e.prev_hash)}</td>
                    <td style={tdMono}>{shortHash(e.curr_hash)}</td>
                    <td style={td}>{e.actor ?? "—"}</td>
                    <td style={td}>{e.ts.replace("T", " ").slice(0, 19)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {(chain?.events ?? []).length === 0 ? (
              <div style={{ padding: 16, color: "#999" }}>该工单暂无审计事件</div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 工具 / 样式
// ---------------------------------------------------------------------------

function shortHash(h: string): string {
  if (!h) return "—";
  if (h.length <= 16) return h;
  return `${h.slice(0, 8)}…${h.slice(-6)}`;
}

const th: React.CSSProperties = {
  textAlign: "left",
  borderBottom: "1px solid #ddd",
  padding: "6px 8px",
  background: "#f5f5f5",
  fontSize: 12
};

const td: React.CSSProperties = {
  borderBottom: "1px solid #eee",
  padding: "6px 8px",
  fontSize: 12
};

const tdMono: React.CSSProperties = {
  ...td,
  fontFamily: "ui-monospace, Menlo, monospace"
};

export default RectificationChainDetail;
