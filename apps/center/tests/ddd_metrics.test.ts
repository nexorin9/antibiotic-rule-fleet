/**
 * M6 · DDD 计算引擎 + 多院区指标聚合 + 多口径版本对比 单测
 *
 * 覆盖：
 *  - 单 ATC DDD 计算（happy）
 *  - 未知 ATC / 未知 version 抛错
 *  - 单院区 metrics 聚合（含 tier / atc 分布）
 *  - 多院区对比排序
 *  - 多口径版本对比（v2026.27 vs v2025.18 数值差异）
 *  - loadDddMap 失败兜底（minimal map + warning）
 *  - aggregateMetrics 缓存命中
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  loadDddMap,
  indexDddMap,
  computeDDD,
  computeAUD,
  DddUnknownAtcError,
  DddUnknownVersionError,
  getDddLoadWarnings,
  clearDddCache
} from "../src/domain/ddd.js";
import {
  aggregateMetrics,
  aggregateCompare,
  clearMetricsCache,
  type AntibioticOrderEvent
} from "../src/domain/metrics.js";
import { resolve } from "node:path";

const SEED_DIR = resolve(__dirname, "..", "..", "..", "seed");

const SAMPLE_EVENTS: AntibioticOrderEvent[] = [
  { order_pseudo_id: "<PSEUDO_ORDER_1>", atc5: "J01DB01", count: 10, hospital_id: "H001", order_ts: "2026-03-15T08:00:00Z", tier: "non_restricted" },
  { order_pseudo_id: "<PSEUDO_ORDER_2>", atc5: "J01DD02", count: 6, hospital_id: "H001", order_ts: "2026-04-20T10:00:00Z", tier: "restricted" },
  { order_pseudo_id: "<PSEUDO_ORDER_3>", atc5: "J01DH03", count: 2, hospital_id: "H001", order_ts: "2026-05-12T11:00:00Z", tier: "special" },
  { order_pseudo_id: "<PSEUDO_ORDER_4>", atc5: "J01DB01", count: 12, hospital_id: "H002", order_ts: "2026-03-18T09:00:00Z", tier: "non_restricted" },
  { order_pseudo_id: "<PSEUDO_ORDER_5>", atc5: "J01CA01", count: 4, hospital_id: "H002", order_ts: "2026-04-22T10:30:00Z", tier: "non_restricted" },
  { order_pseudo_id: "<PSEUDO_ORDER_6>", atc5: "J01CR02", count: 8, hospital_id: "H002", order_ts: "2026-05-30T14:00:00Z", tier: "restricted" }
];

describe("ddd engine", () => {
  beforeEach(() => {
    clearDddCache();
    clearMetricsCache();
    getDddLoadWarnings(); // drain
  });

  it("loads DDD table and indexes atc5", () => {
    const table = loadDddMap(SEED_DIR);
    expect(table.maps["v2026.27"]).toBeTruthy();
    expect(table.maps["v2025.18"]).toBeTruthy();
    const idx = indexDddMap(table, "v2026.27");
    expect(idx.size).toBeGreaterThanOrEqual(20);
    expect(idx.get("J01DB01")?.ddd_value).toBe(4.0);
  });

  it("computes single ATC DDDs correctly (happy)", () => {
    // J01DB01: ddd_value=4.0, grams_per_unit_day=6.0 → DDDs = count * 6 / 4 = count * 1.5
    expect(computeDDD("J01DB01", 10, "v2026.27", SEED_DIR)).toBeCloseTo(15.0);
    expect(computeDDD("J01DH03", 2, "v2026.27", SEED_DIR)).toBeCloseTo((2 * 0.9) / 0.65);
  });

  it("throws on unknown ATC", () => {
    expect(() => computeDDD("J99ZZ99", 1, "v2026.27", SEED_DIR)).toThrow(DddUnknownAtcError);
  });

  it("throws on unknown DDD table version", () => {
    expect(() => computeDDD("J01DB01", 1, "v9999.99", SEED_DIR)).toThrow(DddUnknownVersionError);
  });

  it("falls back to minimal DDD map on load failure with warning", () => {
    clearDddCache();
    const badDir = "/tmp/does-not-exist-seed-dir-xyz123";
    const table = loadDddMap(badDir);
    expect(getDddLoadWarnings().length).toBeGreaterThan(0);
    // minimal fallback contains J01DB01
    const idx = indexDddMap(table, "v2026.27");
    expect(idx.size).toBeGreaterThanOrEqual(1);
    expect(idx.has("J01DB01")).toBe(true);
  });

  it("computeAUD aggregates DDDs and computes usage density", () => {
    const result = computeAUD(
      SAMPLE_EVENTS.filter((e) => e.hospital_id === "H001"),
      1000,
      "v2026.27",
      SEED_DIR
    );
    // H001 events: J01DB01×10 + J01DD02×6 + J01DH03×2
    // J01DB01: 10 * 6/4 = 15
    // J01DD02: 6 * 6/4 = 9
    // J01DH03: 2 * 0.9/0.65 ≈ 2.769
    expect(result.ddds).toBeCloseTo(15 + 9 + (2 * 0.9) / 0.65);
    expect(result.aud).toBeCloseTo(((15 + 9 + (2 * 0.9) / 0.65) / 1000) * 100);
    expect(Object.keys(result.by_atc)).toEqual(
      expect.arrayContaining(["J01DB01", "J01DD02", "J01DH03"])
    );
  });
});

describe("metrics aggregation", () => {
  beforeEach(() => {
    clearDddCache();
    clearMetricsCache();
  });

  it("aggregates single hospital metrics with tier breakdown", () => {
    const m = aggregateMetrics(
      "H001",
      { from: "2026-01-01", to: "2026-12-31" },
      "v2026.27",
      SAMPLE_EVENTS,
      SEED_DIR,
      1000
    );
    expect(m.hospital_id).toBe("H001");
    expect(m.antibiotic_usage_count).toBe(3);
    expect(m.by_tier.non_restricted.orders).toBe(1);
    expect(m.by_tier.restricted.orders).toBe(1);
    expect(m.by_tier.special.orders).toBe(1);
    expect(m.total_ddds).toBeCloseTo(15 + 9 + (2 * 0.9) / 0.65);
    expect(m.aud).toBeCloseTo(((15 + 9 + (2 * 0.9) / 0.65) / 1000) * 100);
  });

  it("compares multi-hospital and ranks by AUD desc", () => {
    const cmp = aggregateCompare(
      ["H001", "H002"],
      { from: "2026-01-01", to: "2026-12-31" },
      "v2026.27",
      SAMPLE_EVENTS,
      SEED_DIR
    );
    expect(cmp.hospitals.length).toBe(2);
    // H002 has J01DB01 + J01CA01 + J01CR02
    // H001 has J01DB01 + J01DD02 + J01DH03
    // J01CR02 (v2026.27): 8 * 9/6.6 ≈ 10.909
    // H002 total: 12*1.5 + 4*3/2.1 + 8*9/6.6 ≈ 18 + 5.71 + 10.91 = 34.62
    // H001 total: 15 + 9 + 2.769 ≈ 26.77
    expect(cmp.ranking_by_aud[0].hospital_id).toBe("H002");
    expect(cmp.ranking_by_aud[1].hospital_id).toBe("H001");
    expect(cmp.ranking_by_aud[0].ddds).toBeGreaterThan(cmp.ranking_by_aud[1].ddds);
  });

  it("compares multi-version DDD computation (v2026.27 vs v2025.18)", () => {
    // J01CA01: v2025.18 ddd=2.0, v2026.27 ddd=2.1 → 同一 count 产生不同 DDDs
    const v1 = computeDDD("J01CA01", 4, "v2025.18", SEED_DIR);
    const v2 = computeDDD("J01CA01", 4, "v2026.27", SEED_DIR);
    expect(v1).toBeCloseTo((4 * 3.0) / 2.0); // = 6.0
    expect(v2).toBeCloseTo((4 * 3.0) / 2.1); // ≈ 5.714
    expect(Math.abs(v1 - v2)).toBeGreaterThan(0.1); // 口径差异显著
  });

  it("filters events by hospital period", () => {
    const m = aggregateMetrics(
      "H002",
      { from: "2026-05-01", to: "2026-06-30" },
      "v2026.27",
      SAMPLE_EVENTS,
      SEED_DIR,
      1000
    );
    // H002 events in May-Jun: only J01CR02 (5-30)
    expect(m.antibiotic_usage_count).toBe(1);
    expect(m.by_tier.restricted.orders).toBe(1);
  });

  it("caches aggregateMetrics result (second call returns same)", () => {
    const m1 = aggregateMetrics(
      "H001",
      { from: "2026-01-01", to: "2026-12-31" },
      "v2026.27",
      SAMPLE_EVENTS,
      SEED_DIR
    );
    const m2 = aggregateMetrics(
      "H001",
      { from: "2026-01-01", to: "2026-12-31" },
      "v2026.27",
      SAMPLE_EVENTS,
      SEED_DIR
    );
    expect(m1).toEqual(m2);
  });
});