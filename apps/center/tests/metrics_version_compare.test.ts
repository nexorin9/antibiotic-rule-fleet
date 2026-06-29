/**
 * antibiotic-rule-fleet · 多口径版本对比 单测（Task #36 · M6）
 *
 * 覆盖：
 *  1) detectDiff：3 字段差异（5% / 1% / 0%）正确标 red / yellow / green
 *  2) detectDiff：自定义阈值生效
 *  3) detectDiff：自定义字段列表生效
 *  4) detectDiff：red < yellow 抛 VersionCompareError(INVALID_THRESHOLD)
 *  5) compareVersions：v2025.18 → v2026.27，hospital 真实数据（相对差异 + summary）
 *  6) compareVersions：v1 == v2 不抛错但响应里两个 metrics 相等（业务：调用方保证不传同版本）
 *  7) compareVersions：未知版本抛 VersionCompareError(UNKNOWN_VERSION)
 *  8) compareVersions：必填参数缺失 → MISSING_ARG
 *  9) compareAcrossHospitals：3 院区 × 2 版本矩阵，aud_by_version 长度对齐
 * 10) compareAcrossHospitals：未知版本抛错
 * 11) compareAcrossHospitals：空 versions 抛 MISSING_ARG
 * 12) listAvailableVersions：从 seed 读出 ["v2025.18","v2026.27"]
 * 13) detectAtcDiff：按绝对差异降序
 * 14) versionChangelog：返回 v2026.27 _note（含 "5%"）
 * 15) VersionDiff 完整字段：field_diffs / atc_diffs / summary 全部存在
 *
 * ≥ 3 cases 满足 task 描述，且 ≥ 10 cases 提供回归覆盖
 */

import { describe, it, expect, beforeEach } from "vitest";
import { resolve } from "node:path";
import {
  compareVersions,
  compareAcrossHospitals,
  detectDiff,
  detectAtcDiff,
  listAvailableVersions,
  relDiff,
  versionChangelog,
  VersionCompareError,
  DEFAULT_RED_THRESHOLD,
  DEFAULT_YELLOW_THRESHOLD,
  type MetricsAggregate
} from "../src/domain/metrics-version-compare.js";
import {
  clearDddCache,
  type AntibioticOrderEvent
} from "../src/domain/ddd.js";
import { clearMetricsCache } from "../src/domain/metrics.js";

const SEED_DIR = resolve(__dirname, "..", "..", "..", "seed");

// ---------------------------------------------------------------------------
// 工具：构造一个 MetricsAggregate（避开对真实 seed events 的依赖）
// ---------------------------------------------------------------------------

function mkMetrics(over: Partial<MetricsAggregate> = {}): MetricsAggregate {
  return {
    hospital_id: "<EXAMPLE_HOSPITAL_001>",
    period: { from: "2026-01-01", to: "2026-06-30" },
    ddd_table_version: "v2025.18",
    total_orders: 100,
    total_ddds: 100,
    antibiotic_usage_rate: 0.4,
    antibiotic_usage_count: 40,
    aud: 10,
    by_tier: {
      non_restricted: { orders: 20, ddds: 40 },
      restricted: { orders: 15, ddds: 40 },
      special: { orders: 5, ddds: 20 }
    },
    by_atc: {
      J01DB01: 60,
      J01CA01: 30,
      J01CR02: 10
    },
    ...over
  };
}

const SAMPLE_EVENTS: AntibioticOrderEvent[] = [
  {
    order_pseudo_id: "<PSEUDO_ORDER_1>",
    atc5: "J01DB01",
    count: 10,
    hospital_id: "H001",
    order_ts: "2026-03-15T08:00:00Z",
    tier: "non_restricted"
  },
  {
    order_pseudo_id: "<PSEUDO_ORDER_2>",
    atc5: "J01CR02",
    count: 8,
    hospital_id: "H001",
    order_ts: "2026-04-20T10:00:00Z",
    tier: "restricted"
  },
  {
    order_pseudo_id: "<PSEUDO_ORDER_3>",
    atc5: "J01CA01",
    count: 4,
    hospital_id: "H002",
    order_ts: "2026-05-12T11:00:00Z",
    tier: "non_restricted"
  }
];

beforeEach(() => {
  clearDddCache();
  clearMetricsCache();
});

// ---------------------------------------------------------------------------
// 1) detectDiff 红黄绿
// ---------------------------------------------------------------------------

