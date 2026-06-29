/**
 * antibiotic-rule-fleet · channel-scheduler 单元测试（Task #17 · M2）
 *
 * 覆盖：
 *  - happy path：4 通道都健康 → 选 memberPriority[0]
 *  - 主通道失败降级：mqtt 不可用 → 选 https
 *  - 全链路降级：所有主通道都不可用 → 选 satellite_mock 兜底
 *  - preferOffline=true → 强制选 offline_usb
 *  - forceChannel 强制指定
 *  - parseChannelConfig 校验：未知 channel / 空数组 / 缺字段
 *  - parseChannelConfig 重复 hospital_id
 *  - HealthMonitor tick 写 store / 多次轮询累积 / stop 后不再 tick
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  ChannelRegistry,
  pickChannel,
  computeHealthScore,
  snapshotAllChannels,
  SCORE_DEGRADED_THRESHOLD,
} from "../src/domain/channel-scheduler.js";
import {
  parseChannelConfig,
  ChannelConfigError,
  DEFAULT_CHANNEL_PRIORITY,
  resolvePriorityForHospital,
  type ParsedChannelConfig,
} from "../src/infra/adapters/channel-config.js";
import { HealthMonitor } from "../src/infra/health-monitor.js";
import {
  BaseChannelAdapter,
  type ChannelHealth,
  type OnAckListener,
} from "../src/infra/adapters/channel.js";
import type { PublishContext } from "../src/domain/distribution.js";
import type { SealedRulePackage } from "../src/domain/signer.js";

// ---------------------------------------------------------------------------
// 测试替身：可控健康度的 ChannelAdapter
// ---------------------------------------------------------------------------

class FakeChannel extends BaseChannelAdapter {
  readonly name: string;
  readonly mock: boolean;
  public healthSnapshot: ChannelHealth;
  public healthCallCount = 0;
  public publishCount = 0;

  constructor(name: string, mock = false, initial?: Partial<ChannelHealth>) {
    super();
    this.name = name;
    this.mock = mock;
    this.healthSnapshot = {
      channel: name,
      available: initial?.available ?? true,
      latency_ms: initial?.latency_ms ?? 50,
      packet_loss: initial?.packet_loss ?? 0,
      last_check: initial?.last_check ?? new Date().toISOString(),
      error: initial?.error,
    };
  }

  setHealth(snap: Partial<ChannelHealth>): void {
    this.healthSnapshot = { ...this.healthSnapshot, ...snap, channel: this.name };
  }

  async health(): Promise<ChannelHealth> {
    this.healthCallCount++;
    return { ...this.healthSnapshot, last_check: new Date().toISOString() };
  }

  async publish(
    _ctx: PublishContext,
  ): Promise<{ delivered: boolean; reason?: string }> {
    this.publishCount++;
    return { delivered: true };
  }
}

function makePkg(): SealedRulePackage {
  return {
    rule_package_id: "rp-test-001",
    semver: "2026.27",
    ddd_table_version: "v2026.10",
    state: "sealed",
    tier_catalog: [],
    prescriber_qualifications: [],
    signer_certs: [],
    package_hash_sm3: "deadbeef",
    sealed_at: new Date().toISOString(),
  } as unknown as SealedRulePackage;
}

// ---------------------------------------------------------------------------
// 测试 fixtures
// ---------------------------------------------------------------------------

const SAMPLE_CONFIG = {
  schema_version: "v2026.10",
  default_channel_priority: ["mqtt", "https", "satellite_mock", "offline_usb"],
  members: [
    {
      hospital_id: "H001",
      channel_priority: ["mqtt", "https", "satellite_mock"],
    },
    {
      hospital_id: "H006",
      channel_priority: ["satellite_mock", "mqtt", "https", "offline_usb"],
    },
  ],
};

let registry: ChannelRegistry;
let parsed: ParsedChannelConfig;
let mqttCh: FakeChannel;
let httpsCh: FakeChannel;
let satCh: FakeChannel;
let offlineCh: FakeChannel;

beforeEach(() => {
  registry = new ChannelRegistry();
  parsed = parseChannelConfig(SAMPLE_CONFIG);
  mqttCh = new FakeChannel("mqtt", false, { latency_ms: 50 });
  httpsCh = new FakeChannel("https", false, { latency_ms: 80 });
  satCh = new FakeChannel("satellite_mock", true, { latency_ms: 800 });
  offlineCh = new FakeChannel("offline_usb", true, { latency_ms: 0 });
  registry.register(mqttCh);
  registry.register(httpsCh);
  registry.register(satCh);
  registry.register(offlineCh);
});

afterEach(() => {
  registry.clear();
});

// ---------------------------------------------------------------------------
// computeHealthScore
// ---------------------------------------------------------------------------

describe("computeHealthScore", () => {
  it("available=false → 负无穷（视为不可用）", () => {
    const score = computeHealthScore({
      channel: "mqtt",
      available: false,
      latency_ms: 0,
      packet_loss: 0,
      last_check: new Date().toISOString(),
    });
    expect(Number.isFinite(score)).toBe(false);
    expect(score).toBeLessThan(0);
  });

  it("latency_ms=0 + packet_loss=0 → 满分 100", () => {
    const score = computeHealthScore({
      channel: "x",
      available: true,
      latency_ms: 0,
      packet_loss: 0,
      last_check: new Date().toISOString(),
    });
    expect(score).toBe(100);
  });

  it("高 latency + 高 loss → 评分显著下降", () => {
    const fast = computeHealthScore({
      channel: "x",
      available: true,
      latency_ms: 50,
      packet_loss: 0,
      last_check: new Date().toISOString(),
    });
    const slow = computeHealthScore({
      channel: "x",
      available: true,
      latency_ms: 800,
      packet_loss: 0.1,
      last_check: new Date().toISOString(),
    });
    expect(slow).toBeLessThan(fast);
    expect(fast - slow).toBeGreaterThan(50);
  });
});

// ---------------------------------------------------------------------------
// parseChannelConfig
// ---------------------------------------------------------------------------

describe("parseChannelConfig", () => {
  it("happy path：6 成员医院 + 全局默认优先级", () => {
    const result = parseChannelConfig({
      schema_version: "v2026.10",
      members: [
        { hospital_id: "A", channel_priority: ["mqtt", "https"] },
        { hospital_id: "B" },
      ],
    });
    expect(result.schemaVersion).toBe("v2026.10");
    expect(result.byHospital.A).toEqual(["mqtt", "https"]);
    expect(result.byHospital.B).toEqual([...DEFAULT_CHANNEL_PRIORITY]);
    expect(result.warnings).toEqual([]);
  });

  it("未知 channel 名称 → 写入 warnings 并忽略", () => {
    const result = parseChannelConfig({
      members: [
        { hospital_id: "A", channel_priority: ["mqtt", "rocket"] },
      ],
    });
    expect(result.byHospital.A).toEqual(["mqtt"]);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings[0]).toContain("rocket");
  });

  it("空数组 → ChannelConfigError", () => {
    expect(() =>
      parseChannelConfig({ members: [{ hospital_id: "A", channel_priority: [] }] }),
    ).toThrow(ChannelConfigError);
  });

  it("非数组 → ChannelConfigError", () => {
    expect(() =>
      parseChannelConfig({ members: [{ hospital_id: "A", channel_priority: "mqtt" }] }),
    ).toThrow(ChannelConfigError);
  });

  it("重复 hospital_id → ChannelConfigError", () => {
    expect(() =>
      parseChannelConfig({
        members: [
          { hospital_id: "A", channel_priority: ["mqtt"] },
          { hospital_id: "A", channel_priority: ["https"] },
        ],
      }),
    ).toThrow(ChannelConfigError);
  });

  it("缺 hospital_id → ChannelConfigError", () => {
    expect(() =>
      parseChannelConfig({
        members: [{ channel_priority: ["mqtt"] }],
      }),
    ).toThrow(ChannelConfigError);
  });

  it("顶层非对象 → ChannelConfigError", () => {
    expect(() => parseChannelConfig("not an object")).toThrow(ChannelConfigError);
  });

  it("去重 + 顺序保持", () => {
    const result = parseChannelConfig({
      members: [
        { hospital_id: "A", channel_priority: ["mqtt", "https", "mqtt"] },
      ],
    });
    expect(result.byHospital.A).toEqual(["mqtt", "https"]);
    expect(result.warnings.some((w) => w.includes("重复"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// pickChannel · 调度逻辑
// ---------------------------------------------------------------------------

describe("pickChannel", () => {
  it("happy path：4 通道全健康 → 选 memberPriority[0]=mqtt", async () => {
    const result = await pickChannel("H001", {}, registry, parsed);
    expect(result.adapter?.name).toBe("mqtt");
    expect(result.reason).toMatch(/^priority\[0\]:mqtt/);
  });

  it("主通道 mqtt 不可用 → 降级到 https", async () => {
    mqttCh.setHealth({ available: false, error: "broker down" });
    const result = await pickChannel("H001", {}, registry, parsed);
    expect(result.adapter?.name).toBe("https");
    expect(result.reason).toMatch(/priority\[1\]:https/);
    expect(result.candidates).toBeDefined();
    expect(result.candidates?.[0]?.name).toBe("mqtt");
  });

  it("H006 优先级首位 satellite_mock → 选 satellite_mock", async () => {
    mqttCh.setHealth({ available: false });
    const result = await pickChannel("H006", {}, registry, parsed);
    expect(result.adapter?.name).toBe("satellite_mock");
  });

  it("主通道全部不可用 → fallback 到 satellite_mock（次选）", async () => {
    // H001 优先级 = [mqtt, https, satellite_mock]（无 offline_usb）
    // 让 mqtt + https 不可用 → 优先级循环中 satellite_mock 仍然 available=true
    // score=100-0.1*800=20 == 阈值，被正常选中（非 fallback 路径）
    mqttCh.setHealth({ available: false });
    httpsCh.setHealth({ available: false });
    const result = await pickChannel("H001", {}, registry, parsed);
    expect(result.adapter?.name).toBe("satellite_mock");
    expect(result.reason).toMatch(/^priority\[2\]:satellite_mock/);
  });

  it("H001 全部成员优先级不可用 → fallback 到 offline_usb", async () => {
    // H001 成员优先级中所有通道（mqtt/https/satellite_mock）都不可用
    // 进入 fallback 路径：satellite_mock 不可用 → 跳到 offline_usb（available=true）
    mqttCh.setHealth({ available: false });
    httpsCh.setHealth({ available: false });
    satCh.setHealth({ available: false });
    const result = await pickChannel("H001", {}, registry, parsed);
    expect(result.adapter?.name).toBe("offline_usb");
    expect(result.reason).toMatch(/^fallback:offline_usb/);
  });

  it("所有通道都不可用 → 返回 adapter=null, reason=ALL_UNAVAILABLE", async () => {
    mqttCh.setHealth({ available: false });
    httpsCh.setHealth({ available: false });
    satCh.setHealth({ available: false });
    offlineCh.setHealth({ available: false });
    const result = await pickChannel("H001", {}, registry, parsed);
    expect(result.adapter).toBeNull();
    expect(result.reason).toBe("ALL_UNAVAILABLE");
  });

  it("forceChannel → 强制指定（绕过健康度）", async () => {
    mqttCh.setHealth({ available: false });
    const result = await pickChannel(
      "H001",
      { forceChannel: "offline_usb" },
      registry,
      parsed,
    );
    expect(result.adapter?.name).toBe("offline_usb");
    expect(result.reason).toBe("force_channel:offline_usb");
  });

  it("forceChannel 通道未注册 → adapter=null", async () => {
    registry.unregister("offline_usb");
    const result = await pickChannel(
      "H001",
      { forceChannel: "offline_usb" },
      registry,
      parsed,
    );
    expect(result.adapter).toBeNull();
    expect(result.reason).toMatch(/not registered/);
  });

  it("preferOffline=true → 优先选 offline_usb", async () => {
    const result = await pickChannel(
      "H001",
      { preferOffline: true },
      registry,
      parsed,
    );
    expect(result.adapter?.name).toBe("offline_usb");
    expect(result.reason).toBe("prefer_offline");
  });

  it("excludeChannels → 跳过指定通道", async () => {
    mqttCh.setHealth({ available: false });
    const result = await pickChannel(
      "H001",
      { excludeChannels: ["https"] },
      registry,
      parsed,
    );
    // mqtt 不可用 + https 被排除 → 选 satellite_mock
    expect(result.adapter?.name).toBe("satellite_mock");
  });

  it("评分低于阈值（高延迟）→ 降级到下一优先级", async () => {
    // mqtt latency=2000 → score = 100 - 0.1*2000 = -100 → 极低
    mqttCh.setHealth({ latency_ms: 2000 });
    const result = await pickChannel("H001", {}, registry, parsed);
    // mqtt 评分 -100 < 20（阈值），自动降级 https
    expect(result.adapter?.name).toBe("https");
  });

  it("高丢包率 → 降级", async () => {
    mqttCh.setHealth({ packet_loss: 0.95 });
    const score = computeHealthScore(mqttCh.healthSnapshot);
    expect(score).toBeLessThan(SCORE_DEGRADED_THRESHOLD);
  });
});

// ---------------------------------------------------------------------------
// resolvePriorityForHospital
// ---------------------------------------------------------------------------

describe("resolvePriorityForHospital", () => {
  it("未声明 → 用 defaultPriority", () => {
    const result = resolvePriorityForHospital("UNKNOWN", parsed);
    expect(result).toEqual(parsed.defaultPriority);
  });

  it("已声明 → 用医院自身优先级", () => {
    const result = resolvePriorityForHospital("H006", parsed);
    expect(result[0]).toBe("satellite_mock");
  });
});

// ---------------------------------------------------------------------------
// snapshotAllChannels
// ---------------------------------------------------------------------------

describe("snapshotAllChannels", () => {
  it("返回所有通道的评分快照", async () => {
    const snaps = await snapshotAllChannels(registry);
    expect(snaps.length).toBe(4);
    const names = snaps.map((s) => s.name).sort();
    expect(names).toEqual(["https", "mqtt", "offline_usb", "satellite_mock"]);
  });

  it("每个快照含 score/latency/packet_loss/last_check", async () => {
    const snaps = await snapshotAllChannels(registry);
    for (const s of snaps) {
      expect(s).toHaveProperty("name");
      expect(s).toHaveProperty("available");
      expect(s).toHaveProperty("score");
      expect(s).toHaveProperty("last_check");
    }
  });
});

// ---------------------------------------------------------------------------
// HealthMonitor
// ---------------------------------------------------------------------------

describe("HealthMonitor", () => {
  it("启动后立即 tick 一次 + 写 store", async () => {
    const monitor = new HealthMonitor(registry, {
      intervalMs: 60000,
      runImmediately: true,
    });
    monitor.start();
    // 等待 microtask 完成
    await new Promise((r) => setImmediate(r));
    const snaps = monitor.getLatestSnapshots();
    expect(snaps.length).toBe(4);
    monitor.stop();
  });

  it("onSnapshot 回调被调用", async () => {
    const cb = vi.fn();
    const monitor = new HealthMonitor(registry, {
      intervalMs: 60000,
      runImmediately: false,
      onSnapshot: cb,
    });
    await monitor.tick();
    expect(cb).toHaveBeenCalled();
    expect(cb.mock.calls.length).toBe(4); // 4 通道 × 1 轮
    monitor.stop();
  });

  it("连续 tick → store 累积", async () => {
    const monitor = new HealthMonitor(registry, {
      intervalMs: 60000,
      runImmediately: false,
    });
    await monitor.tick();
    await monitor.tick();
    await monitor.tick();
    // 历史有 ≥ 4*3=12 条
    const history = monitor.getHistory(undefined, 1000);
    expect(history.length).toBeGreaterThanOrEqual(12);
    monitor.stop();
  });

  it("stop 后 timer 不再触发", async () => {
    const monitor = new HealthMonitor(registry, {
      intervalMs: 50,
      runImmediately: false,
    });
    monitor.start();
    monitor.stop();
    const beforeCount = monitor.getLatestSnapshots().length;
    await new Promise((r) => setTimeout(r, 200));
    const afterCount = monitor.getLatestSnapshots().length;
    expect(afterCount).toBe(beforeCount);
  });

  it("getHistory(channel) 仅返回指定通道", async () => {
    const monitor = new HealthMonitor(registry, {
      intervalMs: 60000,
      runImmediately: false,
    });
    await monitor.tick();
    const mqttHistory = monitor.getHistory("mqtt");
    expect(mqttHistory.every((r) => r.channel === "mqtt")).toBe(true);
    monitor.stop();
  });

  it("clearForTest 清空 store", async () => {
    const monitor = new HealthMonitor(registry, {
      intervalMs: 60000,
      runImmediately: false,
    });
    await monitor.tick();
    expect(monitor.getLatestSnapshots().length).toBe(4);
    monitor.clearForTest();
    expect(monitor.getLatestSnapshots().length).toBe(0);
    monitor.stop();
  });
});
