/**
 * M6 · DDD 计算引擎 单测
 *
 * 覆盖（≥5 条）：
 *  1. loadDddMap(seedDir) → 完整多版本表
 *  2. loadDddMap(seedDir, version) → 单口径 Map 索引
 *  3. computeDDD 单 ATC happy path（v2026.27 / v2025.18 双口径）
 *  4. computeDDD 异常：未知 ATC / 未知 version / count<0 / ddd_value<=0
 *  5. computeAUD 多事件聚合 + by_atc 分桶 + matched/skipped 计数
 *  6. computeAUDByPeriod 期间过滤
 *  7. diffDddAcrossVersions 多口径对比 + 差异率
 *  8. loadDddMap 失败兜底（不存在的目录 → minimal map + warning）
 *  9. loadDddMap 缓存命中（mtime 不变 → 不重读）
 * 10. computeAUD 异常：patient_days<=0
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  loadDddMap,
  indexDddMap,
  computeDDD,
  computeAUD,
  computeAUDByPeriod,
  diffDddAcrossVersions,
  DddUnknownAtcError,
  DddUnknownVersionError,
  getDddLoadWarnings,
  clearDddCache,
  type AntibioticOrderEvent
} from "../src/domain/ddd.js";
import { resolve } from "node:path";

const SEED_DIR = resolve(__dirname, "..", "..", "..", "seed");

describe("ddd_engine · loadDddMap", () => {
  beforeEach(() => {
    clearDddCache();
    getDddLoadWarnings();
  });

  it("returns full multi-version DddTableFile when no version arg", () => {
    const table = loadDddMap(SEED_DIR);
    expect(table.ddd_table_versions).toEqual(expect.arrayContaining(["v2025.18", "v2026.27"]));
    expect(table.current_version).toBe("v2026.27");
    expect(table.maps["v2026.27"].records.length).toBeGreaterThanOrEqual(20);
    expect(table.maps["v2025.18"].records.length).toBeGreaterThanOrEqual(20);
  });

  it("returns Map<ATC5, DddRecord> when version arg provided", () => {
    const idx = loadDddMap(SEED_DIR, "v2026.27");
    expect(idx).toBeInstanceOf(Map);
    expect(idx.size).toBeGreaterThanOrEqual(20);
    const rec = idx.get("J01DB01");
    expect(rec).toBeTruthy();
    expect(rec?.ddd_value).toBe(4.0);
    expect(rec?.tier).toBe("non_restricted");
  });

  it("throws DddUnknownVersionError for missing version", () => {
    expect(() => loadDddMap(SEED_DIR, "v9999.99")).toThrow(DddUnknownVersionError);
  });

  it("falls back to minimal map with warning on missing seed dir", () => {
    clearDddCache();
    const badDir = "/tmp/does-not-exist-seed-dir-ddd-engine";
    const table = loadDddMap(badDir);
    const warnings = getDddLoadWarnings();
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]).toMatch(/fallback|minimal/i);
    const idx = indexDddMap(table, "v2026.27");
    expect(idx.has("J01DB01")).toBe(true);
  });
});

describe("ddd_engine · computeDDD", () => {
  beforeEach(() => clearDddCache());

  it("computes single ATC DDDs correctly (happy)", () => {
    // J01DB01: ddd_value=4.0, grams_per_unit_day=6.0 → DDDs = count * 6/4 = count * 1.5
    expect(computeDDD("J01DB01", 10, "v2026.27", SEED_DIR)).toBeCloseTo(15.0);
    // J01DH03: ddd_value=0.65, grams_per_unit_day=0.9 → DDDs = 2 * 0.9 / 0.65
    expect(computeDDD("J01DH03", 2, "v2026.27", SEED_DIR)).toBeCloseTo((2 * 0.9) / 0.65);
  });

  it("computes different DDDs across versions (multi 口径)", () => {
    // J01CA01: v2025.18 ddd=2.0, v2026.27 ddd=2.1
    const v1 = computeDDD("J01CA01", 4, "v2025.18", SEED_DIR);
    const v2 = computeDDD("J01CA01", 4, "v2026.27", SEED_DIR);
    expect(v1).toBeCloseTo((4 * 3.0) / 2.0);
    expect(v2).toBeCloseTo((4 * 3.0) / 2.1);
    expect(Math.abs(v1 - v2)).toBeGreaterThan(0.1);
  });

  it("throws DddUnknownAtcError for missing ATC", () => {
    expect(() => computeDDD("J99ZZ99", 1, "v2026.27", SEED_DIR)).toThrow(DddUnknownAtcError);
  });

  it("throws RangeError on negative count", () => {
    expect(() => computeDDD("J01DB01", -1, "v2026.27", SEED_DIR)).toThrow(RangeError);
  });
});

describe("ddd_engine · computeAUD", () => {
  beforeEach(() => clearDddCache());

  const events: AntibioticOrderEvent[] = [
    { order_pseudo_id: "<P_1>", atc5: "J01DB01", count: 10, hospital_id: "H001", order_ts: "2026-03-15T08:00:00Z", tier: "non_restricted" },
    { order_pseudo_id: "<P_2>", atc5: "J01DD02", count: 6, hospital_id: "H001", order_ts: "2026-04-20T10:00:00Z", tier: "restricted" },
    { order_pseudo_id: "<P_3>", atc5: "J01DH03", count: 2, hospital_id: "H001", order_ts: "2026-05-12T11:00:00Z", tier: "special" },
    { order_pseudo_id: "<P_4>", atc5: "J01DB01", count: 12, hospital_id: "H002", order_ts: "2026-03-18T09:00:00Z", tier: "non_restricted" },
    { order_pseudo_id: "<P_5>", atc5: "J01CA01", count: 4, hospital_id: "H002", order_ts: "2026-04-22T10:30:00Z", tier: "non_restricted" },
    { order_pseudo_id: "<P_6>", atc5: "J01CR02", count: 8, hospital_id: "H002", order_ts: "2026-05-30T14:00:00Z", tier: "restricted" },
    { order_pseudo_id: "<P_7>", atc5: "J99XX99", count: 5, hospital_id: "H001", order_ts: "2026-04-15T08:00:00Z", tier: undefined } // 未知 ATC — 验证 skipped_events
  ];

  it("aggregates DDDs and computes AUD with by_atc breakdown", () => {
    const r = computeAUD(events, 1000, "v2026.27", SEED_DIR);
    // H001 命中: J01DB01×10 + J01DD02×6 + J01DH03×2 = 15 + 9 + 2.769
    // H002 命中: J01DB01×12 + J01CA01×4 + J01CR02×8 = 18 + 5.714 + 10.909
    // 未知 ATC 跳过: 1
    expect(r.matched_events).toBe(6);
    expect(r.skipped_events).toBe(1);
    expect(r.ddds).toBeCloseTo(15 + 9 + (2 * 0.9) / 0.65 + 12 * 1.5 + (4 * 3.0) / 2.1 + (8 * 9.0) / 6.6);
    expect(r.aud).toBeCloseTo((r.ddds / 1000) * 100);
    expect(Object.keys(r.by_atc).sort()).toEqual(["J01CA01", "J01CR02", "J01DB01", "J01DD02", "J01DH03"].sort());
  });

  it("filters events by period in computeAUDByPeriod", () => {
    const r = computeAUDByPeriod(
      events,
      { from: "2026-05-01", to: "2026-06-30" },
      "v2026.27",
      500,
      SEED_DIR
    );
    // period 内：J01DH03(5-12) + J01CR02(5-30)
    expect(r.matched_events).toBe(2);
    expect(r.aud).toBeCloseTo((r.ddds / 500) * 100);
  });

  it("throws RangeError on patient_days <= 0", () => {
    expect(() => computeAUD(events, 0, "v2026.27", SEED_DIR)).toThrow(RangeError);
    expect(() => computeAUD(events, -100, "v2026.27", SEED_DIR)).toThrow(RangeError);
  });
});

describe("ddd_engine · diffDddAcrossVersions", () => {
  beforeEach(() => clearDddCache());

  it("returns abs/rel diff between two versions", () => {
    const diff = diffDddAcrossVersions("J01CA01", 4, "v2025.18", "v2026.27", SEED_DIR);
    expect(diff.v1_ddds).toBeCloseTo((4 * 3.0) / 2.0); // 6.0
    expect(diff.v2_ddds).toBeCloseTo((4 * 3.0) / 2.1); // ≈ 5.714
    expect(diff.abs_diff).toBeCloseTo(diff.v2_ddds - diff.v1_ddds);
    // rel_diff = (v2 - v1) / v1 = (5.714 - 6) / 6 ≈ -0.0476
    expect(Math.abs(diff.rel_diff)).toBeGreaterThan(0.04);
    expect(diff.rel_diff).toBeLessThan(0); // v2026.27 ddd_value 更高 → 同 count 下 DDDs 更低
  });

  it("returns zero rel_diff when both versions have identical DDD values", () => {
    // J01DB01 在两个版本 ddd_value 都是 4.0
    const diff = diffDddAcrossVersions("J01DB01", 10, "v2025.18", "v2026.27", SEED_DIR);
    expect(diff.v1_ddds).toBeCloseTo(diff.v2_ddds);
    expect(diff.abs_diff).toBeCloseTo(0);
  });
});

describe("ddd_engine · cache behavior", () => {
  beforeEach(() => clearDddCache());

  it("reuses cached table when mtime unchanged", () => {
    const t1 = loadDddMap(SEED_DIR);
    const t2 = loadDddMap(SEED_DIR);
    expect(t1).toBe(t2); // 同一引用
  });

  it("clearDddCache forces re-load", () => {
    const t1 = loadDddMap(SEED_DIR);
    clearDddCache();
    const t2 = loadDddMap(SEED_DIR);
    expect(t1).not.toBe(t2);
    expect(t1.maps["v2026.27"]).toEqual(t2.maps["v2026.27"]);
  });
});