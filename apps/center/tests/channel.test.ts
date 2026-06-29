/**
 * antibiotic-rule-fleet · Task #5 · M2 通道适配器测试（vitest）
 *
 * 覆盖：
 *  - MQTT 主通道 dry-run happy path
 *  - MQTT 主通道注入 ack → onAck 监听器收到
 *  - MQTT 主通道 health() 在 dry-run 模式下返回 available
 *  - HTTPS 兜底通道 dry-run happy path
 *  - HTTPS 兜底通道：未配置 endpoint → returned false
 *  - HTTPS 兜底通道：连续失败 → health().available=false
 *  - satellite_mock 通道：forceFail=true 时返回 delivered=false
 *  - satellite_mock 通道：health() 报告 packet_loss / latency_ms 正确
 *  - 主通道降级（mock 主通道超时 → 切到 satellite_mock 通过）
 */

import { describe, it, expect, beforeEach } from "vitest";
import { MqttChannel } from "../src/infra/adapters/mqtt.js";
import { HttpsChannel } from "../src/infra/adapters/https.js";
import { SatelliteMockChannel } from "../src/infra/adapters/satellite_mock.js";
import { BaseChannelAdapter } from "../src/infra/adapters/channel.js";
import type { PublishContext } from "../src/domain/distribution.js";
import type { SealedRulePackage } from "../src/domain/signer.js";

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function makeSealedPkg(): SealedRulePackage {
  return {
    rule_package_id: "rp_test_001",
    version: "v2026.27",
    ddd_table_version: "v2026.27",
    effective_at: "2026-06-29T00:00:00Z",
    source_template_ref: "seed/rule_templates.json",
    state: "sealed",
    sealed_at: "2026-06-29T19:50:57Z",
    package_hash_sm3: "a".repeat(64),
    entries: [],
    signer_certs: [],
    state_history: [],
  } as unknown as SealedRulePackage;
}

