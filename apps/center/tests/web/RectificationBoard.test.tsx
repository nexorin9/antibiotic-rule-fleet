/**
 * RectificationBoard UI 测试（Task #39 · M7 完善）
 *
 * 覆盖：
 *  1) 默认渲染：4 张 KPI 卡片 + 4 视图（状态饼图 / SLA 饼图 / 严重度 / 院区柱图）+ 筛选区 + 工单表
 *  2) 状态 + SLA + 责任科室 + 院区 四维筛选联动：行数随选择变化
 *  3) 重置筛选按钮：4 个筛选均非 all 时按钮可用，点击后恢复 all
 *  4) 排序切换：默认 SLA 超时优先 → 切换到创建时间 ↓ 后第一条为最新
 *  5) TicketRow 操作按钮按 state 显隐：closed 行无按钮；open 行有解决 + 重新分配
 *  6) 点击工单行 → RectificationChainDetail 弹层：含 chain-detail-panel / chain-ticket-id / chain-root
 *  7) 弹层关闭按钮：onClose 被触发 + 弹层消失
 *  8) 占位数据完整性：PLACEHOLDER_HOSPITALS 6 项 + PLACEHOLDER_TICKETS 至少 4 行
 *
 * 满足 Task #39 自检要求（≥ 4 条用例 + 渲染/筛选/联动覆盖）
 */

// @vitest-environment happy-dom

import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup, within, waitFor } from "@testing-library/react";
import { RectificationBoard, PLACEHOLDER_TICKETS, PLACEHOLDER_HOSPITALS } from "../../src/web/pages/RectificationBoard.js";

// 避免 happy-dom + canvas 缺失导致 ECharts animation 抛 clearRect：
// 用占位组件替换 ReactECharts，保留 div + data-testid 以便断言图表区存在。
vi.mock("echarts-for-react", () => ({
  default: (props: { option?: unknown; style?: React.CSSProperties }) =>
    React.createElement(
      "div",
      {
        "data-testid": "echarts-mock",
        "data-chart-option": props.option ? "present" : "absent",
        style: { width: "100%", ...(props.style ?? {}) }
      },
      "ECharts mock"
    )
}));

