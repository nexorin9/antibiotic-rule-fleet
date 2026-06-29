/**
 * antibiotic-rule-fleet · 卫星 NB-IoT mock 通道适配器（Task #5 · M2）
 *
 * 用途：
 *  - 仿真 NB-IoT 卫星通道：带宽受限 / 高延迟 / 偶发丢包
 *  - 用于：在偏远成员医院（无地面网络）下仿真拉包；以及演练主通道降级
 *
 * 行为：
 *  - 模拟时延：800ms ± 300ms（即 500ms..1100ms 之间均匀分布）
 *  - 丢包率：默认 10%（可通过 options 配置；用于演示 90% 成功率下的边缘场景）
 *  - mock=true：在 health / 日志中明确标注；scheduleDistribution 也可据此区分
 *  - 健康度：available 始终 true；latency_ms 偏高（300..1200ms）；packet_loss
 *    取最近 N 次 publish 的失败率
 *
 * 接入：
 *  - scheduleDistribution(distribution.ts) 仅看 publish 返回；本适配器与 mqtt/https
 *    行为一致
 *  - 真正的 NB-IoT SDK 由后续任务接入；本任务仅 mock
 */

import {
  BaseChannelAdapter,
  type ChannelHealth,
  packageToPublishPayload,
} from "./channel.js";
import type { PublishContext } from "../../domain/distribution.js";

export interface SatelliteMockChannelOptions {
  /** 单次 publish 基础延迟（ms） */
  baseLatencyMs?: number;
  /** 单次 publish 抖动（ms，±） */
  jitterMs?: number;
  /** 丢包率 0..1 */
  packetLossRate?: number;
  /** 强制失败率（测试用；不会随机丢包） */
  forceFail?: boolean;
}

export const DEFAULT_BASE_LATENCY_MS = 800;
export const DEFAULT_JITTER_MS = 300;
export const DEFAULT_PACKET_LOSS_RATE = 0.1;
export const MAX_SAMPLES = 64;

export class SatelliteMockChannel extends BaseChannelAdapter {
  readonly name = "satellite_mock";
  readonly mock = true;

  private readonly baseLatencyMs: number;
  private readonly jitterMs: number;
  private readonly packetLossRate: number;
  private forceFail = false;

  // 维护最近 N 次的 latency / outcome（用于 health snapshot）
  private readonly recentSamples: number[] = [];
  private recentFailures = 0;
  private totalAttempts = 0;
  private lastCheckIso = new Date().toISOString();

  constructor(opts: SatelliteMockChannelOptions = {}) {
    super();
    this.baseLatencyMs = opts.baseLatencyMs ?? DEFAULT_BASE_LATENCY_MS;
    this.jitterMs = opts.jitterMs ?? DEFAULT_JITTER_MS;
    this.packetLossRate = Math.max(
      0,
      Math.min(1, opts.packetLossRate ?? DEFAULT_PACKET_LOSS_RATE),
    );
  }

  async publish(
    ctx: PublishContext,
  ): Promise<{ delivered: boolean; reason?: string }> {
    this.totalAttempts++;
    this.lastCheckIso = new Date().toISOString();

    // 1) 模拟延迟
    const jitter = (Math.random() * 2 - 1) * this.jitterMs; // [-jitterMs, +jitterMs]
    const delay = Math.max(50, this.baseLatencyMs + jitter);
    await sleep(delay);

    // 2) 模拟丢包
    const dropped = this.forceFail || Math.random() < this.packetLossRate;
    if (dropped) {
      this.recordSample(delay, true);
      return {
        delivered: false,
        reason: this.forceFail
          ? "satellite_mock forceFail=true"
          : "satellite_mock simulated packet loss",
      };
    }

    // 3) 把 payload 写到日志（用于演示 / 集成测试查看传输内容）
    const payload = packageToPublishPayload(ctx.pkg);
    if (process.env.SATELLITE_MOCK_LOG === "true") {
      console.log(
        `[satellite_mock] delivered pkg=${ctx.pkg.rule_package_id} -> hospital=${ctx.member.hospital_id} bytes=${JSON.stringify(payload).length}`,
      );
    }

    this.recordSample(delay, false);
    return { delivered: true };
  }

  async health(): Promise<ChannelHealth> {
    this.lastCheckIso = new Date().toISOString();
    const samples = this.recentSamples;
    const avgLatency = samples.length === 0
      ? this.baseLatencyMs
      : samples.reduce((a, b) => a + b, 0) / samples.length;
    const loss = this.totalAttempts === 0
      ? 0
      : this.recentFailures / Math.min(this.totalAttempts, MAX_SAMPLES);
    return {
      channel: this.name,
      available: true, // 卫星通道总是视为可用（延迟/丢包由 health 度量）
      latency_ms: Math.round(avgLatency),
      packet_loss: Math.max(0, Math.min(1, loss)),
      last_check: this.lastCheckIso,
      error: undefined,
    };
  }

  /** 测试用：强制下一次 publish 失败 */
  setForceFail(enabled: boolean): void {
    this.forceFail = enabled;
  }

  /** 测试用：直接重置统计 */
  resetStatsForTest(): void {
    this.recentSamples.length = 0;
    this.recentFailures = 0;
    this.totalAttempts = 0;
  }

  private recordSample(latencyMs: number, failed: boolean): void {
    this.recentSamples.push(latencyMs);
    if (this.recentSamples.length > MAX_SAMPLES) {
      this.recentSamples.shift();
    }
    if (failed) this.recentFailures++;
    // 同时从总 attempts 中退化失败计数（避免无限增长）
    if (this.recentFailures > MAX_SAMPLES) {
      this.recentFailures = MAX_SAMPLES;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
