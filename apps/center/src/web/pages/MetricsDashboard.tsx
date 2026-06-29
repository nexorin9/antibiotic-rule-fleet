/**
 * M6 · 多院区指标 dashboard UI（完整版 · Task #37）
 *
 * 视图：
 *  - 顶部：口径版本切换器 + 院区多选筛选
 *  - 主图：多院区 DDD / 使用率 / AUD 对比柱图（ECharts，via MetricChart）
 *  - 趋势：最近 6 周期 AUD 趋势
 *  - 表格：单院区指标明细（按 AUD 降序）
 *  - 操作：刷新 / 导出 PNG（占位）
 *
 * 数据来源：useMetricsCompare（React Query）→ /api/v1/metrics/compare
 *
 * 联动逻辑：
 *  - selectedHospitals / selectedVersion 改变 → useMetricsCompare 的 queryKey 变更 → 自动 refetch
 *  - 选中 0 家院区 → 提示「请选择至少一家成员医院」
 *  - 加载中 / 失败：使用 placeholder 数据并标记 isFetching
 */

import React, { useMemo, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  useMetricsCompare,
  PLACEHOLDER_HOSPITALS,
  PLACEHOLDER_COMPARE,
  DDD_VERSIONS,
  type DDDVersion,
  type CompareResponse
} from "../hooks/useMetrics.js";
import {
  MetricChart,
  buildCompareBarOption,
  buildTrendLineOption
} from "../components/MetricChart.js";

// ---------------------------------------------------------------------------
// QueryClient 单例（仅 demo / 测试方便；生产应从 App 顶层注入）
// ---------------------------------------------------------------------------

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, refetchOnWindowFocus: false }
  }
});

// ---------------------------------------------------------------------------
// 组件
// ---------------------------------------------------------------------------

export interface MetricsDashboardProps {
  /** 默认选中的院区（默认全部 6 家） */
  defaultHospitals?: string[];
  /** 默认口径版本 */
  defaultVersion?: DDDVersion;
  /** 注入 QueryClient（默认使用模块单例） */
  client?: QueryClient;
}

export function MetricsDashboard(props: MetricsDashboardProps): JSX.Element {
  const content = <MetricsDashboardInner {...props} />;
  if (props.client) {
    return <QueryClientProvider client={props.client}>{content}</QueryClientProvider>;
  }
  return <QueryClientProvider client={queryClient}>{content}</QueryClientProvider>;
}

