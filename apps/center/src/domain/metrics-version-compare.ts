/**
 * M6 · 多口径版本对比（Task #36）
 *
 * 负责：
 *  - compareVersions(v1, v2, hospitalId) → VersionDiff
 *    同院区在两个 DDD 口径下的指标对比（DDDs / AUD / 使用率 / by_atc 等）
 *  - detectDiff(m1, m2, opts) → 字段级差异列表
 *    相对差异 > 5% 标 red / > 1% 标 yellow，否则 green
 *  - listAvailableVersions(seedDir) → 全部 DDD 表版本（用于版本切换器）
 *  - compareAcrossHospitals(period, v1, v2) → 多院区 × 多版本矩阵
 *
 * 设计：
 *  - 内部调用 aggregateMetrics(...)：避免与 metrics.ts 计算逻辑重复
 *  - 差异标色按"字段级"输出，便于前端逐字段高亮
 *  - 反拟真纪律：所有 hospital_id / period 占位，禁止真实住院号 / 批号
 */

import { resolve } from "node:path";
import {
  aggregateMetrics,
  type MetricsAggregate,
  type MetricsPeriod
} from "./metrics.js";
import {
  loadDddMap,
  type AntibioticOrderEvent
} from "./ddd.js";

export type { MetricsPeriod } from "./metrics.js";

// ---------------------------------------------------------------------------
// 数据契约
// ---------------------------------------------------------------------------

export type DiffSeverity = "red" | "yellow" | "green";

/** 单字段差异 */
export interface FieldDiff {
  field: string;
  v1_value: number;
  v2_value: number;
  abs_diff: number;
  rel_diff: number; // (v2 - v1) / v1；v1=0 → 0
  severity: DiffSeverity;
  /** 高亮文案，便于 dashboard 直接渲染 */
  label: string;
}

/** 单 ATC 的口径差异（by_atc 字段展开） */
export interface AtcDiff {
  atc5: string;
  v1_ddds: number;
  v2_ddds: number;
  abs_diff: number;
  rel_diff: number;
  severity: DiffSeverity;
}

/** 同院区两版本完整对比 */
export interface VersionDiff {
  hospital_id: string;
  period: MetricsPeriod;
  v1: string;
  v2: string;
  v1_metrics: MetricsAggregate;
  v2_metrics: MetricsAggregate;
  /** 字段级差异（顶层指标） */
  field_diffs: FieldDiff[];
  /** ATC 级别差异（by_atc 展开） */
  atc_diffs: AtcDiff[];
  /** 总体差异摘要（v2 - v1 DDDs 总和） */
  summary: {
    total_ddds_abs_diff: number;
    total_ddds_rel_diff: number;
    aud_abs_diff: number;
    aud_rel_diff: number;
    worst_field: { field: string; rel_diff: number; severity: DiffSeverity } | null;
    red_count: number;
    yellow_count: number;
  };
  generated_at: string; // ISO datetime
}

/** 多院区 × 多版本对比 */
export interface HospitalVersionMatrix {
  period: MetricsPeriod;
  versions: string[];
  hospitals: {
    hospital_id: string;
    /** per-version AUD 列表（与 versions 对齐） */
    aud_by_version: number[];
    total_ddds_by_version: number[];
    /** 跨版本最大相对差异 */
    max_rel_diff: number;
  }[];
  generated_at: string;
}

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

export class VersionCompareError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "UNKNOWN_VERSION"
      | "MISSING_ARG"
      | "EMPTY_EVENTS"
      | "INVALID_THRESHOLD"
  ) {
    super(message);
    this.name = "VersionCompareError";
  }
}

// ---------------------------------------------------------------------------
// 配置：差异阈值
// ---------------------------------------------------------------------------

export const DEFAULT_RED_THRESHOLD = 0.05; // >5% 标红
export const DEFAULT_YELLOW_THRESHOLD = 0.01; // >1% 标黄

export interface DetectDiffOptions {
  red_threshold?: number; // 默认 0.05
  yellow_threshold?: number; // 默认 0.01
  /** 参与 diff 的字段（不指定则使用默认 5 字段） */
  fields?: string[];
}

const DEFAULT_DIFF_FIELDS = [
  "total_ddds",
  "aud",
  "antibiotic_usage_rate",
  "antibiotic_usage_count",
  "total_orders"
] as const;

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

/** 列出 seed 目录中所有 DDD 表版本 */
export function listAvailableVersions(seedDir: string): string[] {
  const table = loadDddMap(seedDir);
  return Object.keys(table.maps);
}

