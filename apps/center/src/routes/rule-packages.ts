/**
 * antibiotic-rule-fleet · 规则包 Fastify 路由（Task #4）
 *
 * 端点：
 *  POST /api/v1/rule-packages             创建（DSL → 双签核 → sealed）→ 保存
 *  POST /api/v1/rule-packages/:id/sign    签核（双签核 DSL 重建 → sealed）
 *  POST /api/v1/rule-packages/:id/distribute 触发分发（scheduleDistribution）
 *  GET  /api/v1/rule-packages/:id         获取
 *  GET  /api/v1/distribution/:id/ack-summary 回执聚合
 *  POST /api/v1/distribution/:id/ack      agent 端回执 webhook（便于集成测试）
 *  GET  /api/v1/rule-packages             列表
 *
 * 业务流：
 *  POST 创建 → 双签核内存构造 → 写入 rule_packages（state=sealed）
 *  POST sign → 仅用于「draft 状态半成品补签」；本路由 Task #4 范围内为可选，保留签名构造入口
 *  POST distribute → 读取 sealed pkg → 触发 scheduleDistribution → 落库 distribution + acks
 *  GET ack-summary → 聚合 ack 表
 */

import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  buildRulePackage,
  generateMockKeypairSm2,
  generateMockKeypairRsa256,
  type SealedRulePackage,
} from "../domain/signer.js";
import {
  scheduleDistribution,
  ackSummary,
  recordAck,
  type MemberHospital,
  type AckEnvelope,
} from "../domain/distribution.js";
import type { Repo } from "../infra/db.js";
import { newId } from "../infra/db.js";
import {
  PRESCRIBER_QUAL_CODES,
  type RulePackage,
} from "../domain/rule-dsl.js";

// ---------------------------------------------------------------------------
// 请求体 schema
// ---------------------------------------------------------------------------

const PrescriberQualSchema = z.enum(PRESCRIBER_QUAL_CODES);

const EntrySchema = z.object({
  atc5: z.string().regex(/^[A-Z]\d{2}[A-Z]{2}\d{2}$/),
  generic_name: z.string().min(1),
  tier: z.enum(["non_restricted", "restricted", "special"]),
  allowed_quals: z.array(PrescriberQualSchema).min(1),
  notes: z.string().optional(),
});

const CreateRulePackageBody = z.object({
  version: z.string().regex(/^v\d{4}\.\d{1,3}$/),
  ddd_table_version: z.string().regex(/^v\d{4}\.\d{1,3}$/),
  effective_at: z.string(),
  source_template_ref: z.string().min(1),
  entries: z.array(EntrySchema).min(1),
  pharmacy_signer: z.object({
    signer_id: z.string(),
    display_name: z.string(),
    algorithm: z.enum(["sm2", "rsa256-fallback"]).default("sm2"),
  }),
  medical_signer: z.object({
    signer_id: z.string(),
    display_name: z.string(),
    algorithm: z.enum(["sm2", "rsa256-fallback"]).default("sm2"),
  }),
});

const DistributeBody = z.object({
  members: z.array(
    z.object({
      hospital_id: z.string(),
      name: z.string(),
      adapter_type: z.string(),
      channel_priority: z.array(z.string()).min(1),
    }),
  ).min(1),
  ackTimeoutMs: z.number().int().positive().optional(),
  retryAttempts: z.number().int().min(0).max(5).optional(),
  channel_name: z.string().default("mock"),
});

const AckBody = z.object({
  pkg_id: z.string(),
  hospital_id: z.string(),
  status: z.enum(["ok", "failed", "timeout"]),
  error_code: z.string().optional(),
  error_message: z.string().optional(),
  latency_ms: z.number().int().nonnegative().optional(),
});

// ---------------------------------------------------------------------------
// 通道选择（路由层为单元可测起见使用 mock 通道；Task #5 引入 MQTT/HTTPS/satellite_mock 实现）
// ---------------------------------------------------------------------------

