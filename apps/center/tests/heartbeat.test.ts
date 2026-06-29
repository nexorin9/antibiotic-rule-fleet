/**
 * antibiotic-rule-fleet · heartbeat 单元测试（Task #27 · M4）
 *
 * 覆盖：
 *  - 1) agent-registry.upsertHeartbeat: 新增 + 更新幂等（同 agent_id 覆盖）
 *  - 2) classifyHeartbeatStatus: green / yellow / red / unknown 四种判定
 *  - 3) HeartbeatMonitor.tick: green→yellow→red 状态机 + HEARTBEAT_YELLOW/RED 告警
 *  - 4) HeartbeatMonitor.tick: 资源告警 QUEUE_OVERFLOW + DISK_LOW（含去重）
 *  - 5) HeartbeatMonitor.tick: 告警去重（同 agent + 类型 + date_key 只产生一条）
 *  - 6) HeartbeatMonitor.currentStatus: 不存在 agent → unknown
 *  - 7) HeartbeatMonitor 构造: greenMaxAgeS >= redMaxAgeS → INVALID_THRESHOLDS
 *  - 8) start / stop 生命周期 + 多次 start 幂等
 *
 * ≥ 8 用例（含 happy / 异常），满足 Task #27 自检要求
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  InMemoryAgentRegistry,
  type HeartbeatInput,
} from "../src/infra/agent-registry.js";
import {
  HeartbeatMonitor,
  classifyHeartbeatStatus,
  DEFAULT_GREEN_MAX_AGE_S,
  DEFAULT_RED_MAX_AGE_S,
  HeartbeatMonitorError,
} from "../src/domain/heartbeat-monitor.js";

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function makeInput(over: Partial<HeartbeatInput> = {}): HeartbeatInput {
  return {
    agent_id: "<EXAMPLE_AGENT_ID>",
    hospital_id: "<EXAMPLE_HOSPITAL_ID>",
    rule_version: "v2026.27",
    queue_len: 0,
    last_event_at: null,
    free_disk_mb: 1024,
    payload_hash: "sha256:deadbeef",
    hash_alg: "sha256",
    ...over,
  };
}

function frozenNow(initial: Date) {
  let t = initial.getTime();
  return {
    now: () => new Date(t),
    advance: (sec: number) => {
      t += sec * 1000;
    },
  };
}

// ---------------------------------------------------------------------------
// 1) upsertHeartbeat 幂等
// ---------------------------------------------------------------------------

describe("InMemoryAgentRegistry.upsertHeartbeat", () => {
  it("insert → get 返回原始记录；第二次 upsert 同一 agent_id 覆盖字段", async () => {
    const repo = new InMemoryAgentRegistry();
    await repo.upsertHeartbeat(makeInput({ agent_id: "A1", rule_version: "v1", queue_len: 1 }));
    const first = await repo.getHeartbeat("A1");
    expect(first).not.toBeNull();
    expect(first!.rule_version).toBe("v1");
    expect(first!.queue_len).toBe(1);
    expect(first!.first_seen_at).toEqual(first!.last_heartbeat_at);

    // 覆盖
    await repo.upsertHeartbeat(
      makeInput({ agent_id: "A1", rule_version: "v2", queue_len: 5, free_disk_mb: 512 }),
    );
    const second = await repo.getHeartbeat("A1");
    expect(second).not.toBeNull();
    expect(second!.rule_version).toBe("v2");
    expect(second!.queue_len).toBe(5);
    expect(second!.free_disk_mb).toBe(512);
    // first_seen_at 不变
    expect(second!.first_seen_at).toEqual(first!.first_seen_at);
    // last_heartbeat_at 推进
    expect(second!.last_heartbeat_at >= first!.last_heartbeat_at).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2) classifyHeartbeatStatus
// ---------------------------------------------------------------------------

describe("classifyHeartbeatStatus", () => {
  it("未注册 / 缺 last_heartbeat_at → unknown", () => {
    const now = new Date("2026-06-29T12:00:00Z");
    expect(
      classifyHeartbeatStatus(
        {
          agent_id: "X",
          hospital_id: "H",
          rule_version: "v1",
          queue_len: 0,
          last_event_at: null,
          free_disk_mb: 100,
          payload_hash: "h",
          hash_alg: "sha256",
          last_heartbeat_at: "" as unknown as string, // 强制 falsy
          status: "unknown",
          first_seen_at: now.toISOString(),
        },
        now,
        DEFAULT_GREEN_MAX_AGE_S,
        DEFAULT_RED_MAX_AGE_S,
      ),
    ).toBe("unknown");
  });

  it("recent 5min 内 → green", () => {
    const now = new Date("2026-06-29T12:00:00Z");
    const rec = {
      agent_id: "A",
      hospital_id: "H",
      rule_version: "v1",
      queue_len: 0,
      last_event_at: null,
      free_disk_mb: 100,
      payload_hash: "h",
      hash_alg: "sha256",
      last_heartbeat_at: new Date(now.getTime() - 60_000).toISOString(),
      status: "unknown" as const,
      first_seen_at: new Date(now.getTime() - 60_000).toISOString(),
    };
    expect(classifyHeartbeatStatus(rec, now, 300, 1800)).toBe("green");
  });

  it("5min ~ 30min → yellow", () => {
    const now = new Date("2026-06-29T12:00:00Z");
    const rec = {
      agent_id: "A",
      hospital_id: "H",
      rule_version: "v1",
      queue_len: 0,
      last_event_at: null,
      free_disk_mb: 100,
      payload_hash: "h",
      hash_alg: "sha256",
      last_heartbeat_at: new Date(now.getTime() - 600_000).toISOString(), // 10 min
      status: "green" as const,
      first_seen_at: new Date(now.getTime() - 600_000).toISOString(),
    };
    expect(classifyHeartbeatStatus(rec, now, 300, 1800)).toBe("yellow");
  });

  it("超过 30min → red", () => {
    const now = new Date("2026-06-29T12:00:00Z");
    const rec = {
      agent_id: "A",
      hospital_id: "H",
      rule_version: "v1",
      queue_len: 0,
      last_event_at: null,
      free_disk_mb: 100,
      payload_hash: "h",
      hash_alg: "sha256",
      last_heartbeat_at: new Date(now.getTime() - 3600_000).toISOString(), // 60 min
      status: "yellow" as const,
      first_seen_at: new Date(now.getTime() - 3600_000).toISOString(),
    };
    expect(classifyHeartbeatStatus(rec, now, 300, 1800)).toBe("red");
  });
});

// ---------------------------------------------------------------------------
// 3) HeartbeatMonitor.tick: 状态机 + 告警
// ---------------------------------------------------------------------------

describe("HeartbeatMonitor.tick", () => {
  let repo: InMemoryAgentRegistry;

  beforeEach(() => {
    repo = new InMemoryAgentRegistry();
  });

  it("green 状态 agent：tick 后 status=green，无告警", async () => {
    const clk = frozenNow(new Date("2026-06-29T12:00:00Z"));
    await repo.upsertHeartbeat(makeInput({ agent_id: "A" })); // last_heartbeat_at = t0
    clk.advance(60); // 1 min later

    const m = new HeartbeatMonitor({ registry: repo, now: clk.now, greenMaxAgeS: 300, redMaxAgeS: 1800 });
    const res = await m.tick();
    expect(res.scanned).toBe(1);
    expect(res.by_status.green).toBe(1);
    expect(res.by_status.yellow).toBe(0);
    expect(res.by_status.red).toBe(0);
    expect(res.changes.length).toBe(1); // unknown → green
    expect(res.changes[0].next_status).toBe("green");
    expect(res.alerts_added).toBe(0);
  });

  it("green → yellow：tick 触发 HEARTBEAT_YELLOW 告警（去重后 1 条）", async () => {
    const clk = frozenNow(new Date("2026-06-29T12:00:00Z"));
    await repo.upsertHeartbeat(makeInput({ agent_id: "A" }));
    const m = new HeartbeatMonitor({ registry: repo, now: clk.now, greenMaxAgeS: 300, redMaxAgeS: 1800 });

    // 第一轮：fresh → green
    const r1 = await m.tick();
    expect(r1.by_status.green).toBe(1);

    // 时间推进 10 min（> green 阈值）
    clk.advance(600);

    // 第二轮：green → yellow，告警 1 条
    const r2 = await m.tick();
    expect(r2.by_status.yellow).toBe(1);
    expect(r2.changes.length).toBe(1);
    expect(r2.changes[0].kind).toBe("ESCALATE");
    expect(r2.changes[0].next_status).toBe("yellow");
    expect(r2.alerts_added).toBe(1);
    expect(r2.alerts[0].alert_type).toBe("HEARTBEAT_YELLOW");
    expect(r2.alerts[0].severity).toBe("warning");

    // 同一天再次 tick：告警去重，不再新增
    const r3 = await m.tick();
    expect(r3.alerts_added).toBe(0);

    // 跨天后应再次产生（手动模拟 date_key 改变：调整 now 到次日）
    clk.advance(24 * 3600);
    const r4 = await m.tick();
    expect(r4.alerts_added).toBe(1);
  });

  it("yellow → red：再次 tick 触发 HEARTBEAT_RED 告警", async () => {
    const clk = frozenNow(new Date("2026-06-29T12:00:00Z"));
    await repo.upsertHeartbeat(makeInput({ agent_id: "A" }));
    const m = new HeartbeatMonitor({ registry: repo, now: clk.now, greenMaxAgeS: 60, redMaxAgeS: 300 });

    await m.tick();               // green
    clk.advance(120);             // 2 min > green
    await m.tick();               // yellow
    clk.advance(600);             // 累计 12 min > red
    const r = await m.tick();
    expect(r.by_status.red).toBe(1);
    expect(r.changes[0].next_status).toBe("red");
    expect(r.changes[0].kind).toBe("ESCALATE");
    expect(r.alerts_added).toBe(1);
    expect(r.alerts[0].alert_type).toBe("HEARTBEAT_RED");
    expect(r.alerts[0].severity).toBe("critical");
  });

  it("red → green（恢复）：ESCALATE/RECOVER 区分；recover 不写告警", async () => {
    const clk = frozenNow(new Date("2026-06-29T12:00:00Z"));
    await repo.upsertHeartbeat(makeInput({ agent_id: "A" }));
    const m = new HeartbeatMonitor({ registry: repo, now: clk.now, greenMaxAgeS: 60, redMaxAgeS: 300 });
    await m.tick();
    clk.advance(400);
    const r1 = await m.tick();
    expect(r1.changes[0].next_status).toBe("red");

    // 模拟 agent 恢复：再写入一条新鲜心跳
    await repo.upsertHeartbeat(makeInput({ agent_id: "A" })); // last_heartbeat_at = now

    const r2 = await m.tick();
    expect(r2.changes[0].kind).toBe("RECOVER");
    expect(r2.changes[0].next_status).toBe("green");
    expect(r2.alerts_added).toBe(0); // 恢复不发告警
  });
});

// ---------------------------------------------------------------------------
// 4) 资源告警
// ---------------------------------------------------------------------------

describe("HeartbeatMonitor.resource alerts", () => {
  it("queue_len >= 1000 触发 QUEUE_OVERFLOW；free_disk_mb < 100 触发 DISK_LOW", async () => {
    const repo = new InMemoryAgentRegistry();
    await repo.upsertHeartbeat(
      makeInput({ agent_id: "A", queue_len: 2000, free_disk_mb: 30 }),
    );
    const m = new HeartbeatMonitor({ registry: repo, now: () => new Date("2026-06-29T12:00:00Z") });
    const r = await m.tick();
    const types = r.alerts.map((a) => a.alert_type).sort();
    expect(types).toContain("QUEUE_OVERFLOW");
    expect(types).toContain("DISK_LOW");
    const qa = r.alerts.find((a) => a.alert_type === "QUEUE_OVERFLOW");
    expect(qa!.severity).toBe("critical"); // 2000 >= 2 * 1000
    const da = r.alerts.find((a) => a.alert_type === "DISK_LOW");
    expect(da!.severity).toBe("critical"); // 30 < 50（threshold/2）
  });

  it("free_disk_mb = -1（探测失败）不触发 DISK_LOW", async () => {
    const repo = new InMemoryAgentRegistry();
    await repo.upsertHeartbeat(makeInput({ agent_id: "A", free_disk_mb: -1 }));
    const m = new HeartbeatMonitor({ registry: repo, now: () => new Date("2026-06-29T12:00:00Z") });
    const r = await m.tick();
    expect(r.alerts.find((a) => a.alert_type === "DISK_LOW")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 5) currentStatus / 构造异常 / start-stop
// ---------------------------------------------------------------------------

describe("HeartbeatMonitor.currentStatus / lifecycle", () => {
  it("currentStatus: 不存在 agent → unknown + age_s=-1", async () => {
    const repo = new InMemoryAgentRegistry();
    const m = new HeartbeatMonitor({ registry: repo });
    const s = await m.currentStatus("NOT-EXIST");
    expect(s.status).toBe("unknown");
    expect(s.age_s).toBe(-1);
    expect(s.last_heartbeat_at).toBeNull();
  });

  it("构造: greenMaxAgeS >= redMaxAgeS → 抛 HeartbeatMonitorError", () => {
    expect(() => new HeartbeatMonitor({ greenMaxAgeS: 1800, redMaxAgeS: 300 })).toThrow(
      HeartbeatMonitorError,
    );
  });

  it("start/stop 生命周期：多次 start 幂等，stop 后 isRunning=false", async () => {
    vi.useFakeTimers();
    try {
      const repo = new InMemoryAgentRegistry();
      const m = new HeartbeatMonitor({ registry: repo, greenMaxAgeS: 60, redMaxAgeS: 300 });
      m.start(10);
      m.start(10); // 第二次幂等
      expect(m.isRunning()).toBe(true);
      m.stop();
      expect(m.isRunning()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// 6) countByStatus / listAlerts 简单
// ---------------------------------------------------------------------------

describe("InMemoryAgentRegistry.aggregation", () => {
  it("countByStatus 分类正确", async () => {
    const repo = new InMemoryAgentRegistry();
    await repo.upsertHeartbeat(makeInput({ agent_id: "A" }));
    await repo.upsertHeartbeat(makeInput({ agent_id: "B" }));
    await repo.upsertHeartbeat(makeInput({ agent_id: "C" }));
    // 全部 status=unknown（未 tick）
    const counts = await repo.countByStatus();
    expect(counts.unknown).toBe(3);

    const m = new HeartbeatMonitor({ registry: repo, now: () => new Date("2026-06-29T12:00:00Z") });
    await m.tick();
    const counts2 = await repo.countByStatus();
    expect(counts2.green).toBe(3);
  });

  it("listAlerts 按 agent_id 过滤", async () => {
    const repo = new InMemoryAgentRegistry();
    await repo.upsertHeartbeat(makeInput({ agent_id: "A", queue_len: 2000 }));
    await repo.upsertHeartbeat(makeInput({ agent_id: "B", queue_len: 0 }));
    const m = new HeartbeatMonitor({ registry: repo, now: () => new Date("2026-06-29T12:00:00Z") });
    await m.tick();
    const alertsA = await repo.listAlerts({ agent_id: "A" });
    expect(alertsA.length).toBeGreaterThan(0);
    const alertsB = await repo.listAlerts({ agent_id: "B" });
    expect(alertsB.length).toBe(0);
  });
});
