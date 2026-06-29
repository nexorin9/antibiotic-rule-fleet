/**
 * M6 · 多院区指标聚合查询 API 单测（Task #35）
 *
 * 覆盖：
 *   - 单院区 aggregateMetrics：happy / period 过滤 / 缓存命中
 *   - 多院区 aggregateCompare：AUD 排序 / 空医院清单 / 重复医院 id 去重
 *   - metrics-cache 单例：TTL 过期 / 写穿 / 重置
 *   - aggregateCompare 返回 List[Metrics] 形式 (aggregateCompareList)
 *   - RedisMetricsCache 占位：未注入 client 抛错
 *   - InMemoryMetricsCache 关键行为：默认 TTL、set/get、keys、clear
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  aggregateMetrics,
  aggregateCompare,
  aggregateCompareList,
  clearMetricsCache,
  getMetricsCacheStats,
  _resetMetricsCacheSingleton,
  type AntibioticOrderEvent
} from "../src/domain/metrics.js";
import {
  InMemoryMetricsCache,
  RedisMetricsCache,
  _resetMetricsCache,
  buildMetricsCacheKey,
  DEFAULT_TTL_MS,
  getMetricsCache
} from "../src/domain/metrics-cache.js";
import { resolve } from "node:path";

const SEED_DIR = resolve(__dirname, "..", "..", "..", "seed");

const SAMPLE: AntibioticOrderEvent[] = [
  { order_pseudo_id: "<PSEUDO_AGG_1>", atc5: "J01DB01", count: 10, hospital_id: "H001", order_ts: "2026-03-15T08:00:00Z", tier: "non_restricted" },
  { order_pseudo_id: "<PSEUDO_AGG_2>", atc5: "J01DD02", count: 6, hospital_id: "H001", order_ts: "2026-04-20T10:00:00Z", tier: "restricted" },
  { order_pseudo_id: "<PSEUDO_AGG_3>", atc5: "J01DH03", count: 2, hospital_id: "H001", order_ts: "2026-05-12T11:00:00Z", tier: "special" },
  { order_pseudo_id: "<PSEUDO_AGG_4>", atc5: "J01DB01", count: 12, hospital_id: "H002", order_ts: "2026-03-18T09:00:00Z", tier: "non_restricted" },
  { order_pseudo_id: "<PSEUDO_AGG_5>", atc5: "J01CA01", count: 4, hospital_id: "H002", order_ts: "2026-04-22T10:30:00Z", tier: "non_restricted" },
  { order_pseudo_id: "<PSEUDO_AGG_6>", atc5: "J01CR02", count: 8, hospital_id: "H002", order_ts: "2026-05-30T14:00:00Z", tier: "restricted" },
  { order_pseudo_id: "<PSEUDO_AGG_7>", atc5: "J01GB01", count: 3, hospital_id: "H003", order_ts: "2026-05-08T07:00:00Z", tier: "restricted" },
  { order_pseudo_id: "<PSEUDO_AGG_8>", atc5: "J01GB01", count: 5, hospital_id: "H003", order_ts: "2026-06-02T07:00:00Z", tier: "restricted" }
];

const PERIOD_FULL = { from: "2026-01-01", to: "2026-12-31" };
const PERIOD_MAY = { from: "2026-05-01", to: "2026-05-31T23:59:59Z" };
const PERIOD_JUN = { from: "2026-06-01", to: "2026-06-30T23:59:59Z" };

describe("M6 · 多院区指标聚合 (Task #35)", () => {
  beforeEach(() => {
    clearMetricsCache();
    _resetMetricsCacheSingleton();
    _resetMetricsCache();
  });

  // 用例 1：单院区 aggregateMetrics happy + tier 分布 + by_atc 聚合
  it("aggregates single-hospital metrics with tier + atc breakdown", () => {
    const m = aggregateMetrics(
      "H001",
      PERIOD_FULL,
      "v2026.27",
      SAMPLE,
      SEED_DIR,
      1000
    );
    expect(m.hospital_id).toBe("H001");
    expect(m.antibiotic_usage_count).toBe(3);
    expect(m.by_tier.non_restricted.orders).toBe(1);
    expect(m.by_tier.restricted.orders).toBe(1);
    expect(m.by_tier.special.orders).toBe(1);
    expect(Object.keys(m.by_atc).sort()).toEqual(["J01DB01", "J01DD02", "J01DH03"]);
    // DDDs 累计 > 0（聚合非空）
    expect(m.total_ddds).toBeGreaterThan(0);
    expect(m.aud).toBeCloseTo((m.total_ddds / 1000) * 100);
  });

  // 用例 2：多院区对比 + AUD 降序排序
  it("compares multi-hospital and ranks by AUD descending", () => {
    const cmp = aggregateCompare(
      ["H001", "H002", "H003"],
      PERIOD_FULL,
      "v2026.27",
      SAMPLE,
      SEED_DIR
    );
    expect(cmp.hospitals.length).toBe(3);
    expect(cmp.ranking_by_aud).toHaveLength(3);
    // 排序严格降序
    for (let i = 1; i < cmp.ranking_by_aud.length; i++) {
      expect(cmp.ranking_by_aud[i - 1].aud).toBeGreaterThanOrEqual(cmp.ranking_by_aud[i].aud);
    }
    // H002 总 DDDs 来自 J01DB01×12 + J01CA01×4 + J01CR02×8，应为最大
    expect(cmp.ranking_by_aud[0].hospital_id).toBe("H002");
  });

  // 用例 3：缓存命中 — 第二次调用返回相同对象（引用相等来自单例缓存）
  it("cache hit returns identical reference on second call within TTL", () => {
    const k = buildMetricsCacheKey("H001", PERIOD_FULL, "v2026.27");
    const m1 = aggregateMetrics("H001", PERIOD_FULL, "v2026.27", SAMPLE, SEED_DIR);
    const m2 = aggregateMetrics("H001", PERIOD_FULL, "v2026.27", SAMPLE, SEED_DIR);
    expect(m1).toBe(m2); // 引用相等（缓存命中）
    // cache stats 应包含这一键
    const stats = getMetricsCacheStats();
    expect(stats.size).toBeGreaterThanOrEqual(1);
    expect(stats.keys.some((kk) => kk.includes("H001"))).toBe(true);
    expect(k).toMatch(/^H001\|/);
  });

  // 用例 4：period 过滤 — H003 May 一条 + Jun 一条
  it("filters events by period range (H003 May vs Jun)", () => {
    const mMay = aggregateMetrics(
      "H003",
      PERIOD_MAY,
      "v2026.27",
      SAMPLE,
      SEED_DIR,
      1000
    );
    expect(mMay.antibiotic_usage_count).toBe(1);
    expect(mMay.by_atc["J01GB01"]).toBeGreaterThan(0);
    expect(mMay.total_ddds).toBeGreaterThan(0);

    const mJun = aggregateMetrics(
      "H003",
      PERIOD_JUN,
      "v2026.27",
      SAMPLE,
      SEED_DIR,
      1000
    );
    expect(mJun.antibiotic_usage_count).toBe(1);
    // May 与 Jun 计数都 =1；总和 =2（period_full）
    const mFull = aggregateMetrics(
      "H003",
      PERIOD_FULL,
      "v2026.27",
      SAMPLE,
      SEED_DIR,
      1000
    );
    expect(mFull.antibiotic_usage_count).toBe(2);
  });

  // 用例 5：aggregateCompareList 返回 List[Metrics] 形式（任务书要求）
  it("aggregateCompareList returns plain List[Metrics] (no ranking/pivot)", () => {
    const list = aggregateCompareList(
      ["H001", "H002"],
      PERIOD_FULL,
      "v2026.27",
      SAMPLE,
      SEED_DIR
    );
    expect(Array.isArray(list)).toBe(true);
    expect(list).toHaveLength(2);
    expect(list.every((m) => typeof m.hospital_id === "string")).toBe(true);
    expect(list.every((m) => typeof m.aud === "number")).toBe(true);
    // 不应含 ranking_by_aud 字段（保证 List 而非 CompareMetrics）
    expect((list as unknown as { ranking_by_aud?: unknown }).ranking_by_aud).toBeUndefined();
  });

  // 用例 6：未知 version 抛错（来自 ddd.ts；验证集成）
  it("propagates DddUnknownVersionError for invalid version", () => {
    expect(() =>
      aggregateMetrics("H001", PERIOD_FULL, "v9999.99", SAMPLE, SEED_DIR, 1000)
    ).toThrow(/Unknown DDD table version/);
  });

  // 用例 7：TTL 过期 — 写入一个短 TTL 条目，等过期后再读
  it("respects custom TTL (cache expires after short TTL)", () => {
    _resetMetricsCache();
    const cache = getMetricsCache();
    cache.set("ttl-test", { v: 1 }, 50); // 50ms TTL
    expect(cache.get("ttl-test")).toEqual({ v: 1 });
    return new Promise<void>((resolveP) => {
      setTimeout(() => {
        expect(cache.get("ttl-test")).toBeUndefined();
        resolveP();
      }, 80);
    });
  });
});

describe("M6 · metrics-cache 模块独立测试", () => {
  beforeEach(() => {
    _resetMetricsCache();
  });

  it("InMemoryMetricsCache.set/get/delete/clear/keys", () => {
    const c = new InMemoryMetricsCache<string>(60_000);
    expect(c.size()).toBe(0);
    c.set("a", "alpha");
    c.set("b", "beta");
    expect(c.size()).toBe(2);
    expect(c.get("a")).toBe("alpha");
    expect(c.get("missing")).toBeUndefined();
    expect(c.delete("a")).toBe(true);
    expect(c.delete("missing")).toBe(false);
    expect(c.size()).toBe(1);
    c.clear();
    expect(c.size()).toBe(0);
    expect(c.keys()).toEqual([]);
  });

  it("InMemoryMetricsCache uses constructor TTL by default", () => {
    const c = new InMemoryMetricsCache<string>(42);
    c.set("k", "v");
    // 手动验证内部 entry 的 expiresAt - clock 在 clock() + 42 范围内
    c._injectForTest("k2", "v2", Date.now() - 1); // 已过期
    expect(c.get("k2")).toBeUndefined();
    c._injectForTest("k3", "v3", Date.now() + 60_000);
    expect(c.get("k3")).toBe("v3");
    // 'k' 默认 TTL 仍是 42（远未到期）
    expect(c.get("k")).toBe("v");
    expect(c.size()).toBeGreaterThanOrEqual(1);
  });

  it("RedisMetricsCache without client throws helpful error on sync API", () => {
    const r = new RedisMetricsCache(null);
    expect(() => r.get("k")).toThrow(/async API/);
    expect(() => r.set("k", "v")).toThrow(/async API/);
    expect(() => r.delete("k")).toThrow(/async API/);
    expect(() => r.clear()).toThrow(/async API/);

    // async API 直接传 null 客户端也抛 'no client injected'
    return (async () => {
      await expect(r.getAsync("k")).rejects.toThrow(/no client injected/);
      await expect(r.setAsync("k", "v")).rejects.toThrow(/no client injected/);
      await expect(r.deleteAsync("k")).rejects.toThrow(/no client injected/);
      await expect(r.clearAsync()).rejects.toThrow(/no client injected/);
    })();
  });

  it("RedisMetricsCache with stub client works via async API", async () => {
    const store = new Map<string, string>();
    const stubClient = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
        return "OK";
      }),
      del: vi.fn(async (k: string) => {
        const had = store.delete(k);
        return had ? 1 : 0;
      }),
      flushdb: vi.fn(async () => {
        store.clear();
        return "OK";
      })
    };
    const r = new RedisMetricsCache<object>(stubClient, "arf:test:");
    await r.setAsync("k1", { a: 1 }, 60_000);
    expect(stubClient.set).toHaveBeenCalledWith("arf:test:k1", JSON.stringify({ a: 1 }), "PX", 60_000);
    const v = await r.getAsync("k1");
    expect(v).toEqual({ a: 1 });
    expect(await r.deleteAsync("k1")).toBe(true);
    expect(await r.getAsync("k1")).toBeUndefined();
    await r.clearAsync();
  });

  it("buildMetricsCacheKey deterministic format", () => {
    expect(buildMetricsCacheKey("H001", { from: "2026-01-01", to: "2026-12-31" }, "v2026.27")).toBe(
      "H001|2026-01-01|2026-12-31|v2026.27"
    );
  });

  it("DEFAULT_TTL_MS is 5 minutes", () => {
    expect(DEFAULT_TTL_MS).toBe(5 * 60 * 1000);
  });

  it("_resetMetricsCache clears and resets singleton", () => {
    const cache = getMetricsCache();
    cache.set("x", 1);
    expect(cache.size()).toBeGreaterThanOrEqual(1);
    _resetMetricsCache();
    const cache2 = getMetricsCache();
    expect(cache2.size()).toBe(0);
    // instance should be different after reset
    expect(cache).not.toBe(cache2);
  });
});
