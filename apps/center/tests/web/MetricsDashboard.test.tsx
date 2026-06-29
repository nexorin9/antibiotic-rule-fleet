/**
 * MetricsDashboard UI 测试（Task #37 · M6）
 *
 * 覆盖：
 *  1) 默认渲染：标题 + 6 家院区 checkbox + 主图区 + 表格区
 *  2) 院区筛选清空：出现「请选择至少一家成员医院」提示；主图区不渲染
 *  3) 口径版本切换：改变 select 后 current-version 文本同步更新
 *  4) 单院区勾选/取消：明细表行数随选择变化
 *  5) 「全选/清空」按钮：恢复 6 行 / 提示空选择
 *  6) 导出 PNG 按钮：window.alert 被调用（占位）
 *  7) 自定义 client prop：注入自定义 QueryClient 不报错
 *
 * ≥ 7 用例（happy + 联动），满足 Task #37 自检要求
 */

// @vitest-environment happy-dom

import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, within, cleanup } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import { MetricsDashboard } from "../../src/web/pages/MetricsDashboard.js";
import {
  PLACEHOLDER_HOSPITALS,
  PLACEHOLDER_COMPARE
} from "../../src/web/hooks/useMetrics.js";
import {
  MetricChart,
  buildCompareBarOption,
  buildTrendLineOption,
  buildPieOption
} from "../../src/web/components/MetricChart.js";