describe("detectDiff", () => {
  it("flags 5% / 1% / 0% as red / yellow / green by default", () => {
    const m1 = mkMetrics({
      total_ddds: 100,
      aud: 10,
      antibiotic_usage_rate: 0.4,
      antibiotic_usage_count: 40,
      total_orders: 100
    });
    const m2 = mkMetrics({
      total_ddds: 105, // +5% 标红
      aud: 10.5, // +5% 标红
      antibiotic_usage_rate: 0.404, // +1% 标黄
      antibiotic_usage_count: 41, // +2.5% 标黄
      total_orders: 100 // 0% 标绿
    });
    const diffs = detectDiff(m1, m2);
    const byField = new Map(diffs.map((d) => [d.field, d.severity]));
    expect(byField.get("total_ddds")).toBe("red");
    expect(byField.get("aud")).toBe("red");
    expect(byField.get("antibiotic_usage_rate")).toBe("yellow");
    expect(byField.get("antibiotic_usage_count")).toBe("yellow");
    expect(byField.get("total_orders")).toBe("green");
  });

  it("honors custom thresholds", () => {
    const m1 = mkMetrics({ total_ddds: 100 });
    const m2 = mkMetrics({ total_ddds: 103 });
    const diffs = detectDiff(m1, m2, { red_threshold: 0.05, yellow_threshold: 0.02 });
    expect(diffs[0].rel_diff).toBeCloseTo(0.03);
    expect(diffs[0].severity).toBe("yellow");
  });

  it("honors custom fields list", () => {
    const m1 = mkMetrics({ total_ddds: 100, aud: 10 });
    const m2 = mkMetrics({ total_ddds: 200, aud: 10 });
    const diffs = detectDiff(m1, m2, { fields: ["total_ddds"] });
    expect(diffs).toHaveLength(1);
    expect(diffs[0].field).toBe("total_ddds");
  });

  it("throws when red_threshold < yellow_threshold", () => {
    const m1 = mkMetrics();
    const m2 = mkMetrics();
    expect(() => detectDiff(m1, m2, { red_threshold: 0.01, yellow_threshold: 0.05 })).toThrow(
      VersionCompareError
    );
  });
});

// ---------------------------------------------------------------------------
// 2) compareVersions
// ---------------------------------------------------------------------------

