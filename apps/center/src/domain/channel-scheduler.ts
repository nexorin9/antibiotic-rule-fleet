/**
 * antibiotic-rule-fleet · 多通道调度器（Task #17 · M2）
 *
 * 设计目标：
 *  - pickChannel(hospitalId, ctx)：从 channelRegistry 中按"优先级 + 健康度评分"
 *    选出一条 ChannelAdapter
 *  - 健康度评分（healthScore）：
 *      available=false     → -Infinity（直接淘汰）
 *      available=true      → base - α*latency - β*packet_loss
 *    base = 100，α = 0.1 (latency_ms)，β = 100 (packet_loss)
 *    也支持 ctx 中可调用的"强制降级"语义（如 ctx.preferOffline=true → 优先 offline_usb）
 *  - 调度状态机（pickChannel 内）：
 *      1) 取 memberPriority（hospital 自定义）
 *      2) 按 memberPriority 顺序遍历；可用 + score > 0 立即返回
 *      3) 全部不可用时，调用 pickFallbackChannel → 取最佳 mock 或回退通道
 *  - 与 channel.ts 的 ChannelHealth / ChannelAdapter 完全解耦：
 *      调度器只依赖 health() 输出；不假设具体实现
 *
 * 集成：
 *  - distribution.ts 在每次 publish 之前调用 pickChannel 获取适配器
 *  - 路由层 routes/rule-packages.ts 通过 ChannelRegistry 注入默认调度器
 *  - 健康检查 health-monitor.ts 调用 getChannelScore（用于 dashboard 展示）
 */

import type { ChannelAdapter, ChannelHealth } from "../infra/adapters/channel.js";
import {
  resolvePriorityForHospital,
  type ParsedChannelConfig,
  type SupportedChannel,
} from "../infra/adapters/channel-config.js";

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 评分公式：score = 100 - 0.1*latency_ms - 100*packet_loss */
export const SCORE_BASE = 100;
export const SCORE_LATENCY_PENALTY = 0.1;
export const SCORE_LOSS_PENALTY = 100;

/** 评分低于此值视为"几乎不可用"；调度器会自动尝试下一优先级 */
export const SCORE_DEGRADED_THRESHOLD = 20;

// ---------------------------------------------------------------------------
// 调度上下文
// ---------------------------------------------------------------------------

export interface ChannelSchedulerContext {
  /** 强制使用某条通道（绕过优先级 / 健康度；多用于运维/演练） */
  forceChannel?: SupportedChannel;
  /** 强制优先使用 offline 通道（断网演练） */
  preferOffline?: boolean;
  /** 强制不选某条通道 */
  excludeChannels?: SupportedChannel[];
  /** 调用方注入的当前时间（测试用） */
  now?: () => Date;
}

// ---------------------------------------------------------------------------
// 通道注册表
// ---------------------------------------------------------------------------

export class ChannelRegistry {
  private readonly map = new Map<string, ChannelAdapter>();

  /** 注册一个 ChannelAdapter（同 name 覆盖） */
  register(adapter: ChannelAdapter): void {
    this.map.set(adapter.name, adapter);
  }

  /** 移除 */
  unregister(name: string): boolean {
    return this.map.delete(name);
  }

  /** 按名称取 */
  get(name: string): ChannelAdapter | undefined {
    return this.map.get(name);
  }

  /** 列出全部 */
  list(): ChannelAdapter[] {
    return [...this.map.values()];
  }

  /** 列出全部名称（便于 dashboard） */
  names(): string[] {
    return [...this.map.keys()];
  }

  /** 清理（测试 teardown） */
  clear(): void {
    this.map.clear();
  }
}

// ---------------------------------------------------------------------------
// 评分函数
// ---------------------------------------------------------------------------

/**
 * 给定 ChannelHealth → 健康度评分（0..100；-Infinity 表示不可用）
 *  - available=false → 不可用，调度器应降级
 *  - latency_ms 越高，评分越低
 *  - packet_loss 越高，评分越低
 */
export function computeHealthScore(health: ChannelHealth): number {
  if (!health.available) {
    return Number.NEGATIVE_INFINITY;
  }
  const score =
    SCORE_BASE -
    SCORE_LATENCY_PENALTY * Math.max(0, health.latency_ms) -
    SCORE_LOSS_PENALTY * Math.max(0, Math.min(1, health.packet_loss));
  return Math.max(0, score);
}

// ---------------------------------------------------------------------------
// pickChannel 主入口
// ---------------------------------------------------------------------------

