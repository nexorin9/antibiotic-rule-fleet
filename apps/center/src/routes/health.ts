/**
 * antibiotic-rule-fleet · 通道健康路由（Task #17 · M2）
 *
 * 端点：
 *  - GET /channels/health   → 最新一次所有通道健康快照
 *  - GET /channels/health/:channel → 某通道历史快照（默认 50 条）
 *  - POST /channels/health/check   → 立即触发一次轮询（运维手动触发）
 *
 * 设计：
 *  - Fastify 路由（与 rule-packages.ts 等风格一致）
 *  - ChannelRegistry + HealthMonitor 通过 fastify.decorate 注入
 *  - 返回 JSON：{ channels: ChannelScoreSnapshot[], checked_at, run_state }
 */

import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { getDefaultHealthMonitor } from "../infra/health-monitor.js";
import type { ChannelRegistry } from "../domain/channel-scheduler.js";

// ---------------------------------------------------------------------------
// 装饰器扩展（中心 index.ts 启动时调用 registerHealthRoutes(app, registry)）
// ---------------------------------------------------------------------------

declare module "fastify" {
  interface FastifyInstance {
    channelRegistry?: ChannelRegistry;
    healthMonitor?: ReturnType<typeof getDefaultHealthMonitor>;
  }
}

export interface HealthRouteDeps {
  registry: ChannelRegistry;
  monitor?: ReturnType<typeof getDefaultHealthMonitor>;
}

export function registerHealthDecorators(
  app: FastifyInstance,
  deps: HealthRouteDeps,
): void {
  app.decorate("channelRegistry", deps.registry);
  app.decorate("healthMonitor", deps.monitor ?? null);
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

export const healthRoutes: FastifyPluginAsync = async (app) => {
  // GET /channels/health
  app.get("/channels/health", async (_req, reply) => {
    const monitor = app.healthMonitor ?? getDefaultHealthMonitor();
    if (!monitor) {
      // 没有 monitor：兜底走 registry 实时 snapshot
      const registry = app.channelRegistry;
      if (!registry) {
        reply.code(503);
        return { error: "channel registry not initialized" };
      }
      const { snapshotAllChannels } = await import("../domain/channel-scheduler.js");
      const snapshots = await snapshotAllChannels(registry);
      return {
        channels: snapshots,
        checked_at: new Date().toISOString(),
        run_state: "no_monitor",
      };
    }
    return {
      channels: monitor.getLatestSnapshots(),
      checked_at: new Date().toISOString(),
      run_state: monitor.isRunning() ? "running" : "stopped",
    };
  });

  // GET /channels/health/:channel
  app.get<{ Params: { channel: string } }>(
    "/channels/health/:channel",
    async (req, reply) => {
      const monitor = app.healthMonitor ?? getDefaultHealthMonitor();
      if (!monitor) {
        reply.code(503);
        return { error: "health monitor not initialized" };
      }
      const { channel } = req.params;
      const rows = monitor.getHistory(channel, 50);
      return {
        channel,
        count: rows.length,
        rows: rows.map((r) => ({
          id: r.id,
          available: r.available,
          latency_ms: r.latency_ms,
          packet_loss: r.packet_loss,
          score: r.score,
          error: r.error,
          checked_at: r.checked_at,
        })),
      };
    },
  );

  // POST /channels/health/check
  app.post("/channels/health/check", async (_req, reply) => {
    const monitor = app.healthMonitor ?? getDefaultHealthMonitor();
    if (!monitor) {
      reply.code(503);
      return { error: "health monitor not initialized" };
    }
    const snapshots = await monitor.tick();
    return {
      triggered_at: new Date().toISOString(),
      count: snapshots.length,
      channels: snapshots,
    };
  });
};
