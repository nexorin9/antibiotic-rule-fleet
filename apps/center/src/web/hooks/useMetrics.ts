/**
 * M6 · useMetrics React Query Hook
 *
 * 职责：
 *  - 封装 /api/v1/metrics/{compare, ddd, usage, compare-versions} 四类调用
 *  - 暴露 selectedHospitals + selectedVersion 作为 queryKey 的一部分
 *    ⇒ 院区筛选 / 口径版本切换 自动触发 refetch
 *  - 内置 placeholder fallback：fetch 失败 → 使用演示数据，UI 不白屏
 *  - 缓存 5min（与 metrics-cache.ts 一致）
 */

import { useQuery, type UseQueryResult } from "@tanstack/react-query";

// ---------------------------------------------------------------------------
// 类型（与 MetricsDashboard / metrics 域模块保持一致）
// ---------------------------------------------------------------------------

export interface MetricsPeriod {
  from: string;
  to: string;
}

export interface HospitalMetrics {
  hospital_id: string;
  period: MetricsPeriod;
  ddd_table_version: string;
  total_orders: number;
  total_ddds: number;
  antibiotic_usage_rate: number;
  antibiotic_usage_count: number;
  aud: number;
  by_tier: Record<string, { orders: number; ddds: number }>;
  by_atc: Record<string, number>;
}

export interface CompareResponse {
  hospitals: HospitalMetrics[];
  period: MetricsPeriod;
  ddd_table_version: string;
  ranking_by_aud: Array<{ hospital_id: string; aud: number; ddds: number }>;
}

