/**
 * M6 · 指标聚合
 *
 * 负责：DDD 聚合 / 使用率 / 抗菌药使用强度（AUD）/ 多院区对比。
 * 数据来源：execution_event（agent flush 至中心）+ member_hospital 配置。
 */

import {
  type AntibioticOrderEvent,
  computeAUD,
  loadDddMap,
  indexDddMap
} from "./ddd.js";
import {
  buildMetricsCacheKey,
  getMetricsCache,
  _resetMetricsCache as _resetCacheModule
} from "./metrics-cache.js";

export { buildMetricsCacheKey, getMetricsCache, _resetMetricsCache } from "./metrics-cache.js";

export interface MetricsPeriod {
  from: string; // ISO date
  to: string; // ISO date
}

export interface MetricsAggregate {
  hospital_id: string;
  period: MetricsPeriod;
  ddd_table_version: string;
  total_orders: number;
  total_ddds: number;
  antibiotic_usage_rate: number; // 用药医嘱 / 总医嘱
  antibiotic_usage_count: number; // 用药医嘱数（分子）
  aud: number; // DDDs / 100 patient-days
  by_tier: Record<string, { orders: number; ddds: number }>;
  by_atc: Record<string, number>;
}

export interface MemberHospital {
  hospital_id: string;
  name_placeholder: string;
  adapter_type: string;
  patient_days_per_period?: number; // 演示期默认 1000
}

let _memberHospitalCache: { mtime: number; list: MemberHospital[] } | null = null;

/** 加载成员医院清单（带缓存） */
export function loadMemberHospitals(seedDir: string): MemberHospital[] {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const filePath = path.resolve(seedDir, "member_hospitals.json");
  try {
    const stat = fs.statSync(filePath);
    if (_memberHospitalCache && _memberHospitalCache.mtime === stat.mtimeMs) {
      return _memberHospitalCache.list;
    }
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw) as { hospitals?: MemberHospital[] } | MemberHospital[];
    const list: MemberHospital[] = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.hospitals)
        ? parsed.hospitals
        : [];
    _memberHospitalCache = { mtime: stat.mtimeMs, list };
    return list;
  } catch {
    return [];
  }
}

/** 简单 in-memory metrics cache（TTL 5min，委托给 metrics-cache 单例） */
function cacheKey(hospitalId: string, period: MetricsPeriod, version: string): string {
  return buildMetricsCacheKey(hospitalId, period, version);
}

export function clearMetricsCache(): void {
  getMetricsCache().clear();
  _memberHospitalCache = null;
}

/** 测试钩子：直接重置 metrics-cache 单例 */
export function _resetMetricsCacheSingleton(): void {
  _resetCacheModule();
}

/** 暴露缓存统计（监控 / 调试用） */
export function getMetricsCacheStats(): { size: number; keys: string[] } {
  const c = getMetricsCache();
  return { size: c.size(), keys: c.keys() };
}

/**
 * 计算单院区 metrics。
 *
 * - 注入 events（外部数据源）
 * - 调用 computeAUD 算 DDDs + AUD
 * - 按 tier / atc 聚合
 *
 * patient_days 优先从 member config 取，否则默认 1000（演示值）。
 */
export function aggregateMetrics(
  hospitalId: string,
  period: MetricsPeriod,
  dddTableVersion: string,
  events: AntibioticOrderEvent[],
  seedDir?: string,
  patientDaysOverride?: number,
  totalOrdersOverride?: number
): MetricsAggregate {
  const dir = seedDir ?? require("node:path").resolve(process.cwd(), "..", "..", "seed");
  const cache = getMetricsCache();
  const cached = cache.get(cacheKey(hospitalId, period, dddTableVersion)) as
    | MetricsAggregate
    | undefined;
  if (cached) {
    return cached;
  }

  const members = loadMemberHospitals(dir);
  const member = members.find((m) => m.hospital_id === hospitalId);
  const patient_days = patientDaysOverride ?? member?.patient_days_per_period ?? 1000;

  const hospitalEvents = events.filter(
    (e) =>
      e.hospital_id === hospitalId &&
      e.order_ts >= period.from &&
      e.order_ts <= period.to
  );

  const aud = computeAUD(hospitalEvents, patient_days, dddTableVersion, dir);

  // 按 tier 聚合
  const table = loadDddMap(dir);
  const idx = indexDddMap(table, dddTableVersion);
  const byTier: Record<string, { orders: number; ddds: number }> = {
    non_restricted: { orders: 0, ddds: 0 },
    restricted: { orders: 0, ddds: 0 },
    special: { orders: 0, ddds: 0 }
  };
  for (const ev of hospitalEvents) {
    const rec = idx.get(ev.atc5);
    const tier = ev.tier ?? rec?.tier ?? "non_restricted";
    const ddds = aud.by_atc[ev.atc5] ?? 0;
    if (!byTier[tier]) byTier[tier] = { orders: 0, ddds: 0 };
    byTier[tier].orders += 1;
    byTier[tier].ddds += ddds;
  }

  const antibiotic_orders = hospitalEvents.length;
  const total_orders = totalOrdersOverride ?? Math.max(antibiotic_orders * 4, antibiotic_orders);
  const usage_rate = total_orders > 0 ? antibiotic_orders / total_orders : 0;

  const result: MetricsAggregate = {
    hospital_id: hospitalId,
    period,
    ddd_table_version: dddTableVersion,
    total_orders,
    total_ddds: aud.ddds,
    antibiotic_usage_rate: usage_rate,
    antibiotic_usage_count: antibiotic_orders,
    aud: aud.aud,
    by_tier: byTier,
    by_atc: aud.by_atc
  };

  cache.set(cacheKey(hospitalId, period, dddTableVersion), result, 5 * 60 * 1000);
  return result;
}

export interface CompareMetrics {
  hospitals: MetricsAggregate[];
  period: MetricsPeriod;
  ddd_table_version: string;
  /** 排序键：按 AUD 降序 */
  ranking_by_aud: { hospital_id: string; aud: number; ddds: number }[];
}

/** 多院区对比查询 */
export function aggregateCompare(
  hospitalIds: string[],
  period: MetricsPeriod,
  dddTableVersion: string,
  events: AntibioticOrderEvent[],
  seedDir?: string
): CompareMetrics {
  const list = hospitalIds.map((id) =>
    aggregateMetrics(id, period, dddTableVersion, events, seedDir)
  );
  const ranking = list
    .map((m) => ({ hospital_id: m.hospital_id, aud: m.aud, ddds: m.total_ddds }))
    .sort((a, b) => b.aud - a.aud);
  return {
    hospitals: list,
    period,
    ddd_table_version: dddTableVersion,
    ranking_by_aud: ranking
  };
}

/**
 * 多院区对比的扁平 List[Metrics] 形式（任务书签名）。
 *
 * 与 aggregateCompare 的差异：
 *   - 不附带 ranking_by_aud / period / ddd_table_version 包装
 *   - 重复 hospital_id 去重
 *   - 主要服务于 dashboard 数据流（React Query 消费 List[Metrics]）
 */
export function aggregateCompareList(
  hospitalIds: string[],
  period: MetricsPeriod,
  dddTableVersion: string,
  events: AntibioticOrderEvent[],
  seedDir?: string
): MetricsAggregate[] {
  const unique = [...new Set(hospitalIds.filter(Boolean))];
  return unique.map((id) =>
    aggregateMetrics(id, period, dddTableVersion, events, seedDir)
  );
}