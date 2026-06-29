/**
 * M6 · 可复用 ECharts 图表组件
 *
 * 三种类型：
 *  - bar   多院区对比柱图（DDDs / AUD / 使用率 三系列）
 *  - line  趋势线（最近 N 周期）
 *  - pie   状态分布（如整改工单）
 *
 * 设计要点：
 *  - 受控 props：option（外部完全控制 ECharts option）/ height / onChartReady
 *  - 主题：默认 light，避免黑底；可传入 theme 字段覆盖
 *  - 不在内部持有业务数据，便于 MetricChart 在 React Query 外部场景复用
 *  - 测试友好：组件本身不发起 fetch，外部注入 option 即可断言 DOM
 */

import React, { useMemo } from "react";
import ReactECharts from "echarts-for-react";

export type MetricChartType = "bar" | "line" | "pie";

export interface MetricChartProps {
  /** 图表类型；缺省按 option 中的 series[0].type 推断 */
  type?: MetricChartType;
  /** 完整 ECharts option，外部注入；组件不做合并（除主题/网格默认值） */
  option: Record<string, unknown>;
  /** 高度，默认 360 */
  height?: number;
  /** ECharts 初始化完成回调（用于测试或导出 PNG） */
  onChartReady?: (instance: unknown) => void;
  /** 自定义主题 key，默认 'light' */
  theme?: string;
  /** 额外 className */
  className?: string;
}

export function MetricChart(props: MetricChartProps): JSX.Element {
  const { type, option, height = 360, onChartReady, theme = "light", className } = props;

  // 给一个轻量默认 grid，避免外部忘配时图表贴边
  const merged = useMemo<Record<string, unknown>>(() => {
    if (option && typeof option === "object") {
      const o = option as Record<string, unknown>;
      if (!o.grid) {
        return { ...o, grid: { left: 48, right: 48, top: 56, bottom: 40, containLabel: true } };
      }
      return o;
    }
    return {};
  }, [option]);

  return (
    <div
      className={className}
      data-chart-type={type ?? "auto"}
      data-testid="metric-chart"
      style={{ width: "100%", height }}
    >
      <ReactECharts
        option={merged}
        theme={theme}
        style={{ height: "100%", width: "100%" }}
        onChartReady={onChartReady}
        notMerge={true}
        lazyUpdate={true}
        opts={{ renderer: "canvas" }}
      />
    </div>
  );
}

/**
 * 构造多院区对比柱图 option（含 DDDs / AUD / 使用率 三系列）。
 * 单独导出，便于测试断言 series 数量与字段名。
 */
export function buildCompareBarOption(
  hospitals: Array<{ hospital_id: string; total_ddds: number; aud: number; antibiotic_usage_rate: number }>
): Record<string, unknown> {
  return {
    tooltip: { trigger: "axis" },
    legend: { data: ["DDDs", "AUD", "使用率(%)"] },
    xAxis: { type: "category", data: hospitals.map((h) => h.hospital_id) },
    yAxis: [
      { type: "value", name: "DDDs / AUD" },
      { type: "value", name: "使用率(%)", max: 100 }
    ],
    series: [
      { name: "DDDs", type: "bar", data: hospitals.map((h) => h.total_ddds) },
      { name: "AUD", type: "bar", data: hospitals.map((h) => Number(h.aud.toFixed(2))) },
      {
        name: "使用率(%)",
        type: "line",
        yAxisIndex: 1,
        data: hospitals.map((h) => Number((h.antibiotic_usage_rate * 100).toFixed(2)))
      }
    ]
  };
}

/**
 * 构造趋势线 option（最近 N 周期）。
 * periods: 周期标签；seriesByHospital: 院区 → 各周期数值。
 */
export function buildTrendLineOption(
  periods: string[],
  seriesByHospital: Record<string, number[]>
): Record<string, unknown> {
  const names = Object.keys(seriesByHospital);
  return {
    tooltip: { trigger: "axis" },
    legend: { data: names },
    xAxis: { type: "category", data: periods },
    yAxis: { type: "value", name: "AUD" },
    series: names.map((name) => ({
      name,
      type: "line",
      smooth: true,
      data: (seriesByHospital[name] ?? []).map((v) => Number(v.toFixed(2)))
    }))
  };
}

/**
 * 构造饼图 option（key → value）。
 */
export function buildPieOption(
  data: Array<{ name: string; value: number }>,
  title?: string
): Record<string, unknown> {
  return {
    tooltip: { trigger: "item", formatter: "{b}: {c} ({d}%)" },
    legend: { orient: "vertical", left: "left" },
    title: title ? { text: title, left: "center" } : undefined,
    series: [
      {
        name: title ?? "占比",
        type: "pie",
        radius: ["35%", "65%"],
        data
      }
    ]
  };
}

export default MetricChart;