beforeEach(() => {
  // happy-dom 没有完整 fetch，避免未处理 promise rejection
  global.fetch = vi.fn(async () => ({
    ok: false,
    json: async () => ({})
  })) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("MetricChart · 纯函数 option 构造器", () => {
  it("buildCompareBarOption 生成 3 系列（DDDs / AUD / 使用率）", () => {
    const opt = buildCompareBarOption([
      { hospital_id: "H1", total_ddds: 100, aud: 50, antibiotic_usage_rate: 0.4 },
      { hospital_id: "H2", total_ddds: 200, aud: 60, antibiotic_usage_rate: 0.5 }
    ]) as { series: Array<{ name: string; type: string; data: unknown[] }>; xAxis: { data: unknown[] } };
    expect(opt.series).toHaveLength(3);
    expect(opt.series.map((s) => s.name)).toEqual(["DDDs", "AUD", "使用率(%)"]);
    expect(opt.xAxis.data).toEqual(["H1", "H2"]);
    expect(opt.series[0].data).toEqual([100, 200]);
  });

  it("buildTrendLineOption 按院区输出 N 系列且周期长度一致", () => {
    const periods = ["P1", "P2", "P3"];
    const opt = buildTrendLineOption(periods, {
      H1: [10, 12, 14],
      H2: [20, 22, 24]
    }) as { series: Array<{ name: string; data: number[] }>; xAxis: { data: string[] } };
    expect(opt.series).toHaveLength(2);
    expect(opt.xAxis.data).toEqual(periods);
    expect(opt.series[0].data).toHaveLength(3);
  });

  it("buildPieOption 支持 title 与不含 title 两种形态", () => {
    const a = buildPieOption([{ name: "open", value: 3 }]);
    const b = buildPieOption([{ name: "open", value: 3 }], "状态分布");
    expect((a as { series: unknown[] }).series).toBeDefined();
    expect((b as { title: { text: string } }).title.text).toBe("状态分布");
  });

  it("MetricChart 渲染外壳并保留 type 属性", () => {
    const { container } = render(
      <MetricChart type="bar" option={{ series: [{ type: "bar", data: [1] }] }} height={200} />
    );
    const root = container.querySelector('[data-chart-type="bar"]');
    expect(root).not.toBeNull();
  });
});

describe("MetricsDashboard · 渲染与联动", () => {
  it("1) 默认渲染：标题、6 家院区 checkbox、主图区、表格区均存在", () => {
    render(<MetricsDashboard />);
    expect(screen.getByText(/多院区抗菌药指标 dashboard/i)).toBeDefined();
    for (const id of PLACEHOLDER_HOSPITALS) {
      expect(screen.getByTestId(`hospital-checkbox-${id}`)).toBeDefined();
    }
    expect(screen.getByTestId("compare-section")).toBeDefined();
    expect(screen.getByTestId("trend-section")).toBeDefined();
    const table = screen.getByTestId("metrics-table");
    // 表格中应有 6 行明细（AUD 降序）
    const rows = within(table).getAllByTestId(/^row-/, { selector: "tr" });
    expect(rows.length).toBe(PLACEHOLDER_HOSPITALS.length);
  });

  it("2) 院区筛选清空：出现 empty-hint，主图区不渲染 MetricChart", () => {
    render(<MetricsDashboard />);
    fireEvent.click(screen.getByTestId("clear-all"));
    expect(screen.getByTestId("empty-hint")).toBeDefined();
    // compare-section 仍存在容器，但内部无 chart
    const compare = screen.getByTestId("compare-section");
    expect(compare.querySelector('[data-testid="metric-chart"]')).toBeNull();
  });

  it("3) 口径版本切换：select 改变 → current-version 文本同步", () => {
    render(<MetricsDashboard />);
    const select = screen.getByTestId("version-select") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "v2025.18" } });
    expect(select.value).toBe("v2025.18");
    expect(screen.getByTestId("current-version").textContent).toBe("v2025.18");
  });

  it("4) 单院区勾选/取消：明细表行数随选择变化", () => {
    render(<MetricsDashboard />);
    // 默认 6 行；取消全部 → 0 行
    const cb1 = screen.getByTestId(
      `hospital-checkbox-${PLACEHOLDER_HOSPITALS[0]}`
    ) as HTMLInputElement;
    fireEvent.click(cb1); // 取消
    fireEvent.click(screen.getByTestId(`hospital-checkbox-${PLACEHOLDER_HOSPITALS[1]}`)); // 取消
    fireEvent.click(screen.getByTestId(`hospital-checkbox-${PLACEHOLDER_HOSPITALS[2]}`)); // 取消
    fireEvent.click(screen.getByTestId(`hospital-checkbox-${PLACEHOLDER_HOSPITALS[3]}`)); // 取消
    fireEvent.click(screen.getByTestId(`hospital-checkbox-${PLACEHOLDER_HOSPITALS[4]}`)); // 取消
    // 剩 1 行
    const table = screen.getByTestId("metrics-table");
    const rows = within(table).queryAllByTestId(/^row-/, { selector: "tr" });
    expect(rows.length).toBe(1);
    // 再勾回来 → 2 行
    fireEvent.click(cb1);
    const rows2 = within(table).queryAllByTestId(/^row-/, { selector: "tr" });
    expect(rows2.length).toBe(2);
  });

  it("5) 全选 / 清空按钮：恢复 6 行 / 提示空选择", () => {
    render(<MetricsDashboard />);
    fireEvent.click(screen.getByTestId("clear-all"));
    expect(screen.getByTestId("empty-hint")).toBeDefined();
    fireEvent.click(screen.getByTestId("select-all"));
    expect(screen.queryByTestId("empty-hint")).toBeNull();
    const table = screen.getByTestId("metrics-table");
    expect(within(table).queryAllByTestId(/^row-/, { selector: "tr" }).length).toBe(
      PLACEHOLDER_HOSPITALS.length
    );
  });

  it("6) 导出 PNG 按钮：触发 window.alert（占位）", () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => undefined);
    render(<MetricsDashboard />);
    fireEvent.click(screen.getByTestId("export-png"));
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(String(alertSpy.mock.calls[0]?.[0] ?? "")).toMatch(/PNG/);
  });

  it("7) 自定义 QueryClient 注入：使用 props.client 不抛错且仍可渲染", () => {
    const customClient = new QueryClient({
      defaultOptions: { queries: { retry: false } }
    });
    expect(() =>
      render(<MetricsDashboard client={customClient} defaultVersion="v2025.18" />)
    ).not.toThrow();
    expect(screen.getByTestId("current-version").textContent).toBe("v2025.18");
  });

  it("8) 占位数据结构完整：ranking_by_aud 与 hospitals 数量一致", () => {
    expect(PLACEHOLDER_COMPARE.ranking_by_aud).toHaveLength(PLACEHOLDER_HOSPITALS.length);
    expect(PLACEHOLDER_COMPARE.hospitals).toHaveLength(PLACEHOLDER_HOSPITALS.length);
    // ranking 应当按 aud 降序
    const auds = PLACEHOLDER_COMPARE.ranking_by_aud.map((r) => r.aud);
    const sorted = [...auds].sort((a, b) => b - a);
    expect(auds).toEqual(sorted);
  });
});