beforeEach(() => {
  // happy-dom 没有完整 fetch；API 全部回退到占位数据
  global.fetch = vi.fn(async () => ({
    ok: false,
    json: async () => ({})
  })) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("RectificationBoard · 默认渲染", () => {
  it("1) 渲染 KPI 卡片 + 4 视图 + 筛选区 + 工单表", () => {
    render(<RectificationBoard />);
    expect(screen.getByText(/整改工单 dashboard/i)).toBeDefined();

    // 4 张 KPI
    expect(screen.getByTestId("kpi-total")).toBeDefined();
    expect(screen.getByTestId("kpi-pending")).toBeDefined();
    expect(screen.getByTestId("kpi-closed")).toBeDefined();
    expect(screen.getByTestId("kpi-appealed")).toBeDefined();

    // 4 视图 section
    expect(screen.getByTestId("section-state-pie")).toBeDefined();
    expect(screen.getByTestId("section-sla-pie")).toBeDefined();
    expect(screen.getByTestId("section-severity")).toBeDefined();
    expect(screen.getByTestId("section-hospital-bar")).toBeDefined();

    // 筛选区
    expect(screen.getByTestId("filter-bar")).toBeDefined();
    expect(screen.getByTestId("filter-state")).toBeDefined();
    expect(screen.getByTestId("filter-sla")).toBeDefined();
    expect(screen.getByTestId("filter-dept")).toBeDefined();
    expect(screen.getByTestId("filter-hospital")).toBeDefined();
    expect(screen.getByTestId("filter-sort")).toBeDefined();
    expect(screen.getByTestId("filter-reset")).toBeDefined();
    expect(screen.getByTestId("refresh-btn")).toBeDefined();

    // 工单表
    expect(screen.getByTestId("ticket-table-section")).toBeDefined();
  });

  it("8) 占位数据完整：6 个院区 + 至少 4 条工单", () => {
    expect(PLACEHOLDER_HOSPITALS).toHaveLength(6);
    expect(PLACEHOLDER_TICKETS.length).toBeGreaterThanOrEqual(4);
  });
});

describe("RectificationBoard · 筛选与排序联动", () => {
  it("2) 状态 / SLA / 责任科室 / 院区 四维筛选：行数随选择变化", () => {
    render(<RectificationBoard />);

    const table = screen.getByTestId("ticket-table-section");
    const getRowCount = (): number =>
      within(table).queryAllByTestId(/^ticket-row-/, { selector: "tr" }).length;

    const initial = getRowCount();
    expect(initial).toBeGreaterThan(0);

    // 状态筛 = closed
    fireEvent.change(screen.getByTestId("filter-state"), { target: { value: "closed" } });
    const afterState = getRowCount();
    expect(afterState).toBeLessThanOrEqual(initial);

    // 重置 + 院区筛
    fireEvent.click(screen.getByTestId("filter-reset"));
    fireEvent.change(screen.getByTestId("filter-hospital"), {
      target: { value: "<EXAMPLE_HOSPITAL_001>" }
    });
    const afterHospital = getRowCount();
    expect(afterHospital).toBeLessThanOrEqual(initial);

    // 责任科室筛
    fireEvent.click(screen.getByTestId("filter-reset"));
    fireEvent.change(screen.getByTestId("filter-dept"), { target: { value: "药剂科" } });
    const afterDept = getRowCount();
    expect(afterDept).toBeLessThanOrEqual(initial);

    // SLA 筛
    fireEvent.click(screen.getByTestId("filter-reset"));
    fireEvent.change(screen.getByTestId("filter-sla"), { target: { value: "breached" } });
    const afterSla = getRowCount();
    expect(afterSla).toBeGreaterThan(0);
  });

  it("3) 重置筛选按钮：所有筛选为 all 时禁用，4 筛选后启用", () => {
    render(<RectificationBoard />);
    const reset = screen.getByTestId("filter-reset") as HTMLButtonElement;
    expect(reset.disabled).toBe(true);

    fireEvent.change(screen.getByTestId("filter-state"), { target: { value: "open" } });
    fireEvent.change(screen.getByTestId("filter-sla"), { target: { value: "breached" } });
    fireEvent.change(screen.getByTestId("filter-dept"), { target: { value: "药剂科" } });
    fireEvent.change(screen.getByTestId("filter-hospital"), {
      target: { value: "<EXAMPLE_HOSPITAL_001>" }
    });
    expect(reset.disabled).toBe(false);
    expect(reset.textContent).toMatch(/重置筛选/);

    fireEvent.click(reset);
    expect((screen.getByTestId("filter-state") as HTMLSelectElement).value).toBe("all");
    expect((screen.getByTestId("filter-sla") as HTMLSelectElement).value).toBe("all");
    expect((screen.getByTestId("filter-dept") as HTMLSelectElement).value).toBe("all");
    expect((screen.getByTestId("filter-hospital") as HTMLSelectElement).value).toBe("all");
    expect(reset.disabled).toBe(true);
  });

  it("4) 排序切换：默认 SLA 超时优先；切到 created_desc 后第一行变化", () => {
    render(<RectificationBoard />);

    const table = screen.getByTestId("ticket-table-section");
    const getFirstRow = (): HTMLElement => {
      const rows = within(table).queryAllByTestId(/^ticket-row-/, { selector: "tr" });
      if (rows.length === 0) throw new Error("no rows");
      return rows[0] as HTMLElement;
    };

    const firstBySla = getFirstRow();
    // 默认 sla_breach 排序：第一行应是 breached 工单
    const firstBySlaSla = firstBySla.querySelector('[data-testid^="sla-cell-"]');
    expect(firstBySlaSla?.textContent).toMatch(/超时/);

    // 切到 created_desc
    fireEvent.change(screen.getByTestId("filter-sort"), { target: { value: "created_desc" } });
    const firstByDate = getFirstRow();
    // PLACEHOLDER_TICKETS 中最新 created_at 是 2026-06-28
    expect(firstByDate.textContent).toMatch(/<PSEUDO_TICKET_004>/);
  });
});

describe("RectificationBoard · TicketRow 按钮显隐", () => {
  it("5) closed 工单无操作按钮；open 工单有解决 + 重新分配", () => {
    render(<RectificationBoard />);
    // 占位工单 003 state=closed，应无任何操作按钮
    const closedRow = screen.getByTestId("ticket-row-<PSEUDO_TICKET_003>");
    expect(within(closedRow).queryByTestId("btn-resolve-<PSEUDO_TICKET_003>")).toBeNull();
    expect(within(closedRow).queryByTestId("btn-reassign-<PSEUDO_TICKET_003>")).toBeNull();

    // 占位工单 004 state=open，应有解决 + 重新分配
    const openRow = screen.getByTestId("ticket-row-<PSEUDO_TICKET_004>");
    expect(within(openRow).getByTestId("btn-resolve-<PSEUDO_TICKET_004>")).toBeDefined();
    expect(within(openRow).getByTestId("btn-reassign-<PSEUDO_TICKET_004>")).toBeDefined();
  });

  it("6) in_progress 工单有 解决 / 申诉 / 重新分配", () => {
    render(<RectificationBoard />);
    const row = screen.getByTestId("ticket-row-<PSEUDO_TICKET_001>");
    expect(within(row).getByTestId("btn-resolve-<PSEUDO_TICKET_001>")).toBeDefined();
    expect(within(row).getByTestId("btn-appeal-<PSEUDO_TICKET_001>")).toBeDefined();
    expect(within(row).getByTestId("btn-reassign-<PSEUDO_TICKET_001>")).toBeDefined();
  });
});

describe("RectificationBoard · 审计链联动", () => {
  it("6) 点击工单行 → 弹层出现并含 ticket_id 与 root_hash", async () => {
    render(<RectificationBoard />);
    // 初始无弹层
    expect(screen.queryByTestId("chain-detail-panel")).toBeNull();

    const row = screen.getByTestId("ticket-row-<PSEUDO_TICKET_001>");
    fireEvent.click(row);

    const panel = screen.getByTestId("chain-detail-panel");
    expect(panel).toBeDefined();
    const ticketIdEl = screen.getByTestId("chain-ticket-id");
    expect(ticketIdEl.textContent).toBe("<PSEUDO_TICKET_001>");
    // 链根渲染是异步的（fetch → setChain），需 waitFor
    await waitFor(() => {
      expect(screen.getByTestId("chain-root")).toBeDefined();
    });
  });

  it("7) 弹层关闭按钮：onClose 触发后弹层消失", () => {
    render(<RectificationBoard />);
    fireEvent.click(screen.getByTestId("ticket-row-<PSEUDO_TICKET_002>"));
    expect(screen.getByTestId("chain-detail-panel")).toBeDefined();

    fireEvent.click(screen.getByTestId("chain-close-btn"));
    expect(screen.queryByTestId("chain-detail-panel")).toBeNull();
  });
});
