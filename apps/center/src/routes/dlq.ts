/**
 * antibiotic-rule-fleet · 分发死信队列 REST 路由（Task #6 · M2）
 *
 * 端点：
 *  GET  /api/v1/dlq                       列表（支持 status / hospital_id / pkg_id / distribution_id / limit）
 *  GET  /api/v1/dlq/summary               按 status 聚合计数
 *  GET  /api/v1/dlq/:id                   单条详情
 *  POST /api/v1/dlq/:id/replay            手动 replay（使用请求体传入 channel/member/pkg）
 *  POST /api/v1/dlq/sweep                 推进器扫描（abandoned 标记 + due_for_replay 计数）
 *
 * replay 协议：
 *  body: {
 *    channel:  { name: string, publish: (ctx) => Promise<{ delivered, reason? }> }
 *    member:   { hospital_id, name, adapter_type, channel_priority }
 *    pkg:      SealedRulePackage
 *  }
 *  注：实际生产中 channel 来自 channelRegistry；本路由支持调用方在 body 内指定
 *  channel adapter 实现，便于 e2e / 单元测试灵活注入；生产调用方通常传 name +
 *  getChannel(name) 解析后的 channel。
 */

import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { Repo, DlqStatus } from "../infra/db.js";
import {
  listDlq,
  getDlq,
  replayDlq,
  sweepDlq,
  DlqError,
} from "../domain/dlq.js";
import type {
  ChannelAdapter,
  MemberHospital,
} from "../domain/distribution.js";
import type { SealedRulePackage } from "../domain/signer.js";

// ---------------------------------------------------------------------------
// zod schema
// ---------------------------------------------------------------------------

const DlqStatusSchema = z.enum(["pending", "replaying", "replayed", "abandoned"]);

const ListDlqQuery = z.object({
  status: DlqStatusSchema.optional(),
  hospital_id: z.string().optional(),
  pkg_id: z.string().optional(),
  distribution_id: z.string().optional(),
  limit: z.coerce.number().int().positive().max(500).optional(),
});

const MemberSchema = z.object({
  hospital_id: z.string().min(1),
  name: z.string().min(1),
  adapter_type: z.string().min(1),
  channel_priority: z.array(z.string().min(1)).min(1),
});

const ReplayBody = z.object({
  channel: z.object({
    name: z.string().min(1),
    /** 调用方必须传入 publish 函数；接口签名对齐 ChannelAdapter.publish */
    publish: z.unknown(),
  }),
  member: MemberSchema,
  pkg: z.unknown(), // 运行时由 SealedRulePackage 类型守卫校验
});

// ---------------------------------------------------------------------------
// 类型守卫：SealedRulePackage
// ---------------------------------------------------------------------------

function isSealedRulePackage(x: unknown): x is SealedRulePackage {
  if (typeof x !== "object" || x === null) return false;
  const r = x as Record<string, unknown>;
  return (
    typeof r.rule_package_id === "string" &&
    typeof r.version === "string" &&
    typeof r.ddd_table_version === "string" &&
    typeof r.package_hash_sm3 === "string" &&
    Array.isArray(r.entries) &&
    typeof r.state === "string" &&
    typeof r.signers === "object"
  );
}

function isPublishFn(x: unknown): x is ChannelAdapter["publish"] {
  return typeof x === "function";
}

// ---------------------------------------------------------------------------
// 路由 plugin
// ---------------------------------------------------------------------------

export interface DlqRouteDeps {
  repo: Repo;
  /** 提供 channel 解析（生产中应注入；本路由默认从 rule-packages 的 channelRegistry 复用） */
  resolveChannel?: (name: string) => ChannelAdapter | undefined;
  /** 获取 rule package 快照（replay 时需要 pkg） */
  resolveRulePackage?: (id: string) => Promise<SealedRulePackage | null>;
}