/** 算两数相对差异（v1 → v2） */
export function relDiff(v1: number, v2: number): number {
  if (v1 === 0) return v2 === 0 ? 0 : 1; // 从 0 起跳 → 100%
  return (v2 - v1) / v1;
}

/** 按阈值返回严重度 */
function severityFor(
  rel: number,
  red: number,
  yellow: number
): DiffSeverity {
  const abs = Math.abs(rel);
  if (abs >= red) return "red";
  if (abs >= yellow) return "yellow";
  return "green";
}

// ---------------------------------------------------------------------------
// detectDiff
// ---------------------------------------------------------------------------

/**
 * 字段级差异检测。
 *
 * @param m1  v1 指标
 * @param m2  v2 指标
 * @param opts 阈值与字段配置
 */
export function detectDiff(
  m1: MetricsAggregate,
  m2: MetricsAggregate,
  opts: DetectDiffOptions = {}
): FieldDiff[] {
  const red = opts.red_threshold ?? DEFAULT_RED_THRESHOLD;
  const yellow = opts.yellow_threshold ?? DEFAULT_YELLOW_THRESHOLD;
  if (red < yellow) {
    throw new VersionCompareError(
      `red_threshold (${red}) must be >= yellow_threshold (${yellow})`,
      "INVALID_THRESHOLD"
    );
  }
  const fields = opts.fields ?? [...DEFAULT_DIFF_FIELDS];
  const out: FieldDiff[] = [];
  for (const f of fields) {
    const v1 = (m1 as unknown as Record<string, number>)[f] ?? 0;
    const v2 = (m2 as unknown as Record<string, number>)[f] ?? 0;
    const abs = v2 - v1;
    const rel = relDiff(v1, v2);
    out.push({
      field: f,
      v1_value: v1,
      v2_value: v2,
      abs_diff: abs,
      rel_diff: rel,
      severity: severityFor(rel, red, yellow),
      label: `${f}: v1=${v1.toFixed(2)} → v2=${v2.toFixed(2)} (Δ=${(rel * 100).toFixed(2)}%)`
    });
  }
  return out;
}

/**
 * ATC 级别差异（按 by_atc 展开）。
 *
 * 任意版本中缺失的 ATC，DDDs 视为 0。
 */
export function detectAtcDiff(
  m1: MetricsAggregate,
  m2: MetricsAggregate,
  opts: DetectDiffOptions = {}
): AtcDiff[] {
  const red = opts.red_threshold ?? DEFAULT_RED_THRESHOLD;
  const yellow = opts.yellow_threshold ?? DEFAULT_YELLOW_THRESHOLD;
  const atcs = new Set([
    ...Object.keys(m1.by_atc ?? {}),
    ...Object.keys(m2.by_atc ?? {})
  ]);
  const out: AtcDiff[] = [];
  for (const atc5 of atcs) {
    const v1 = m1.by_atc?.[atc5] ?? 0;
    const v2 = m2.by_atc?.[atc5] ?? 0;
    const abs = v2 - v1;
    const rel = relDiff(v1, v2);
    out.push({
      atc5,
      v1_ddds: v1,
      v2_ddds: v2,
      abs_diff: abs,
      rel_diff: rel,
      severity: severityFor(rel, red, yellow)
    });
  }
  // 按绝对差异降序，方便前端重点展示
  out.sort((a, b) => Math.abs(b.abs_diff) - Math.abs(a.abs_diff));
  return out;
}

// ---------------------------------------------------------------------------
// compareVersions（核心入口）
// ---------------------------------------------------------------------------

/**
 * 同院区在两个 DDD 口径下的指标对比。
 *
 * @param v1  旧版本（如 "v2025.18"）
 * @param v2  新版本（如 "v2026.27"）
 * @param hospitalId 院区 ID（占位）
 * @param period 统计期间
 * @param events 事件源（agent flush 至中心）
 * @param seedDir  seed 目录（默认 cwd 相对）
 */