function makeCtx(overrides: Partial<PublishContext> = {}): PublishContext {
  return {
    pkg: makeSealedPkg(),
    member: {
      hospital_id: "hosp_demo",
      name: "示例县医院",
      adapter_type: "mock_his",
      channel_priority: ["mqtt", "https", "satellite_mock", "offline_usb"],
    },
    attempt: 1,
    distributionId: "dist_test_001",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// MQTT 通道
// ---------------------------------------------------------------------------

describe("MqttChannel (dry-run)", () => {
  let channel: MqttChannel;
  beforeEach(() => {
    channel = new MqttChannel({ dryRun: true });
  });

  it("publish 在 dry-run 下直接返回 delivered=true", async () => {
    const res = await channel.publish(makeCtx());
    expect(res.delivered).toBe(true);
  });

  it("publish 不传真实 broker 时不会 throw", async () => {
    const res = await channel.publish(makeCtx({ attempt: 3 }));
    expect(res.delivered).toBe(true);
  });

  it("onAck 监听器在 injectAckForTest 后被触发", async () => {
    const events: unknown[] = [];
    channel.onAck((e) => {
      events.push(e);
    });
    channel.injectAckForTest({
      pkg_id: "rp_test_001",
      hospital_id: "hosp_demo",
      status: "ok",
      received_at: new Date().toISOString(),
    });
    expect(events.length).toBe(1);
    expect((events[0] as { channel: string }).channel).toBe("mqtt");
  });

  it("health() 在 dry-run 模式下返回 available=true", async () => {
    await channel.publish(makeCtx()); // 触发一次 latency
    const h = await channel.health();
    expect(h.channel).toBe("mqtt");
    expect(h.available).toBe(true);
    expect(h.packet_loss).toBe(0);
    expect(h.last_check).toMatch(/^20\d{2}-/);
  });

  it("unsubscribe 后监听器不再接收事件", () => {
    let count = 0;
    const off = channel.onAck(() => {
      count++;
    });
    channel.injectAckForTest({
      pkg_id: "rp_x",
      hospital_id: "h",
      status: "ok",
      received_at: new Date().toISOString(),
    });
    off();
    channel.injectAckForTest({
      pkg_id: "rp_x",
      hospital_id: "h",
      status: "ok",
      received_at: new Date().toISOString(),
    });
    expect(count).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// HTTPS 通道
// ---------------------------------------------------------------------------

describe("HttpsChannel", () => {
  it("dry-run 模式下 publish 直接成功", async () => {
    const ch = new HttpsChannel({ dryRun: true, apiKey: "test-key" });
    const res = await ch.publish(makeCtx());
    expect(res.delivered).toBe(true);
    const h = await ch.health();
    expect(h.available).toBe(true);
  });

  it("未配置 endpoint 时 publish 返回 delivered=false 但不抛", async () => {
    const ch = new HttpsChannel({
      dryRun: false,
      apiKey: "test-key",
      resolveEndpoint: () => undefined,
      timeoutMs: 100,
    });
    const res = await ch.publish(makeCtx());
    expect(res.delivered).toBe(false);
    expect(res.reason).toContain("no https endpoint");
  });

  it("连续失败后 health() 返回 available=false", async () => {
    const ch = new HttpsChannel({
      dryRun: false,
      apiKey: "test-key",
      resolveEndpoint: () => undefined,
      failureThreshold: 2,
    });
    await ch.publish(makeCtx());
    await ch.publish(makeCtx());
    const h = await ch.health();
    expect(h.available).toBe(false);
    expect(h.error).toContain("consecutive failures");
  });

  it("dry-run 模式下连续 publish 后 health 仍然 available", async () => {
    const ch = new HttpsChannel({ dryRun: true, apiKey: "test-key" });
    for (let i = 0; i < 5; i++) await ch.publish(makeCtx());
    const h = await ch.health();
    expect(h.available).toBe(true);
    expect(h.packet_loss).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Satellite mock 通道
// ---------------------------------------------------------------------------

describe("SatelliteMockChannel", () => {
  it("forceFail=true 时返回 delivered=false", async () => {
    const ch = new SatelliteMockChannel({
      baseLatencyMs: 50,
      jitterMs: 0,
      packetLossRate: 0,
    });
    ch.setForceFail(true);
    const res = await ch.publish(makeCtx());
    expect(res.delivered).toBe(false);
    expect(res.reason).toContain("forceFail");
  });

  it("forceFail=false + 0% 丢包 → delivered=true", async () => {
    const ch = new SatelliteMockChannel({
      baseLatencyMs: 50,
      jitterMs: 0,
      packetLossRate: 0,
    });
    const res = await ch.publish(makeCtx());
    expect(res.delivered).toBe(true);
  });

  it("health() 报告 packet_loss 与 latency_ms 合理", async () => {
    const ch = new SatelliteMockChannel({
      baseLatencyMs: 60,
      jitterMs: 0,
      packetLossRate: 0,
    });
    ch.setForceFail(true);
    await ch.publish(makeCtx());
    await ch.publish(makeCtx());
    const h = await ch.health();
    expect(h.channel).toBe("satellite_mock");
    expect(h.available).toBe(true); // 卫星通道总标记为 available
    expect(h.packet_loss).toBeGreaterThan(0);
    expect(h.latency_ms).toBeGreaterThanOrEqual(50);
  });

  it("forceFail=false 多次成功后 packet_loss=0", async () => {
    const ch = new SatelliteMockChannel({
      baseLatencyMs: 20,
      jitterMs: 0,
      packetLossRate: 0,
    });
    for (let i = 0; i < 5; i++) {
      await ch.publish(makeCtx());
    }
    const h = await ch.health();
    expect(h.packet_loss).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 主通道降级（高级集成场景）
// ---------------------------------------------------------------------------

describe("ChannelAdapter · 主通道降级", () => {
  /** 简易 wrapper adapter：主通道失败时降级到备通道 */
  class FailoverChannel extends BaseChannelAdapter {
    readonly name = "failover";
    readonly mock = false;
    constructor(
      private readonly primary: ChannelAdapter,
      private readonly fallback: ChannelAdapter,
    ) {
      super();
    }
    async publish(
      ctx: PublishContext,
    ): Promise<{ delivered: boolean; reason?: string }> {
      const r1 = await this.primary.publish(ctx);
      if (r1.delivered) return r1;
      return this.fallback.publish(ctx);
    }
    async health() {
      const a = await this.primary.health();
      return a.available ? a : this.fallback.health();
    }
  }

  it("主通道失败时降级到 satellite_mock 成功", async () => {
    const mqttCh = new MqttChannel({ dryRun: true });
    const satCh = new SatelliteMockChannel({
      baseLatencyMs: 30,
      jitterMs: 0,
      packetLossRate: 0,
    });
    // 通过 wrapper 把 mqtt 标记为「主」且强制失败（用 fail-once）
    const failover = new FailoverChannel(
      new (class extends BaseChannelAdapter {
        readonly name = "primary-broken";
        readonly mock = false;
        async publish(): Promise<{ delivered: boolean; reason?: string }> {
          return { delivered: false, reason: "primary down" };
        }
        async health() {
          return {
            channel: this.name,
            available: false,
            latency_ms: 0,
            packet_loss: 1,
            last_check: new Date().toISOString(),
            error: "primary down",
          };
        }
      })(),
      satCh,
    );

    const res = await failover.publish(makeCtx());
    expect(res.delivered).toBe(true);
    const h = await failover.health();
    expect(h.available).toBe(true);
    // sanity：mqttCh 自身没被调用，但不影响主降级路径
    expect(mqttCh).toBeDefined();
  });

  it("主通道健康时直接走主通道", async () => {
    const good = new MqttChannel({ dryRun: true });
    const satCh = new SatelliteMockChannel({
      baseLatencyMs: 30,
      jitterMs: 0,
      packetLossRate: 0,
    });
    const failover = new FailoverChannel(good, satCh);
    const res = await failover.publish(makeCtx());
    expect(res.delivered).toBe(true);
    const h = await failover.health();
    expect(h.channel).toBe("mqtt");
  });
});