export interface PickChannelResult {
  /** 选中的 ChannelAdapter；null 表示无任何可用通道 */
  adapter: ChannelAdapter | null;
  /** 选中原因（便于日志 / dashboard） */
  reason: string;
  /** 各候选通道的评分（仅成功路径返回；失败路径返回 null） */
  candidates?: Array<{
    name: string;
    score: number;
    available: boolean;
    latency_ms: number;
    packet_loss: number;
  }>;
}

/**
 * 给定 hospitalId + 调度上下文 → 从 registry 中选出一条通道
 *  - 评分按"医院优先级 → 同优先级内健康度"双层
 *  - 全部不可用 → 返回 adapter=null，reason=ALL_UNAVAILABLE
 */
export async function pickChannel(
  hospitalId: string,
  ctx: ChannelSchedulerContext,
  registry: ChannelRegistry,
  parsed: ParsedChannelConfig,
): Promise<PickChannelResult> {
  // 1) 强制通道：直接返回（如有且注册）
  if (ctx.forceChannel) {
    const forced = registry.get(ctx.forceChannel);
    if (forced) {
      return {
        adapter: forced,
        reason: `force_channel:${ctx.forceChannel}`,
      };
    }
    return {
      adapter: null,
      reason: `force_channel:${ctx.forceChannel} not registered`,
    };
  }

  // 2) preferOffline 模式：仅在所有"主通道"不可用时降级到 offline_usb
  if (ctx.preferOffline) {
    const offline = registry.get("offline_usb");
    if (offline) {
      return { adapter: offline, reason: "prefer_offline" };
    }
  }

  // 3) 解析该医院的通道优先级
  const memberPriority = resolvePriorityForHospital(hospitalId, parsed);
  const exclude = new Set(ctx.excludeChannels ?? []);

  const candidates: PickChannelResult["candidates"] = [];

  for (const name of memberPriority) {
    if (exclude.has(name)) continue;
    const adapter = registry.get(name);
    if (!adapter) continue;

    let health: ChannelHealth;
    try {
      health = await adapter.health();
    } catch {
      candidates?.push({
        name,
        score: Number.NEGATIVE_INFINITY,
        available: false,
        latency_ms: 0,
        packet_loss: 0,
      });
      continue;
    }

    const score = computeHealthScore(health);
    candidates?.push({
      name,
      score,
      available: health.available,
      latency_ms: health.latency_ms,
      packet_loss: health.packet_loss,
    });

    if (health.available && score >= SCORE_DEGRADED_THRESHOLD) {
      return {
        adapter,
        reason: `priority[${memberPriority.indexOf(name)}]:${name}/score=${score.toFixed(1)}`,
        candidates,
      };
    }
  }

  // 4) 全部不可用 → 选 fallback：satellite_mock 优先（H006 已示范可用），次选 offline_usb
  const fallbackOrder: SupportedChannel[] = [
    "satellite_mock",
    "offline_usb",
    "https",
    "mqtt",
  ];
  for (const name of fallbackOrder) {
    if (exclude.has(name)) continue;
    const adapter = registry.get(name);
    if (!adapter) continue;
    // 仍然要求 health.available=true
    try {
      const h = await adapter.health();
      if (h.available) {
        return {
          adapter,
          reason: `fallback:${name}/all_priority_unavailable`,
          candidates,
        };
      }
    } catch {
      // 继续找下一个
    }
  }

  return {
    adapter: null,
    reason: "ALL_UNAVAILABLE",
    candidates,
  };
}

// ---------------------------------------------------------------------------
// 辅助：批量获取所有通道健康快照（用于 dashboard / 监控）
// ---------------------------------------------------------------------------

export interface ChannelScoreSnapshot {
  name: string;
  available: boolean;
  latency_ms: number;
  packet_loss: number;
  score: number;
  last_check: string;
  error?: string;
}

export async function snapshotAllChannels(
  registry: ChannelRegistry,
): Promise<ChannelScoreSnapshot[]> {
  const out: ChannelScoreSnapshot[] = [];
  for (const adapter of registry.list()) {
    try {
      const h = await adapter.health();
      out.push({
        name: h.channel,
        available: h.available,
        latency_ms: h.latency_ms,
        packet_loss: h.packet_loss,
        score: Number.isFinite(computeHealthScore(h))
          ? Number(computeHealthScore(h).toFixed(2))
          : -1,
        last_check: h.last_check,
        error: h.error,
      });
    } catch (e) {
      out.push({
        name: adapter.name,
        available: false,
        latency_ms: 0,
        packet_loss: 1,
        score: -1,
        last_check: new Date().toISOString(),
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return out;
}
