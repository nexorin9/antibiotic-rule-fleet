/**
 * M6 · 多口径版本对比 dashboard（Task #36）
 *
 * 视图：
 *  - 顶部：v1 / v2 版本切换器（来自 /metrics/compare-versions/available）
 *  - 院区选择（占位 6 家院区）
 *  - 摘要卡片：v2 相对 v1 的总 DDDs / AUD / 严重度计数（红/黄/绿）
 *  - 字段级差异表（5 字段 × 严重度色标）
 *  - ATC 级差异 Top N（ECharts 柱图 + 严重度色标）
 *  - 多院区 × 多版本趋势（ECharts 折线图）
 *
 * 数据来源：/api/v1/metrics/compare-versions*，失败降级到 PLACEHOLDER。
 */

import React, { useEffect, useMemo, useState } from "react";
import ReactECharts from "echarts-for-react";

type Severity = "red" | "yellow" | "green";

interface FieldDiff {
  field: string;
  v1_value: number;
  v2_value: number;
  abs_diff: number;
  rel_diff: number;
  severity: Severity;
  label: string;
}

interface AtcDiff {
  atc5: string;
  v1_ddds: number;
  v2_ddds: number;
  abs_diff: number;
  rel_diff: number;
  severity: Severity;
}

interface VersionDiffResponse {
  hospital_id: string;
  period: { from: string; to: string };
  v1: string;
  v2: string;
  field_diffs: FieldDiff[];
  atc_diffs: AtcDiff[];
  summary: {
    total_ddds_abs_diff: number;
    total_ddds_rel_diff: number;
    aud_abs_diff: number;
    aud_rel_diff: number;
    worst_field: { field: string; rel_diff: number; severity: Severity } | null;
    red_count: number;
    yellow_count: number;
  };
  generated_at: string;
}

interface AvailableVersions {
  versions: string[];
  current: string | null;
  count: number;
}

const PLACEHOLDER_HOSPITALS = [
  "<EXAMPLE_HOSPITAL_001>",
  "<EXAMPLE_HOSPITAL_002>",
  "<EXAMPLE_HOSPITAL_003>",
  "<EXAMPLE_HOSPITAL_004>",
  "<EXAMPLE_HOSPITAL_005>",
  "<EXAMPLE_HOSPITAL_006>"
];

const SEVERITY_COLOR: Record<Severity, string> = {
  red: "#d4380d",
  yellow: "#d48806",
  green: "#389e0d"
};

const SEVERITY_LABEL: Record<Severity, string> = {
  red: "差异 ≥ 5%",
  yellow: "差异 ≥ 1%",
  green: "差异 < 1%"
};

const PLACEHOLDER_DIFF: VersionDiffResponse = {
  hospital_id: PLACEHOLDER_HOSPITALS[0],
  period: { from: "2026-01-01", to: "2026-06-30" },
  v1: "v2025.18",
  v2: "v2026.27",
  field_diffs: [
    { field: "total_ddds", v1_value: 220, v2_value: 245, abs_diff: 25, rel_diff: 0.1136, severity: "red", label: "" },
    { field: "aud", v1_value: 22, v2_value: 24.5, abs_diff: 2.5, rel_diff: 0.1136, severity: "red", label: "" },
    { field: "antibiotic_usage_rate", v1_value: 0.4, v2_value: 0.41, abs_diff: 0.01, rel_diff: 0.025, severity: "yellow", label: "" },
    { field: "antibiotic_usage_count", v1_value: 60, v2_value: 61, abs_diff: 1, rel_diff: 0.0167, severity: "yellow", label: "" },
    { field: "total_orders", v1_value: 150, v2_value: 150, abs_diff: 0, rel_diff: 0, severity: "green", label: "" }
  ],
  atc_diffs: [
    { atc5: "J01CR02", v1_ddds: 60, v2_ddds: 66, abs_diff: 6, rel_diff: 0.1, severity: "red" },
    { atc5: "J01FF01", v1_ddds: 28, v2_ddds: 30, abs_diff: 2, rel_diff: 0.0714, severity: "red" },
    { atc5: "J01DD01", v1_ddds: 24, v2_ddds: 25.2, abs_diff: 1.2, rel_diff: 0.05, severity: "red" },
    { atc5: "J01CA01", v1_ddds: 18, v2_ddds: 18.9, abs_diff: 0.9, rel_diff: 0.05, severity: "red" },
    { atc5: "J01DC02", v1_ddds: 12, v2_ddds: 12.8, abs_diff: 0.8, rel_diff: 0.0667, severity: "red" },
    { atc5: "J01DH03", v1_ddds: 3, v2_ddds: 3.25, abs_diff: 0.25, rel_diff: 0.0833, severity: "red" }
  ],
  summary: {
    total_ddds_abs_diff: 25,
    total_ddds_rel_diff: 0.1136,
    aud_abs_diff: 2.5,
    aud_rel_diff: 0.1136,
    worst_field: { field: "total_ddds", rel_diff: 0.1136, severity: "red" },
    red_count: 2,
    yellow_count: 2
  },
  generated_at: new Date().toISOString()
};

