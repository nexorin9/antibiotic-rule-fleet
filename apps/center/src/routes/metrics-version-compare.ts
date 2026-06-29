/**
 * antibiotic-rule-fleet · 多口径版本对比 路由（Task #36 · M6）
 *
 * 端点：
 *  - GET /metrics/compare-versions
 *      ?hospitalId=H001&v1=v2025.18&v2=v2026.27&period=...
 *      → VersionDiff（顶层指标 + ATC 级 diff）
 *  - GET /metrics/compare-versions/available
 *      → 列出 seed 目录可用版本（用于版本切换器）
 *  - GET /metrics/compare-versions/matrix
 *      ?hospitalIds=H001,H002,H003&versions=v2025.18,v2026.27&period=...
 *      → HospitalVersionMatrix（多院区 × 多版本）
 *  - GET /metrics/compare-versions/changelog?version=v2026.27
 *      → 来自 atc_ddd_map.json 的 _note 字段（占位）
 *
 * 设计：
 *  - 与 metrics.ts 共享 events 加载方式
 *  - 默认 period = 2026 全年；period 解析复用 metrics.ts 风格
 *  - 反拟真纪律：hospital_id 占位；无真实 patient_id / order_id
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import {
  compareVersions,
  compareAcrossHospitals,
  listAvailableVersions,
  versionChangelog,
  VersionCompareError,
  type MetricsPeriod
} from "../domain/metrics-version-compare.js";
import { type AntibioticOrderEvent } from "../domain/ddd.js";

const DEFAULT_SEED_DIR = resolve(process.cwd(), "..", "..", "seed");

const PeriodSchema = z
  .object({
    from: z.string().min(8),
    to: z.string().min(8)
  })
  .refine((p) => p.from <= p.to, { message: "from must be <= to" });

const CompareQuerySchema = z.object({
  hospitalId: z.string().min(1),
  v1: z.string().min(1).default("v2025.18"),
  v2: z.string().min(1).default("v2026.27"),
  period: z.string().optional()
});

const MatrixQuerySchema = z.object({
  hospitalIds: z.string().min(1),
  versions: z.string().min(1).default("v2025.18,v2026.27"),
  period: z.string().optional()
});

const ChangelogQuerySchema = z.object({
  version: z.string().min(1)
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

export async function registerVersionCompareRoutes(
  app: FastifyInstance
): Promise<void> {
  // GET /metrics/compare-versions
  app.get("/metrics/compare-versions", async (req: FastifyRequest, reply: FastifyReply) => {
    const parsed = CompareQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_query", issues: parsed.error.issues });
    }
    const { hospitalId, v1, v2 } = parsed.data;
    let period: MetricsPeriod;
    try {
      period = parsePeriod(parsed.data.period);
    } catch (err) {
      return reply.code(400).send({ error: "invalid_period", message: (err as Error).message });
    }
    if (v1 === v2) {
      return reply.code(400).send({ error: "v1_eq_v2", message: "v1 and v2 must be different" });
    }
    const events = loadEventsFromSeed(DEFAULT_SEED_DIR);
    try {
      const diff = compareVersions(v1, v2, hospitalId, period, events, DEFAULT_SEED_DIR);
      return reply.send(diff);
    } catch (err) {
      if (err instanceof VersionCompareError) {
        const code = err.code === "UNKNOWN_VERSION" ? 400 : 400;
        return reply.code(code).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  // GET /metrics/compare-versions/available
  app.get(
    "/metrics/compare-versions/available",
    async (_req: FastifyRequest, reply: FastifyReply) => {
      const versions = listAvailableVersions(DEFAULT_SEED_DIR);
      return reply.send({
        versions,
        current: versions.includes("v2026.27") ? "v2026.27" : versions[0] ?? null,
        count: versions.length
      });
    }
  );

  // GET /metrics/compare-versions/matrix
  app.get(
    "/metrics/compare-versions/matrix",
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = MatrixQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_query", issues: parsed.error.issues });
      }
      const hospitalIds = parsed.data.hospitalIds
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const versions = parsed.data.versions
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (hospitalIds.length === 0) {
        return reply.code(400).send({ error: "hospitalIds_required" });
      }
      if (versions.length === 0) {
        return reply.code(400).send({ error: "versions_required" });
      }
      let period: MetricsPeriod;
      try {
        period = parsePeriod(parsed.data.period);
      } catch (err) {
        return reply
          .code(400)
          .send({ error: "invalid_period", message: (err as Error).message });
      }
      const events = loadEventsFromSeed(DEFAULT_SEED_DIR);
      try {
        const matrix = compareAcrossHospitals(
          hospitalIds,
          period,
          versions,
          events,
          DEFAULT_SEED_DIR
        );
        return reply.send(matrix);
      } catch (err) {
        if (err instanceof VersionCompareError) {
          return reply.code(400).send({ error: err.code, message: err.message });
        }
        throw err;
      }
    }
  );

  // GET /metrics/compare-versions/changelog
  app.get(
    "/metrics/compare-versions/changelog",
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = ChangelogQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_query", issues: parsed.error.issues });
      }
      const note = versionChangelog(DEFAULT_SEED_DIR, parsed.data.version);
      return reply.send({ version: parsed.data.version, note });
    }
  );
}
