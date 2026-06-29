/**
 * M6 · DDD 计算引擎
 *
 * 抗菌药使用强度（AUD, Antibiotic Use Density）：
 *   AUD = DDDs / (100 patient-days)
 *
 * DDDs = Σ (count × grams_per_unit_day / ddd_value)
 *
 * 数据来源：seed/atc_ddd_map.json（多口径版本）。
 *
 * 本模块对外暴露两个入口：
 *  - loadDddMap(seedDir) → DddTableFile（多口径版本完整表）
 *  - loadDddMap(seedDir, version) → Map<ATC5, DddRecord>（单口径索引）
 *  - computeDDD(atc5, count, version) → 单 ATC DDDs
 *  - computeAUD(events, patient_days, version) → { ddds, aud, by_atc }
 *  - computeAUDByPeriod(events, period, version) → period 模式下自动从 member 清单取 patient_days
 */

import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

export type DddTableVersion = string; // e.g. "v2026.27"
export type Tier = "non_restricted" | "restricted" | "special";

export interface DddRecord {
  atc5: string;
  generic_name_placeholder: string;
  tier: Tier;
  ddd_value: number;
  ddd_unit: string;
  grams_per_unit_day: number;
}

export interface DddTableFile {
  _doc: string;
  ddd_table_versions: DddTableVersion[];
  current_version: DddTableVersion;
  maps: Record<DddTableVersion, { _note: string; records: DddRecord[] }>;
}

export class DddLoadError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "DddLoadError";
  }
}

export class DddUnknownVersionError extends Error {
  constructor(public readonly version: string) {
    super(`Unknown DDD table version: ${version}`);
    this.name = "DddUnknownVersionError";
  }
}

export class DddUnknownAtcError extends Error {
  constructor(public readonly atc5: string, public readonly version: DddTableVersion) {
    super(`Unknown ATC5 ${atc5} in DDD table ${version}`);
    this.name = "DddUnknownAtcError";
  }
}

/** 内置 minimal DDD map —— seed 加载失败兜底（演示场景，DDD=4.0 / gpd=6.0） */
const MINIMAL_DDD_MAP: Record<DddTableVersion, DddRecord[]> = {
  "v2025.18": [
    {
      atc5: "J01DB01",
      generic_name_placeholder: "<FALLBACK_ATC>",
      tier: "non_restricted",
      ddd_value: 4.0,
      ddd_unit: "g",
      grams_per_unit_day: 6.0
    }
  ],
  "v2026.27": [
    {
      atc5: "J01DB01",
      generic_name_placeholder: "<FALLBACK_ATC>",
      tier: "non_restricted",
      ddd_value: 4.0,
      ddd_unit: "g",
      grams_per_unit_day: 6.0
    }
  ]
};

function buildFallback(): DddTableFile {
  return {
    _doc: "FALLBACK minimal DDD map",
    ddd_table_versions: Object.keys(MINIMAL_DDD_MAP),
    current_version: "v2026.27",
    maps: {
      "v2025.18": { _note: "fallback", records: MINIMAL_DDD_MAP["v2025.18"] },
      "v2026.27": { _note: "fallback", records: MINIMAL_DDD_MAP["v2026.27"] }
    }
  };
}

let _cached: { mtime: number; table: DddTableFile } | null = null;
let _warnings: string[] = [];

/** 清空缓存（测试用） */
export function clearDddCache(): void {
  _cached = null;
  _warnings = [];
}

/** 获取 loadDddMap 期间的告警（兜底记录） */
export function getDddLoadWarnings(): string[] {
  return [..._warnings];
}

/**
 * 从 seedDir 加载 DDD 表（带缓存与告警）。
 * 加载失败返回 minimal fallback 并 push warning。
 */
export function loadDddMap(seedDir: string): DddTableFile;
export function loadDddMap(seedDir: string, version: DddTableVersion): Map<string, DddRecord>;
export function loadDddMap(seedDir: string, version?: DddTableVersion): DddTableFile | Map<string, DddRecord> {
  const filePath = resolve(seedDir, "atc_ddd_map.json");
  let table: DddTableFile;
  try {
    const stat = statSync(filePath);
    if (_cached && _cached.mtime === stat.mtimeMs) {
      table = _cached.table;
    } else {
      const raw = readFileSync(filePath, "utf-8");
      const parsed = JSON.parse(raw) as DddTableFile;
      if (!parsed.maps || typeof parsed.maps !== "object") {
        throw new Error("DDD table missing 'maps' field");
      }
      _cached = { mtime: stat.mtimeMs, table: parsed };
      table = parsed;
    }
  } catch (err) {
    const warnMsg = `loadDddMap failed for ${filePath}: ${(err as Error).message}; falling back to minimal map`;
    if (!_warnings.includes(warnMsg)) {
      _warnings.push(warnMsg);
    }
    table = buildFallback();
  }
  if (version) {
    return indexDddMap(table, version);
  }
  return table;
}