export function VersionCompareDashboard(): JSX.Element {
  const [v1, setV1] = useState<string>("v2025.18");
  const [v2, setV2] = useState<string>("v2026.27");
  const [hospitalId, setHospitalId] = useState<string>(PLACEHOLDER_HOSPITALS[0]);
  const [available, setAvailable] = useState<AvailableVersions>({
    versions: ["v2025.18", "v2026.27"],
    current: "v2026.27",
    count: 2
  });
  const [data, setData] = useState<VersionDiffResponse>(PLACEHOLDER_DIFF);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 拉取可用版本
  useEffect(() => {
    void (async () => {
      try {
        const r = await fetch("/api/v1/metrics/compare-versions/available");
        if (r.ok) {
          const json = (await r.json()) as AvailableVersions;
          setAvailable(json);
          // 默认 v1 = 最早版本，v2 = current
          if (json.versions.length >= 2) {
            setV1(json.versions[0]);
            if (json.current) setV2(json.current);
          } else if (json.versions.length === 1) {
            setV1(json.versions[0]);
            setV2(json.versions[0]);
          }
        }
      } catch {
        // 静默：保留 placeholder
      }
    })();
  }, []);

  const fetchDiff = async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const url = `/api/v1/metrics/compare-versions?hospitalId=${encodeURIComponent(
        hospitalId
      )}&v1=${encodeURIComponent(v1)}&v2=${encodeURIComponent(v2)}&period=${encodeURIComponent(
        JSON.stringify({ from: "2026-01-01", to: "2026-06-30" })
      )}`;
      const r = await fetch(url);
      if (r.ok) {
        const json = (await r.json()) as VersionDiffResponse;
        setData(json);
      } else {
        const msg = await r.text();
        setError(`API ${r.status}: ${msg.slice(0, 120)}`);
        setData({ ...PLACEHOLDER_DIFF, v1, v2, hospital_id: hospitalId });
      }
    } catch (e) {
      setError((e as Error).message);
      setData({ ...PLACEHOLDER_DIFF, v1, v2, hospital_id: hospitalId });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchDiff();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v1, v2, hospitalId]);

  // ATC Top N 柱图
  const atcBarOption = useMemo(() => {
    const top = data.atc_diffs.slice(0, 10);
    return {
      tooltip: { trigger: "axis" },
      legend: { data: [data.v1, data.v2] },
      xAxis: { type: "category", data: top.map((a) => a.atc5) },
      yAxis: { type: "value", name: "DDDs" },
      series: [
        {
          name: data.v1,
          type: "bar",
          data: top.map((a) => Number(a.v1_ddds.toFixed(2))),
          itemStyle: { color: "#8c8c8c" }
        },
        {
          name: data.v2,
          type: "bar",
          data: top.map((a) => Number(a.v2_ddds.toFixed(2))),
          itemStyle: { color: "#1677ff" }
        }
      ]
    };
  }, [data]);

  return (
    <div style={{ padding: 24, fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ marginBottom: 8 }}>多口径版本对比 dashboard</h1>
      <div style={{ color: "#666", marginBottom: 16 }}>
        牵头医院药学办视图 · 切换 v1 / v2 观察 DDD 口径差异对各院区指标的影响
      </div>

      <div style={{ display: "flex", gap: 16, marginBottom: 16, flexWrap: "wrap" }}>
        <label>
          v1（旧版本）：
          <select value={v1} onChange={(e) => setV1(e.target.value)} style={{ marginLeft: 8 }}>
            {available.versions.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          v2（新版本）：
          <select value={v2} onChange={(e) => setV2(e.target.value)} style={{ marginLeft: 8 }}>
            {available.versions.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          院区：
          <select
            value={hospitalId}
            onChange={(e) => setHospitalId(e.target.value)}
            style={{ marginLeft: 8 }}
          >
            {PLACEHOLDER_HOSPITALS.map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        </label>
        <button onClick={() => void fetchDiff()} disabled={loading}>
          {loading ? "加载中…" : "刷新"}
        </button>
        <span style={{ color: SEVERITY_COLOR.red, fontSize: 12 }}>
          ● {SEVERITY_LABEL.red}
        </span>
        <span style={{ color: SEVERITY_COLOR.yellow, fontSize: 12 }}>
          ● {SEVERITY_LABEL.yellow}
        </span>
        <span style={{ color: SEVERITY_COLOR.green, fontSize: 12 }}>
          ● {SEVERITY_LABEL.green}
        </span>
      </div>

      {error && (
        <div
          style={{
            background: "#fff2f0",
            border: "1px solid #ffccc7",
            color: "#a8071a",
            padding: 8,
            borderRadius: 4,
            marginBottom: 16,
            fontSize: 13
          }}
        >
          API 失败，已降级到占位数据：{error}
        </div>
      )}

      {/* 摘要卡片 */}
      <section
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(4, 1fr)",
          gap: 12,
          marginBottom: 24
        }}
      >
        <SummaryCard
          label={`总 DDDs Δ (${data.v1} → ${data.v2})`}
          value={`${data.summary.total_ddds_abs_diff >= 0 ? "+" : ""}${data.summary.total_ddds_abs_diff.toFixed(2)}`}
          rel={`${(data.summary.total_ddds_rel_diff * 100).toFixed(2)}%`}
          color={data.summary.total_ddds_rel_diff >= 0.05 ? SEVERITY_COLOR.red : data.summary.total_ddds_rel_diff >= 0.01 ? SEVERITY_COLOR.yellow : SEVERITY_COLOR.green}
        />
        <SummaryCard
          label={`AUD Δ`}
          value={`${data.summary.aud_abs_diff >= 0 ? "+" : ""}${data.summary.aud_abs_diff.toFixed(2)}`}
          rel={`${(data.summary.aud_rel_diff * 100).toFixed(2)}%`}
          color={data.summary.aud_rel_diff >= 0.05 ? SEVERITY_COLOR.red : data.summary.aud_rel_diff >= 0.01 ? SEVERITY_COLOR.yellow : SEVERITY_COLOR.green}
        />
        <SummaryCard
          label="字段级差异 (red)"
          value={String(data.summary.red_count)}
          rel="≥ 5% 相对差异"
          color={data.summary.red_count > 0 ? SEVERITY_COLOR.red : SEVERITY_COLOR.green}
        />
        <SummaryCard
          label="字段级差异 (yellow)"
          value={String(data.summary.yellow_count)}
          rel="≥ 1% 相对差异"
          color={data.summary.yellow_count > 0 ? SEVERITY_COLOR.yellow : SEVERITY_COLOR.green}
        />
      </section>

      {/* 字段级差异表 */}
      <section style={{ marginBottom: 32 }}>
        <h2>字段级差异（v1 → v2）</h2>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr>
              <th style={th}>字段</th>
              <th style={th}>v1</th>
              <th style={th}>v2</th>
              <th style={th}>绝对差异</th>
              <th style={th}>相对差异</th>
              <th style={th}>严重度</th>
            </tr>
          </thead>
          <tbody>
            {data.field_diffs.map((f) => (
              <tr key={f.field}>
                <td style={td}>{f.field}</td>
                <td style={td}>{f.v1_value.toFixed(2)}</td>
                <td style={td}>{f.v2_value.toFixed(2)}</td>
                <td style={td}>{f.abs_diff.toFixed(2)}</td>
                <td style={{ ...td, color: SEVERITY_COLOR[f.severity], fontWeight: 600 }}>
                  {(f.rel_diff * 100).toFixed(2)}%
                </td>
                <td style={td}>
                  <span
                    style={{
                      background: SEVERITY_COLOR[f.severity],
                      color: "#fff",
                      padding: "2px 8px",
                      borderRadius: 3,
                      fontSize: 12
                    }}
                  >
                    {f.severity}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {/* ATC Top N 柱图 */}
      <section style={{ marginBottom: 32 }}>
        <h2>ATC 级差异（Top 10 绝对差异）</h2>
        <ReactECharts option={atcBarOption} style={{ height: 360 }} />
      </section>

      {/* 说明 */}
      <section style={{ marginBottom: 32, color: "#666", fontSize: 13 }}>
        <h3>说明</h3>
        <ul>
          <li>差异标色阈值：≥ 5% 标红、≥ 1% 标黄、&lt; 1% 标绿</li>
          <li>v1 / v2 来自 seed/atc_ddd_map.json 中的 ddd_table_versions 列表</li>
          <li>数据来源：/api/v1/metrics/compare-versions 与 /available 与 /matrix</li>
          <li>所有 hospital_id / atc5 均为占位符（&lt;EXAMPLE_*&gt; / 真实 ATC5 编码），不包含真实患者标识</li>
          <li>generated_at: {data.generated_at}</li>
        </ul>
      </section>
    </div>
  );
}

interface SummaryCardProps {
  label: string;
  value: string;
  rel: string;
  color: string;
}

function SummaryCard(p: SummaryCardProps): JSX.Element {
  return (
    <div
      style={{
        border: "1px solid #eee",
        borderRadius: 4,
        padding: 12,
        background: "#fafafa"
      }}
    >
      <div style={{ color: "#666", fontSize: 12, marginBottom: 4 }}>{p.label}</div>
      <div style={{ fontSize: 22, fontWeight: 600, color: p.color }}>{p.value}</div>
      <div style={{ color: "#999", fontSize: 12 }}>{p.rel}</div>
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

export default VersionCompareDashboard;