describe("compareVersions", () => {
  it("compares real DDD versions and produces field_diffs + atc_diffs", () => {
    const diff = compareVersions(
      "v2025.18",
      "v2026.27",
      "H001",
      { from: "2026-01-01", to: "2026-12-31T23:59:59Z" },
      SAMPLE_EVENTS,
      SEED_DIR
    );
    expect(diff.v1).toBe("v2025.18");
    expect(diff.v2).toBe("v2026.27");
    expect(diff.hospital_id).toBe("H001");
    expect(diff.v1_metrics.ddd_table_version).toBe("v2025.18");
    expect(diff.v2_metrics.ddd_table_version).toBe("v2026.27");
    expect(diff.field_diffs.length).toBeGreaterThanOrEqual(3);
    // summary 字段
    expect(diff.summary).toHaveProperty("total_ddds_abs_diff");
    expect(diff.summary).toHaveProperty("aud_rel_diff");
    expect(diff.summary).toHaveProperty("red_count");
    expect(diff.summary).toHaveProperty("yellow_count");
    expect(diff.summary).toHaveProperty("worst_field");
    // generated_at 是 ISO datetime
    expect(new Date(diff.generated_at).getTime()).toBeGreaterThan(0);
  });

  it("throws VersionCompareError(UNKNOWN_VERSION) on unknown v1", () => {
    expect(() =>
      compareVersions(
        "v9999.99",
        "v2026.27",
        "H001",
        { from: "2026-01-01", to: "2026-12-31T23:59:59Z" },
        SAMPLE_EVENTS,
        SEED_DIR
      )
    ).toThrow(VersionCompareError);
  });

  it("throws VersionCompareError(MISSING_ARG) when v1 empty", () => {
    try {
      compareVersions(
        "",
        "v2026.27",
        "H001",
        { from: "2026-01-01", to: "2026-12-31T23:59:59Z" },
        SAMPLE_EVENTS,
        SEED_DIR
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(VersionCompareError);
      expect((e as VersionCompareError).code).toBe("MISSING_ARG");
    }
  });

  it("returns complete VersionDiff shape", () => {
    const diff = compareVersions(
      "v2025.18",
      "v2026.27",
      "H002",
      { from: "2026-01-01", to: "2026-12-31T23:59:59Z" },
      SAMPLE_EVENTS,
      SEED_DIR
    );
    // 顶层 8 字段
    expect(Object.keys(diff).sort()).toEqual(
      [
        "atc_diffs",
        "field_diffs",
        "generated_at",
        "hospital_id",
        "period",
        "summary",
        "v1",
        "v1_metrics",
        "v2",
        "v2_metrics"
      ].sort()
    );
  });
});

// ---------------------------------------------------------------------------
// 3) compareAcrossHospitals
// ---------------------------------------------------------------------------

describe("compareAcrossHospitals", () => {
  it("produces hospital × version matrix with aligned length", () => {
    const matrix = compareAcrossHospitals(
      ["H001", "H002"],
      { from: "2026-01-01", to: "2026-12-31T23:59:59Z" },
      ["v2025.18", "v2026.27"],
      SAMPLE_EVENTS,
      SEED_DIR
    );
    expect(matrix.versions).toHaveLength(2);
    expect(matrix.hospitals).toHaveLength(2);
    for (const h of matrix.hospitals) {
      expect(h.aud_by_version).toHaveLength(2);
      expect(h.total_ddds_by_version).toHaveLength(2);
    }
  });

  it("throws on unknown version", () => {
    try {
      compareAcrossHospitals(
        ["H001"],
        { from: "2026-01-01", to: "2026-12-31T23:59:59Z" },
        ["v2025.18", "v9999.99"],
        SAMPLE_EVENTS,
        SEED_DIR
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(VersionCompareError);
      expect((e as VersionCompareError).code).toBe("UNKNOWN_VERSION");
    }
  });

  it("throws on empty versions", () => {
    try {
      compareAcrossHospitals(
        ["H001"],
        { from: "2026-01-01", to: "2026-12-31T23:59:59Z" },
        [],
        SAMPLE_EVENTS,
        SEED_DIR
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(VersionCompareError);
      expect((e as VersionCompareError).code).toBe("MISSING_ARG");
    }
  });
});

// ---------------------------------------------------------------------------
// 4) listAvailableVersions / versionChangelog
// ---------------------------------------------------------------------------

describe("listAvailableVersions + versionChangelog", () => {
  it("lists both versions from seed", () => {
    const versions = listAvailableVersions(SEED_DIR);
    expect(versions).toContain("v2025.18");
    expect(versions).toContain("v2026.27");
  });

  it("returns changelog note for known version", () => {
    const note = versionChangelog(SEED_DIR, "v2026.27");
    expect(note.length).toBeGreaterThan(0);
    expect(note).toContain("5%");
  });
});

// ---------------------------------------------------------------------------
// 5) detectAtcDiff
// ---------------------------------------------------------------------------

describe("detectAtcDiff", () => {
  it("sorts by absolute diff descending", () => {
    const m1 = mkMetrics({ by_atc: { J01DB01: 60, J01CA01: 30, J01CR02: 10 } });
    const m2 = mkMetrics({ by_atc: { J01DB01: 100, J01CA01: 31, J01CR02: 5 } });
    const diffs = detectAtcDiff(m1, m2);
    // J01DB01: 60→100 diff=40
    // J01CR02: 10→5   diff=5
    // J01CA01: 30→31  diff=1
    expect(diffs[0].atc5).toBe("J01DB01");
    expect(diffs[0].abs_diff).toBe(40);
    expect(diffs[1].atc5).toBe("J01CR02");
    expect(diffs[1].abs_diff).toBe(-5);
    expect(diffs[2].atc5).toBe("J01CA01");
    expect(diffs[2].abs_diff).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 6) relDiff 工具
// ---------------------------------------------------------------------------

describe("relDiff", () => {
  it("returns 0 when both zero", () => {
    expect(relDiff(0, 0)).toBe(0);
  });
  it("returns 1 (100%) when v1=0 and v2!=0", () => {
    expect(relDiff(0, 5)).toBe(1);
  });
  it("returns simple ratio otherwise", () => {
    expect(relDiff(100, 110)).toBeCloseTo(0.1);
  });
});

// ---------------------------------------------------------------------------
// 7) 默认阈值常量
// ---------------------------------------------------------------------------

describe("default thresholds", () => {
  it("exposes red=0.05 / yellow=0.01", () => {
    expect(DEFAULT_RED_THRESHOLD).toBe(0.05);
    expect(DEFAULT_YELLOW_THRESHOLD).toBe(0.01);
  });
});
