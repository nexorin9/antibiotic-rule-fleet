/**
 * M6 · 指标聚合查询 API 路由
 *
 * - GET /metrics/ddd?hospitalId=&period=&dddTableVersion= → 单院区 DDD 聚合
 * - GET /metrics/usage?hospitalId=&period=&dddTableVersion= → 单院区 使用率 / 限定级 / 特殊级
 * - GET /metrics/compare?hospitalIds=h1,h2,h3&period=&dddTableVersion= → 多院区横向对比
 * - GET /metrics/cache-stats → 缓存命中 / 大小（监控端点）
 *
 * events 来源默认读 seed/sample_events.jsonl（如存在），便于端到端 demo。
 *
 * **period** 支持两种格式：
 *   1) JSON-encoded `{"from":"2026-01-01","to":"2026-12-31"}`（含 ISO datetime 也可）
 *   2) 简易 `from..to`（用 `..` 分隔）
 *
 * 缓存：aggregateMetrics 内部走 metrics-cache 单例（in-memory dict，TTL 5min）；
 *       本路由层不做缓存，避免在 HTTP 层产生键不一致。
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import {
  aggregateMetrics,
  aggregateCompare,
  getMetricsCacheStats,
  type MetricsPeriod
} from "../domain/metrics.js";
import { loadDddMap, type AntibioticOrderEvent } from "../domain/ddd.js";

const DEFAULT_SEED_DIR = resolve(process.cwd(), "..", "..", "seed");

const PeriodSchema = z
  .object({
    from: z.string().min(8),
    to: z.string().min(8)
  })
  .refine((p) => p.from <= p.to, { message: "from must be <= to" });

const QuerySchema = z.object({
  hospitalId: z.string().min(1),
  period: z.string().optional(),
  dddTableVersion: z.string().default("v2026.27")
});

const CompareQuerySchema = z.object({
  hospitalIds: z.string().min(1),
  period: z.string().optional(),
  dddTableVersion: z.string().default("v2026.27")
});

function parsePeriod(input: string | undefined): MetricsPeriod {
  const fallback: MetricsPeriod = {
    from: "2026-01-01",
    to: "2026-12-31T23:59:59Z"
  };
  if (!input) return fallback;
  let decoded: { from: string; to: string };
  if (input.includes("..")) {
    const [from, to] = input.split("..").map((s) => s.trim());
    decoded = { from, to };
  } else {
    decoded = JSON.parse(input);
  }
  return PeriodSchema.parse(decoded);
}

function loadEventsFromSeed(seedDir: string): AntibioticOrderEvent[] {
  const path = resolve(seedDir, "sample_events.jsonl");
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf-8").split("\n").filter(Boolean);
  const events: AntibioticOrderEvent[] = [];
  for (const ln of lines) {
    try {
      const obj = JSON.parse(ln);
      events.push({
        order_pseudo_id: obj.order_pseudo_id ?? obj.order_id ?? "<PSEUDO_ORDER>",
        atc5: obj.atc5,
        count: typeof obj.count === "number" ? obj.count : Number(obj.count ?? 0),
        hospital_id: obj.hospital_id ?? obj.hospitalId ?? "<EXAMPLE_HOSPITAL>",
        order_ts: obj.order_ts ?? obj.timestamp ?? "2026-06-01T00:00:00Z",
        tier: obj.tier
      });
    } catch {
      // skip malformed line
    }
  }
  return events;
}

export async function registerMetricsRoutes(app: FastifyInstance): Promise<void> {
  /** GET /metrics/ddd */
  app.get("/metrics/ddd", async (req: FastifyRequest, reply: FastifyReply) => {
    const parsed = QuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_query", issues: parsed.error.issues });
    }
    const { hospitalId, dddTableVersion } = parsed.data;
    let period: MetricsPeriod;
    try {
      period = parsePeriod(parsed.data.period);
    } catch (err) {
      return reply.code(400).send({ error: "invalid_period", message: (err as Error).message });
    }

    // 校验 dddTableVersion 存在
    const table = loadDddMap(DEFAULT_SEED_DIR);
    if (!table.maps[dddTableVersion]) {
      return reply
        .code(400)
        .send({ error: "unknown_ddd_table_version", version: dddTableVersion });
    }

    const events = loadEventsFromSeed(DEFAULT_SEED_DIR);
    const m = aggregateMetrics(hospitalId, period, dddTableVersion, events, DEFAULT_SEED_DIR);
    return reply.send({
      hospital_id: m.hospital_id,
      period: m.period,
      ddd_table_version: m.ddd_table_version,
      total_orders: m.total_orders,
      total_ddds: m.total_ddds,
      antibiotic_usage_count: m.antibiotic_usage_count,
      antibiotic_usage_rate: m.antibiotic_usage_rate,
      aud: m.aud,
      by_tier: m.by_tier,
      by_atc: m.by_atc
    });
  });

  /** GET /metrics/usage */
  app.get("/metrics/usage", async (req: FastifyRequest, reply: FastifyReply) => {
    const parsed = QuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_query", issues: parsed.error.issues });
    }
    const { hospitalId, dddTableVersion } = parsed.data;
    let period: MetricsPeriod;
    try {
      period = parsePeriod(parsed.data.period);
    } catch (err) {
      return reply.code(400).send({ error: "invalid_period", message: (err as Error).message });
    }
    const events = loadEventsFromSeed(DEFAULT_SEED_DIR);
    const m = aggregateMetrics(hospitalId, period, dddTableVersion, events, DEFAULT_SEED_DIR);
    return reply.send({
      hospital_id: m.hospital_id,
      period: m.period,
      ddd_table_version: m.ddd_table_version,
      antibiotic_usage_rate: m.antibiotic_usage_rate,
      antibiotic_usage_count: m.antibiotic_usage_count,
      special_usage_rate:
        m.total_orders > 0 ? (m.by_tier.special?.orders ?? 0) / m.total_orders : 0,
      restricted_usage_rate:
        m.total_orders > 0 ? (m.by_tier.restricted?.orders ?? 0) / m.total_orders : 0
    });
  });

  /** GET /metrics/compare?hospitalIds=h1,h2,h3&period=...&dddTableVersion=... */
  app.get("/metrics/compare", async (req: FastifyRequest, reply: FastifyReply) => {
    const parsed = CompareQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_query", issues: parsed.error.issues });
    }
    const hospitalIds = parsed.data.hospitalIds
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (hospitalIds.length === 0) {
      return reply.code(400).send({ error: "hospitalIds_required" });
    }
    let period: MetricsPeriod;
    try {
      period = parsePeriod(parsed.data.period);
    } catch (err) {
      return reply.code(400).send({ error: "invalid_period", message: (err as Error).message });
    }
    const events = loadEventsFromSeed(DEFAULT_SEED_DIR);
    const cmp = aggregateCompare(
      hospitalIds,
      period,
      parsed.data.dddTableVersion,
      events,
      DEFAULT_SEED_DIR
    );
    return reply.send(cmp);
  });

  /** GET /metrics/cache-stats → 监控 / 调试端点 */
  app.get("/metrics/cache-stats", async (_req: FastifyRequest, reply: FastifyReply) => {
    const stats = getMetricsCacheStats();
    return reply.send({
      backend: "memory",
      ttl_ms: 5 * 60 * 1000,
      ...stats
    });
  });
}