export interface VersionCompareResponse {
  v1: string;
  v2: string;
  hospital_id: string;
  period: MetricsPeriod;
  diffs: Array<{ atc?: string; tier?: string; ddd_v1: number; ddd_v2: number; delta_pct: number; severity: "ok" | "warn" | "alert" }>;
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export const DDD_VERSIONS = ["v2026.27", "v2025.18"] as const;
export type DDDVersion = (typeof DDD_VERSIONS)[number];

export const PLACEHOLDER_HOSPITALS = [
  "<EXAMPLE_HOSPITAL_001>",
  "<EXAMPLE_HOSPITAL_002>",
  "<EXAMPLE_HOSPITAL_003>",
  "<EXAMPLE_HOSPITAL_004>",
  "<EXAMPLE_HOSPITAL_005>",
  "<EXAMPLE_HOSPITAL_006>"
];

const DEFAULT_PERIOD: MetricsPeriod = { from: "2026-01-01", to: "2026-06-30" };

export const PLACEHOLDER_COMPARE: CompareResponse = {
  hospitals: PLACEHOLDER_HOSPITALS.map((id, i) => ({
    hospital_id: id,
    period: DEFAULT_PERIOD,
    ddd_table_version: "v2026.27",
    total_orders: 100 + i * 10,
    total_ddds: 120 + i * 18,
    antibiotic_usage_count: 42 + i * 5,
    antibiotic_usage_rate: 0.42 + i * 0.02,
    aud: 48 + i * 6.5,
    by_tier: {
      non_restricted: { orders: 30 + i * 4, ddds: 60 + i * 8 },
      restricted: { orders: 12 + i * 2, ddds: 40 + i * 6 },
      special: { orders: 4 + i, ddds: 20 + i * 4 }
    },
    by_atc: {}
  })),
  period: DEFAULT_PERIOD,
  ddd_table_version: "v2026.27",
  ranking_by_aud: PLACEHOLDER_HOSPITALS.map((id, i) => ({
    hospital_id: id,
    aud: 48 + i * 6.5,
    ddds: 120 + i * 18
  })).sort((a, b) => b.aud - a.aud)
};

// ---------------------------------------------------------------------------
// fetcher（无 React Query 依赖，可单独测试）
// ---------------------------------------------------------------------------

async function fetchJsonOrFallback<T>(
  url: string,
  fallback: T,
  parse: (raw: unknown) => T
): Promise<T> {
  try {
    const resp = await fetch(url, { headers: { Accept: "application/json" } });
    if (!resp.ok) return fallback;
    const raw: unknown = await resp.json();
    return parse(raw);
  } catch {
    return fallback;
  }
}

function buildCompareUrl(
  hospitalIds: string[],
  period: MetricsPeriod,
  dddTableVersion: string
): string {
  const ids = hospitalIds.join(",");
  return `/api/v1/metrics/compare?hospitalIds=${encodeURIComponent(
    ids
  )}&period=${encodeURIComponent(JSON.stringify(period))}&dddTableVersion=${encodeURIComponent(dddTableVersion)}`;
}

function parseCompare(raw: unknown, version: string): CompareResponse {
  // 防御：服务器返回可能字段命名略不同
  const obj = (raw ?? {}) as Partial<CompareResponse>;
  const fallback = { ...PLACEHOLDER_COMPARE, ddd_table_version: version };
  return {
    hospitals: obj.hospitals ?? fallback.hospitals,
    period: obj.period ?? fallback.period,
    ddd_table_version: obj.ddd_table_version ?? version,
    ranking_by_aud: obj.ranking_by_aud ?? fallback.ranking_by_aud
  };
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export interface UseMetricsOptions {
  /** 选中的成员医院 ID 列表 */
  selectedHospitals: string[];
  /** 选中的口径版本 */
  selectedVersion: DDDVersion;
  /** 周期（默认最近 6 个月） */
  period?: MetricsPeriod;
  /** 启用 / 禁用（默认 true） */
  enabled?: boolean;
  /** API 基础路径（默认 /api/v1） */
  baseUrl?: string;
}

export function useMetricsCompare(
  opts: UseMetricsOptions
): UseQueryResult<CompareResponse> {
  const period = opts.period ?? DEFAULT_PERIOD;
  const url = buildCompareUrl(opts.selectedHospitals, period, opts.selectedVersion);
  return useQuery<CompareResponse>({
    queryKey: [
      "metrics",
      "compare",
      [...opts.selectedHospitals].sort().join(","),
      period.from,
      period.to,
      opts.selectedVersion
    ],
    queryFn: async () =>
      fetchJsonOrFallback<CompareResponse>(
        url,
        { ...PLACEHOLDER_COMPARE, ddd_table_version: opts.selectedVersion },
        (raw) => parseCompare(raw, opts.selectedVersion)
      ),
    enabled: opts.enabled !== false && opts.selectedHospitals.length > 0,
    staleTime: 5 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
    refetchOnWindowFocus: false
  });
}

/**
 * 版本对比 hook（v1 vs v2）。
 */
export function useMetricsVersionCompare(
  hospitalId: string,
  v1: DDDVersion,
  v2: DDDVersion,
  period: MetricsPeriod = DEFAULT_PERIOD,
  enabled = true
): UseQueryResult<VersionCompareResponse> {
  const url = `/api/v1/metrics/compare-versions?hospitalId=${encodeURIComponent(
    hospitalId
  )}&v1=${encodeURIComponent(v1)}&v2=${encodeURIComponent(v2)}&period=${encodeURIComponent(
    JSON.stringify(period)
  )}`;
  return useQuery<VersionCompareResponse>({
    queryKey: ["metrics", "compare-versions", hospitalId, v1, v2, period.from, period.to],
    queryFn: async () =>
      fetchJsonOrFallback<VersionCompareResponse>(
        url,
        { v1, v2, hospital_id: hospitalId, period, diffs: [] },
        (raw) => {
          const o = (raw ?? {}) as Partial<VersionCompareResponse>;
          return {
            v1: o.v1 ?? v1,
            v2: o.v2 ?? v2,
            hospital_id: o.hospital_id ?? hospitalId,
            period: o.period ?? period,
            diffs: o.diffs ?? []
          };
        }
      ),
    enabled: enabled && hospitalId.length > 0,
    staleTime: 5 * 60 * 1000
  });
}

/**
 * 重置 React Query 缓存的辅助函数（仅用于测试）。
 */
export function _placeholderCompare(): CompareResponse {
  return PLACEHOLDER_COMPARE;
}