export function compareVersions(
  v1: string,
  v2: string,
  hospitalId: string,
  period: MetricsPeriod,
  events: AntibioticOrderEvent[],
  seedDir?: string
): VersionDiff {
  if (!v1 || !v2) {
    throw new VersionCompareError("v1 and v2 are required", "MISSING_ARG");
  }
  const dir = seedDir ?? resolve(process.cwd(), "..", "..", "seed");
  // 校验版本存在
  const table = loadDddMap(dir);
  if (!table.maps[v1]) {
    throw new VersionCompareError(`unknown v1: ${v1}`, "UNKNOWN_VERSION");
  }
  if (!table.maps[v2]) {
    throw new VersionCompareError(`unknown v2: ${v2}`, "UNKNOWN_VERSION");
  }

  const m1 = aggregateMetrics(hospitalId, period, v1, events, dir);
  const m2 = aggregateMetrics(hospitalId, period, v2, events, dir);

  const fieldDiffs = detectDiff(m1, m2);
  const atcDiffs = detectAtcDiff(m1, m2);

  const totalAbs = m2.total_ddds - m1.total_ddds;
  const totalRel = relDiff(m1.total_ddds, m2.total_ddds);
  const audAbs = m2.aud - m1.aud;
  const audRel = relDiff(m1.aud, m2.aud);

  let worst: FieldDiff | null = null;
  let redCount = 0;
  let yellowCount = 0;
  for (const fd of fieldDiffs) {
    if (fd.severity === "red") redCount += 1;
    if (fd.severity === "yellow") yellowCount += 1;
    if (
      worst === null ||
      Math.abs(fd.rel_diff) > Math.abs(worst.rel_diff)
    ) {
      worst = fd;
    }
  }

  return {
    hospital_id: hospitalId,
    period,
    v1,
    v2,
    v1_metrics: m1,
    v2_metrics: m2,
    field_diffs: fieldDiffs,
    atc_diffs: atcDiffs,
    summary: {
      total_ddds_abs_diff: totalAbs,
      total_ddds_rel_diff: totalRel,
      aud_abs_diff: audAbs,
      aud_rel_diff: audRel,
      worst_field: worst
        ? { field: worst.field, rel_diff: worst.rel_diff, severity: worst.severity }
        : null,
      red_count: redCount,
      yellow_count: yellowCount
    },
    generated_at: new Date().toISOString()
  };
}

// ---------------------------------------------------------------------------
// compareAcrossHospitals（多院区 × 多版本矩阵）
// ---------------------------------------------------------------------------

/**
 * 多院区 × 多版本对比矩阵。
 *
 * 用于 dashboard 趋势图：x 轴=版本，y 轴=AUD / DDDs，每条线 = 一家院区。
 */
export function compareAcrossHospitals(
  hospitalIds: string[],
  period: MetricsPeriod,
  versions: string[],
  events: AntibioticOrderEvent[],
  seedDir?: string
): HospitalVersionMatrix {
  if (!Array.isArray(versions) || versions.length === 0) {
    throw new VersionCompareError("versions must be non-empty array", "MISSING_ARG");
  }
  const dir = seedDir ?? resolve(process.cwd(), "..", "..", "seed");
  const table = loadDddMap(dir);
  for (const v of versions) {
    if (!table.maps[v]) {
      throw new VersionCompareError(`unknown version: ${v}`, "UNKNOWN_VERSION");
    }
  }
  const uniqueHospitals = [...new Set(hospitalIds.filter(Boolean))];
  const hospitals = uniqueHospitals.map((h) => {
    const audByVersion: number[] = [];
    const totalByVersion: number[] = [];
    for (const v of versions) {
      const m = aggregateMetrics(h, period, v, events, dir);
      audByVersion.push(Number(m.aud.toFixed(4)));
      totalByVersion.push(Number(m.total_ddds.toFixed(4)));
    }
    // 计算跨版本最大相对差异
    let maxRel = 0;
    for (let i = 1; i < totalByVersion.length; i++) {
      const r = relDiff(totalByVersion[0], totalByVersion[i]);
      if (Math.abs(r) > Math.abs(maxRel)) maxRel = r;
    }
    return {
      hospital_id: h,
      aud_by_version: audByVersion,
      total_ddds_by_version: totalByVersion,
      max_rel_diff: maxRel
    };
  });
  return {
    period,
    versions,
    hospitals,
    generated_at: new Date().toISOString()
  };
}

// ---------------------------------------------------------------------------
// 版本变更日志（占位）
// ---------------------------------------------------------------------------

/**
 * 简易版本变更日志：来自 atc_ddd_map.json 的 _note 字段。
 * 用于 dashboard 切换器旁注释「v2026.27 相对 v2025.18 调整了哪些条目」。
 */
export function versionChangelog(seedDir: string, version: string): string {
  const table = loadDddMap(seedDir);
  const entry = table.maps[version];
  if (!entry) return "";
  return entry._note ?? "";
}