import {
  BaseChannelAdapter,
  type ChannelAdapter,
  type ChannelHealth,
} from "../infra/adapters/channel.js";
import type { PublishContext } from "../domain/distribution.js";

class MockChannelAdapter extends BaseChannelAdapter {
  readonly name = "mock";
  readonly mock = true;
  private failOnce = false;

  /** 测试用：模拟一次失败 */
  setFailOnce(): void {
    this.failOnce = true;
  }

  async publish(
    _ctx: PublishContext,
  ): Promise<{ delivered: boolean; reason?: string }> {
    if (this.failOnce) {
      this.failOnce = false;
      return { delivered: false, reason: "mock fail-once" };
    }
    return { delivered: true };
  }

  async health(): Promise<ChannelHealth> {
    return {
      channel: this.name,
      available: true,
      latency_ms: 0,
      packet_loss: 0,
      last_check: new Date().toISOString(),
    };
  }
}

const channelRegistry = new Map<string, ChannelAdapter>();
channelRegistry.set("mock", new MockChannelAdapter());

export function registerChannel(name: string, adapter: ChannelAdapter): void {
  channelRegistry.set(name, adapter);
}

export function getChannel(name: string): ChannelAdapter {
  const ch = channelRegistry.get(name);
  if (!ch) throw new Error(`channel ${name} not registered`);
  return ch;
}