export const dlqRoutes: FastifyPluginAsync<DlqRouteDeps> = async (
  app: FastifyInstance,
  opts,
) => {
  const repo = opts.repo;
  const resolveChannel = opts.resolveChannel;
  const resolveRulePackage = opts.resolveRulePackage;

  // GET /api/v1/dlq/summary — 计数聚合
  app.get("/api/v1/dlq/summary", async (_req, reply) => {
    const counts = await repo.countDlqByStatus();
    return reply.send({
      counts,
      total: counts.pending + counts.replaying + counts.replayed + counts.abandoned,
      generated_at: new Date().toISOString(),
    });
  });

  // GET /api/v1/dlq — 列表
  app.get("/api/v1/dlq", async (req, reply) => {
    const parsed = ListDlqQuery.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "BAD_REQUEST",
        details: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
    }
    const q = parsed.data;
    const items = await listDlq(
      {
        status: q.status as DlqStatus | undefined,
        hospital_id: q.hospital_id,
        pkg_id: q.pkg_id,
        distribution_id: q.distribution_id,
        limit: q.limit,
      },
      repo,
    );
    return reply.send({ items, total: items.length });
  });

  // GET /api/v1/dlq/:id — 详情
  app.get<{ Params: { id: string } }>("/api/v1/dlq/:id", async (req, reply) => {
    try {
      const entry = await getDlq(req.params.id, repo);
      return reply.send(entry);
    } catch (e) {
      if (e instanceof DlqError && e.code === "NOT_FOUND") {
        return reply.code(404).send({ error: "NOT_FOUND" });
      }
      throw e;
    }
  });

  // POST /api/v1/dlq/:id/replay — 手动重放
  app.post<{ Params: { id: string } }>("/api/v1/dlq/:id/replay", async (req, reply) => {
    const parsed = ReplayBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "BAD_REQUEST",
        details: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
    }
    const body = parsed.data;

    // 类型守卫
    if (!isPublishFn(body.channel.publish)) {
      return reply.code(400).send({
        error: "BAD_REQUEST",
        message: "channel.publish must be a function",
      });
    }
    if (!isSealedRulePackage(body.pkg)) {
      return reply.code(400).send({
        error: "BAD_REQUEST",
        message: "pkg is not a valid SealedRulePackage",
      });
    }

    // 若调用方未在 body.channel.publish 注入，则尝试通过 resolveChannel 解析
    let channelForReplay: ChannelAdapter | undefined;
    if (body.channel.publish && typeof body.channel.publish === "function") {
      // 已经在 body 注入 publish，直接包装
      channelForReplay = {
        name: body.channel.name,
        publish: body.channel.publish,
      };
    } else if (resolveChannel) {
      channelForReplay = resolveChannel(body.channel.name);
    }

    if (!channelForReplay) {
      return reply.code(400).send({
        error: "BAD_REQUEST",
        message: "channel not resolved; provide channel.publish in body or configure resolveChannel",
      });
    }

    // 如果 pkg 是空壳（如只传了 rule_package_id），尝试通过 resolveRulePackage 拉取完整 payload
    let pkg = body.pkg;
    if (resolveRulePackage && (!pkg.entries || (pkg.entries as unknown[]).length === 0)) {
      const full = await resolveRulePackage(pkg.rule_package_id);
      if (full) pkg = full;
    }

    try {
      const result = await replayDlq(
        req.params.id,
        {
          channel: channelForReplay,
          member: body.member as MemberHospital,
          pkg: pkg as SealedRulePackage,
        },
        repo,
      );
      return reply.code(result.delivered ? 200 : 502).send({
        dlq_id: result.entry.id,
        delivered: result.delivered,
        reason: result.reason,
        entry: result.entry,
      });
    } catch (e) {
      if (e instanceof DlqError) {
        if (e.code === "NOT_FOUND") {
          return reply.code(404).send({ error: "NOT_FOUND" });
        }
        if (e.code === "ALREADY_REPLAYED") {
          return reply.code(409).send({ error: e.code, message: e.message });
        }
      }
      throw e;
    }
  });

  // POST /api/v1/dlq/sweep — 推进器扫描
  app.post("/api/v1/dlq/sweep", async (_req, reply) => {
    const result = await sweepDlq(repo);
    return reply.send(result);
  });
};