/** 列出某版本下全部 ATC5 → DddRecord 索引 */
export function indexDddMap(table: DddTableFile, version: DddTableVersion): Map<string, DddRecord> {
  const entry = table.maps[version];
  if (!entry) throw new DddUnknownVersionError(version);
  return new Map(entry.records.map((r) => [r.atc5, r]));
}

/**
 * 计算单 ATC5 的 DDDs（DDDs = count × grams_per_unit_day / ddd_value）。
 *
 * - atc5 不存在 → throw DddUnknownAtcError
 * - version 不存在 → throw DddUnknownVersionError
 */
export function computeDDD(
  atc5: string,
  count: number,
  dddTableVersion: DddTableVersion,
  seedDir?: string
): number {
  if (count < 0) {
    throw new RangeError(`count must be >= 0 (got ${count})`);
  }
  const table = loadDddMap(seedDir ?? resolve(process.cwd(), "..", "..", "seed"));
  const idx = indexDddMap(table, dddTableVersion);
  const rec = idx.get(atc5);
  if (!rec) throw new DddUnknownAtcError(atc5, dddTableVersion);
  if (rec.ddd_value <= 0) {
    throw new RangeError(`ddd_value must be > 0 (atc=${atc5}, version=${dddTableVersion})`);
  }
  return (count * rec.grams_per_unit_day) / rec.ddd_value;
}

/** 事件输入（agent → 中心 audit 链归并后的统一结构） */
export interface AntibioticOrderEvent {
  order_pseudo_id: string;
  atc5: string;
  count: number; // 用药总剂量（克或单位）
  hospital_id: string;
  order_ts: string; // ISO datetime
  tier?: Tier;
}

export interface ComputeAUDResult {
  ddds: number;
  aud: number;
  by_atc: Record<string, number>;
  /** 命中 DDD 表的事件数；用于审计回写 */
  matched_events: number;
  /** 未映射 ATC 跳过的事件数（不阻断聚合） */
  skipped_events: number;
}

/** 简单期间类型（与 metrics.ts 一致，type-only 不引入循环依赖） */
export interface MetricsPeriodLike {
  from: string;
  to: string;
}

/**
 * 计算抗菌药使用强度（AUD, DDDs / 100 patient-days）。
 *
 * patient_days 由外部参数提供；这里不假定每事件 = 1 patient-day。
 */
export function computeAUD(
  events: AntibioticOrderEvent[],
  patient_days: number,
  dddTableVersion: DddTableVersion,
  seedDir?: string
): ComputeAUDResult {
  if (patient_days <= 0) {
    throw new RangeError(`patient_days must be > 0 (got ${patient_days})`);
  }
  const table = loadDddMap(seedDir ?? resolve(process.cwd(), "..", "..", "seed"));
  const idx = indexDddMap(table, dddTableVersion);
  const byAtc: Record<string, number> = {};
  let total = 0;
  let matched = 0;
  let skipped = 0;
  for (const ev of events) {
    const rec = idx.get(ev.atc5);
    if (!rec) {
      skipped += 1;
      continue;
    }
    const ddds = (ev.count * rec.grams_per_unit_day) / rec.ddd_value;
    byAtc[ev.atc5] = (byAtc[ev.atc5] ?? 0) + ddds;
    total += ddds;
    matched += 1;
  }
  return {
    ddds: total,
    aud: (total / patient_days) * 100,
    by_atc: byAtc,
    matched_events: matched,
    skipped_events: skipped
  };
}

/**
 * period 模式：根据 from/to 过滤事件，再算 AUD。
 * 默认 patient_days=1000（演示期）。如需读 member 配置请在 metrics.ts 中再行包装。
 */
export function computeAUDByPeriod(
  events: AntibioticOrderEvent[],
  period: MetricsPeriodLike,
  dddTableVersion: DddTableVersion,
  patient_days: number = 1000,
  seedDir?: string
): ComputeAUDResult {
  const filtered = events.filter(
    (e) => e.order_ts >= period.from && e.order_ts <= period.to
  );
  return computeAUD(filtered, patient_days, dddTableVersion, seedDir);
}

/**
 * 多口径对比：同 count + atc5 在 v1 / v2 下产生的 DDDs 差异。
 * 返回 abs_diff / rel_diff，便于前端差异高亮（>5% 标红 / >1% 标黄）。
 */
export function diffDddAcrossVersions(
  atc5: string,
  count: number,
  v1: DddTableVersion,
  v2: DddTableVersion,
  seedDir?: string
): { v1_ddds: number; v2_ddds: number; abs_diff: number; rel_diff: number } {
  const d1 = computeDDD(atc5, count, v1, seedDir);
  const d2 = computeDDD(atc5, count, v2, seedDir);
  const abs_diff = d2 - d1;
  const rel_diff = d1 === 0 ? 0 : abs_diff / d1;
  return { v1_ddds: d1, v2_ddds: d2, abs_diff, rel_diff };
}