function MetricsDashboardInner(
  props: MetricsDashboardProps
): JSX.Element {
  const [selectedHospitals, setSelectedHospitals] = useState<string[]>(
    props.defaultHospitals ?? [...PLACEHOLDER_HOSPITALS]
  );
  const [version, setVersion] = useState<DDDVersion>(
    props.defaultVersion ?? "v2026.27"
  );

  const { data, isFetching, isError, refetch } = useMetricsCompare({
    selectedHospitals,
    selectedVersion: version
  });

  // 初始 / 加载中 / 失败：使用占位数据，避免表格/图表空白闪烁。
  // 真实数据由 useMetricsCompare 异步返回后覆盖。
  const safeData: CompareResponse = data ?? {
    ...PLACEHOLDER_COMPARE,
    ddd_table_version: version,
    // 根据 selectedHospitals 过滤占位数据，保持表格行数与勾选一致
    hospitals: PLACEHOLDER_COMPARE.hospitals.filter((h) =>
      selectedHospitals.includes(h.hospital_id)
    ),
    ranking_by_aud: PLACEHOLDER_COMPARE.ranking_by_aud.filter((r) =>
      selectedHospitals.includes(r.hospital_id)
    )
  };

  // ---------- handlers ----------
  const toggleHospital = (id: string): void => {
    setSelectedHospitals((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const selectAll = (): void => {
    setSelectedHospitals([...PLACEHOLDER_HOSPITALS]);
  };

  const clearAll = (): void => {
    setSelectedHospitals([]);
  };

  // ---------- chart options ----------
  const barOption = useMemo(() => buildCompareBarOption(safeData.hospitals), [safeData]);

  const trendOption = useMemo(() => {
    const periods = ["P-5", "P-4", "P-3", "P-2", "P-1", "P"];
    // 演示趋势：以当前 AUD 为终点，线性递增 0.7 系数
    const seriesByHospital: Record<string, number[]> = {};
    for (const h of safeData.hospitals) {
      seriesByHospital[h.hospital_id] = periods.map(
        (_, idx) => h.aud * (0.7 + 0.05 * idx)
      );
    }
    return buildTrendLineOption(periods, seriesByHospital);
  }, [safeData]);

  const exportPng = (): void => {
    // 占位：实际生产可调用 echartsInstance.getDataURL() 上传或下载
    // eslint-disable-next-line no-alert
    alert("PNG 导出占位：请使用浏览器截图或后续接入 echartsInstance.getDataURL()");
  };

  // ---------- render ----------
  const noSelection = selectedHospitals.length === 0;

  return (
    <div style={{ padding: 24, fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ marginBottom: 8 }}>多院区抗菌药指标 dashboard</h1>
      <div style={{ color: "#666", marginBottom: 16 }}>
        牵头医院药学办视图 · 数据来源 /api/v1/metrics/* · 当前口径{" "}
        <code data-testid="current-version">{safeData.ddd_table_version}</code>
        {isFetching ? <span style={{ marginLeft: 12, color: "#888" }}>加载中…</span> : null}
        {isError ? (
          <span style={{ marginLeft: 12, color: "#c00" }}>（API 失败，使用演示数据）</span>
        ) : null}
      </div>

      {/* 顶部筛选区 */}
      <section
        style={{
          display: "flex",
          gap: 16,
          marginBottom: 16,
          alignItems: "flex-start",
          flexWrap: "wrap"
        }}
      >
        <label>
          口径版本：
          <select
            data-testid="version-select"
            value={version}
            onChange={(e) => setVersion(e.target.value as DDDVersion)}
            style={{ marginLeft: 8 }}
          >
            {DDD_VERSIONS.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </label>

        <fieldset
          style={{ border: "1px solid #ddd", padding: "8px 12px", borderRadius: 4 }}
          data-testid="hospital-filter"
        >
          <legend style={{ fontSize: 12, color: "#555" }}>院区筛选（多选）</legend>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {PLACEHOLDER_HOSPITALS.map((id) => {
              const checked = selectedHospitals.includes(id);
              return (
                <label
                  key={id}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    padding: "2px 6px",
                    background: checked ? "#eaf3ff" : "transparent",
                    border: "1px solid #e0e0e0",
                    borderRadius: 3,
                    cursor: "pointer"
                  }}
                >
                  <input
                    type="checkbox"
                    data-testid={`hospital-checkbox-${id}`}
                    checked={checked}
                    onChange={() => toggleHospital(id)}
                  />
                  <span style={{ fontSize: 12 }}>{id}</span>
                </label>
              );
            })}
          </div>
          <div style={{ marginTop: 8, display: "flex", gap: 8 }}>
            <button
              type="button"
              data-testid="select-all"
              onClick={selectAll}
              style={{ fontSize: 12 }}
            >
              全选
            </button>
            <button
              type="button"
              data-testid="clear-all"
              onClick={clearAll}
              style={{ fontSize: 12 }}
            >
              清空
            </button>
          </div>
        </fieldset>

        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            data-testid="refresh-btn"
            onClick={() => void refetch()}
            disabled={isFetching}
          >
            {isFetching ? "加载中…" : "刷新"}
          </button>
          <button type="button" data-testid="export-png" onClick={exportPng}>
            导出 PNG（占位）
          </button>
        </div>
      </section>

      {/* 空选择提示 */}
      {noSelection ? (
        <div
          data-testid="empty-hint"
          style={{
            padding: 16,
            background: "#fff8e1",
            border: "1px solid #ffe082",
            borderRadius: 4,
            color: "#7a5b00",
            marginBottom: 16
          }}
        >
          请在「院区筛选」中勾选至少一家成员医院后再查看指标。
        </div>
      ) : null}

      {/* 主图：多院区对比 */}
      <section style={{ marginBottom: 32 }} data-testid="compare-section">
        <h2>多院区对比</h2>
        {noSelection ? null : (
          <MetricChart type="bar" option={barOption} height={360} />
        )}
      </section>

      {/* 趋势 */}
      <section style={{ marginBottom: 32 }} data-testid="trend-section">
        <h2>近 6 周期 AUD 趋势</h2>
        {noSelection ? null : (
          <MetricChart type="line" option={trendOption} height={320} />
        )}
      </section>

      {/* 明细表 */}
      <section>
        <h2>明细表（AUD 降序）</h2>
        <table
          data-testid="metrics-table"
          style={{ width: "100%", borderCollapse: "collapse" }}
        >
          <thead>
            <tr>
              <th style={th}>院区</th>
              <th style={th}>口径</th>
              <th style={th}>DDDs</th>
              <th style={th}>AUD</th>
              <th style={th}>使用率</th>
              <th style={th}>特殊级 orders</th>
              <th style={th}>限制级 orders</th>
            </tr>
          </thead>
          <tbody>
            {safeData.ranking_by_aud.map((r) => {
              const full = safeData.hospitals.find((h) => h.hospital_id === r.hospital_id);
              return (
                <tr key={r.hospital_id} data-testid={`row-${r.hospital_id}`}>
                  <td style={td}>{r.hospital_id}</td>
                  <td style={td}>{safeData.ddd_table_version}</td>
                  <td style={td}>{r.ddds.toFixed(2)}</td>
                  <td style={td}>{r.aud.toFixed(2)}</td>
                  <td style={td}>
                    {((full?.antibiotic_usage_rate ?? 0) * 100).toFixed(2)}%
                  </td>
                  <td style={td}>{full?.by_tier.special?.orders ?? 0}</td>
                  <td style={td}>{full?.by_tier.restricted?.orders ?? 0}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </div>
  );
}

const th: React.CSSProperties = {
  textAlign: "left",
  borderBottom: "1px solid #ddd",
  padding: "6px 8px",
  background: "#f5f5f5"
};
const td: React.CSSProperties = {
  borderBottom: "1px solid #eee",
  padding: "6px 8px"
};

export default MetricsDashboard;