export function getMockChannelForTest(): MockChannelAdapter {
  const ch = channelRegistry.get("mock");
  if (!(ch instanceof MockChannelAdapter)) {
    throw new Error("mock channel not registered");
  }
  return ch;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export interface RulePackagesRouteDeps {
  repo: Repo;
}

export const rulePackagesRoutes: FastifyPluginAsync<RulePackagesRouteDeps> = async (
  app: FastifyInstance,
  opts,
) => {
  const repo = opts.repo;

  // POST /api/v1/rule-packages — 创建 + 双签核
  app.post("/api/v1/rule-packages", async (req, reply) => {
    const parseResult = CreateRulePackageBody.safeParse(req.body);
    if (!parseResult.success) {
      return reply.code(400).send({
        error: "BAD_REQUEST",
        details: parseResult.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
    }
    const body = parseResult.data;

    // 1) 构造 DSL（rule_package_id UUID v4 由服务端生成）
    const dsl = {
      rule_package_id: randomUUID(),
      version: body.version,
      ddd_table_version: body.ddd_table_version,
      effective_at: body.effective_at,
      source_template_ref: body.source_template_ref,
      entries: body.entries,
      prev_version_ref: null,
      rollback_of: null,
    };

    // 2) 生成 mock 密钥对（demo / 单测使用）
    const phKP =
      body.pharmacy_signer.algorithm === "sm2"
        ? generateMockKeypairSm2()
        : generateMockKeypairRsa256();
    const mdKP =
      body.medical_signer.algorithm === "sm2"
        ? generateMockKeypairSm2()
        : generateMockKeypairRsa256();

    // 3) 双签核 → sealed RulePackage
    let sealed: SealedRulePackage;
    try {
      sealed = buildRulePackage(
        dsl,
        { ...body.pharmacy_signer, private_key: phKP.private_key },
        { ...body.medical_signer, private_key: mdKP.private_key },
        { actor: "system" },
      );
    } catch (e) {
      return reply.code(422).send({
        error: "BUILD_FAILED",
        message: e instanceof Error ? e.message : String(e),
      });
    }

    // 4) 持久化
    await repo.saveRulePackage({
      id: sealed.rule_package_id,
      version: sealed.version,
      ddd_table_version: sealed.ddd_table_version,
      state: sealed.state,
      payload: sealed,
    });

    return reply.code(201).send({
      id: sealed.rule_package_id,
      version: sealed.version,
      state: sealed.state,
      package_hash_sm3: sealed.package_hash_sm3,
      sealed_at: sealed.sealed_at,
    });
  });

  // GET /api/v1/rule-packages — 列表
  app.get("/api/v1/rule-packages", async (_req, reply) => {
    const rows = await repo.listRulePackages(100);
    return reply.send({
      items: rows.map((r) => ({
        id: r.id,
        version: r.version,
        state: r.state,
        ddd_table_version: r.ddd_table_version,
        created_at: r.created_at,
      })),
      total: rows.length,
    });
  });

  // GET /api/v1/rule-packages/:id
  app.get<{ Params: { id: string } }>(
    "/api/v1/rule-packages/:id",
    async (req, reply) => {
      const row = await repo.getRulePackage(req.params.id);
      if (!row) return reply.code(404).send({ error: "NOT_FOUND" });
      return reply.send({
        id: row.id,
        version: row.version,
        state: row.state,
        ddd_table_version: row.ddd_table_version,
        created_at: row.created_at,
        package: row.payload,
      });
    },
  );

  // POST /api/v1/rule-packages/:id/distribute
  app.post<{ Params: { id: string } }>(
    "/api/v1/rule-packages/:id/distribute",
    async (req, reply) => {
      const parseResult = DistributeBody.safeParse(req.body);
      if (!parseResult.success) {
        return reply.code(400).send({
          error: "BAD_REQUEST",
          details: parseResult.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        });
      }
      const body = parseResult.data;

      const row = await repo.getRulePackage(req.params.id);
      if (!row) return reply.code(404).send({ error: "NOT_FOUND" });
      if (row.state !== "sealed" && row.state !== "distributing") {
        return reply.code(409).send({
          error: "INVALID_STATE",
          message: `cannot distribute from state ${row.state}`,
        });
      }

      const pkg = row.payload as SealedRulePackage;

      // 推进 sealed → distributing（如尚未）
      if (pkg.state === "sealed") {
        pkg.state = "distributing";
        await repo.updateRulePackageState(pkg.rule_package_id, "distributing");
      }

      const members: MemberHospital[] = body.members;
      const channel = getChannel(body.channel_name);

      const result = await scheduleDistribution(pkg, members, channel, repo, {
        ackTimeoutMs: body.ackTimeoutMs,
        retryAttempts: body.retryAttempts,
      });

      return reply.code(202).send({
        distribution_id: result.distribution_id,
        pkg_id: pkg.rule_package_id,
        member_count: members.length,
        status: result.distribution.status,
        per_member: result.statuses.map((s) => ({
          hospital_id: s.hospital_id,
          status: s.status,
          error_code: s.error_code,
          latency_ms: s.latency_ms,
        })),
      });
    },
  );

  // GET /api/v1/distribution/:id/ack-summary
  app.get<{ Params: { id: string } }>(
    "/api/v1/distribution/:id/ack-summary",
    async (req, reply) => {
      try {
        const summary = await ackSummary(req.params.id, repo);
        return reply.send(summary);
      } catch (e) {
        if (e instanceof Error && e.message.includes("not found")) {
          return reply.code(404).send({ error: "NOT_FOUND" });
        }
        throw e;
      }
    },
  );

  // POST /api/v1/distribution/:id/ack — agent 端回执 webhook
  app.post<{ Params: { id: string } }>(
    "/api/v1/distribution/:id/ack",
    async (req, reply) => {
      const parseResult = AckBody.safeParse(req.body);
      if (!parseResult.success) {
        return reply.code(400).send({
          error: "BAD_REQUEST",
          details: parseResult.error.issues,
        });
      }
      const env: AckEnvelope = parseResult.data;
      const row = await repo.saveAck({
        distribution_id: req.params.id,
        pkg_id: env.pkg_id,
        hospital_id: env.hospital_id,
        status: env.status,
        error_code: env.error_code ?? null,
        error_message: env.error_message ?? null,
        latency_ms: env.latency_ms ?? null,
      });
      return reply.code(201).send({
        id: row.id,
        distribution_id: row.distribution_id,
        status: row.status,
      });
    },
  );
};

// ---------------------------------------------------------------------------
// Helper：供 route 外部（如集成测试）直接调用 recordAck
// ---------------------------------------------------------------------------

export { recordAck };
export type { RulePackage };