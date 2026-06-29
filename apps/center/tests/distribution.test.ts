/**
 * antibiotic-rule-fleet · 分发调度器 + 回执聚合单测（Task #4）
 *
 * 覆盖：
 *  - happy path: 3 成员医院 → 全部 ack → ratio=1.0 → threshold_passed=true → status=completed
 *  - partial timeout: 2 ack + 1 timeout → ratio=0.667 → threshold_passed=false → status=partial
 *  - publish failure: 1 publish 拒绝 + 2 ok → ratio=0.667 → status=partial
 *  - empty member list rejected
 *  - ackSummary 多次调用结果稳定；未知 distribution_id 抛 NOT_FOUND
 */

import { describe, it, expect, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import {
  InMemoryStore,
  type Repo,
} from "../src/infra/db.js";
import {
  scheduleDistribution,
  ackSummary,
  recordAck,
  type ChannelAdapter,
  type MemberHospital,
  type PublishContext,
} from "../src/domain/distribution.js";
import {
  buildRulePackage,
  generateMockKeypairRsa256,
  type SealedRulePackage,
} from "../src/domain/signer.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeMembers(n: number): MemberHospital[] {
  const types = ["hl7_v2", "fhir_r4", "sql_view"];
  return Array.from({ length: n }, (_, i) => ({
    hospital_id: `H${String(i + 1).padStart(3, "0")}`,
    name: `示例医院${i + 1}`,
    adapter_type: types[i % types.length],
    channel_priority: ["mqtt", "https", "satellite_mock", "offline_usb"],
  }));
}

function makeSealedPkg(): SealedRulePackage {
  const phKP = generateMockKeypairRsa256();
  const mdKP = generateMockKeypairRsa256();
  const dsl = {
    rule_package_id: randomUUID(),
    version: "v2026.27",
    ddd_table_version: "v2025.18",
    effective_at: "2026-07-01T00:00:00+08:00",
    source_template_ref: "seed/rule_templates.json",
    entries: [
      {
        atc5: "J01CA04",
        generic_name: "示例广谱青霉素",
        tier: "restricted" as const,
        allowed_quals: ["attending", "associate_chief", "chief"] as const,
        notes: "占位：示例说明",
      },
      {
        atc5: "J01DD04",
        generic_name: "示例三代头孢",
        tier: "special" as const,
        allowed_quals: ["infection_md"] as const,
        notes: "占位：示例说明",
      },
    ],
    prev_version_ref: null,
    rollback_of: null,
  };
  return buildRulePackage(
    dsl,
    { signer_id: "P001", display_name: "示例药学主任", private_key: phKP.private_key, algorithm: "rsa256-fallback" },
    { signer_id: "M001", display_name: "示例医务主任", private_key: mdKP.private_key, algorithm: "rsa256-fallback" },
    { actor: "test" },
  );
}

/** 构造一个 mock 通道，按 rules 决定每个成员的行为 */
function makeMockChannel(
  repo: Repo,
  rules: Record<string, "ack" | "noack" | "reject">,
  ackDelayMs = 30,
): ChannelAdapter {
  return {
    name: "mock",
    async publish(ctx: PublishContext) {
      const rule = rules[ctx.member.hospital_id] ?? "ack";
      if (rule === "reject") {
        return { delivered: false, reason: "channel rejected (mock)" };
      }
      if (rule === "ack") {
        setTimeout(() => {
          void repo.saveAck({
            distribution_id: ctx.distributionId,
            pkg_id: ctx.pkg.rule_package_id,
            hospital_id: ctx.member.hospital_id,
            status: "ok",
            latency_ms: ackDelayMs,
          });
        }, ackDelayMs);
      }
      // noack: publish 成功但永远不写 ack → 触发 timeout
      return { delivered: true };
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("distribution scheduler (Task #4)", () => {
  let repo: Repo;

  beforeEach(async () => {
    repo = new InMemoryStore();
    await repo.migrate();
  });

  /** 模拟 POST /api/v1/rule-packages 路由侧的持久化 */
  async function persistPkg(pkg: SealedRulePackage) {
    await repo.saveRulePackage({
      id: pkg.rule_package_id,
      version: pkg.version,
      ddd_table_version: pkg.ddd_table_version,
      state: pkg.state,
      payload: pkg,
    });
  }

  it("happy path: all 3 members ack → ratio=1.0 → completed", async () => {
    const pkg = makeSealedPkg();
    await persistPkg(pkg);
    const members = makeMembers(3);
    const channel = makeMockChannel(repo, {
      H001: "ack",
      H002: "ack",
      H003: "ack",
    });

    const result = await scheduleDistribution(pkg, members, channel, repo, {
      ackTimeoutMs: 2000,
      pollIntervalMs: 20,
    });

    expect(result.distribution.status).toBe("completed");
    expect(result.statuses.every((s) => s.status === "ok")).toBe(true);

    const summary = await ackSummary(result.distribution_id, repo);
    expect(summary.total).toBe(3);
    expect(summary.acked).toBe(3);
    expect(summary.failed).toBe(0);
    expect(summary.timed_out).toBe(0);
    expect(summary.ratio).toBe(1);
    expect(summary.threshold_passed).toBe(true);

    // 持久化三表均写入
    const pkgRow = await repo.getRulePackage(pkg.rule_package_id);
    expect(pkgRow).not.toBeNull();
    const distRow = await repo.getDistribution(result.distribution_id);
    expect(distRow?.member_count).toBe(3);
    expect(distRow?.status).toBe("completed");
    const acks = await repo.listAcksByDistribution(result.distribution_id);
    expect(acks).toHaveLength(3);
  });

  it("partial timeout: 2 ack + 1 noack → ratio=0.667 → partial", async () => {
    const pkg = makeSealedPkg();
    const members = makeMembers(3);
    const channel = makeMockChannel(repo, {
      H001: "ack",
      H002: "ack",
      H003: "noack",
    });

    const result = await scheduleDistribution(pkg, members, channel, repo, {
      ackTimeoutMs: 200,
      pollIntervalMs: 20,
    });

    expect(result.distribution.status).toBe("partial");
    expect(result.statuses.find((s) => s.hospital_id === "H001")?.status).toBe("ok");
    expect(result.statuses.find((s) => s.hospital_id === "H002")?.status).toBe("ok");
    expect(result.statuses.find((s) => s.hospital_id === "H003")?.status).toBe("timeout");

    const summary = await ackSummary(result.distribution_id, repo);
    expect(summary.total).toBe(3);
    expect(summary.acked).toBe(2);
    expect(summary.timed_out).toBe(1);
    expect(summary.ratio).toBe(0.667);
    expect(summary.threshold_passed).toBe(false);
  });

  it("publish failure path: 1 rejected + 2 ack → ratio=0.667 → partial", async () => {
    const pkg = makeSealedPkg();
    const members = makeMembers(3);
    const channel = makeMockChannel(repo, {
      H001: "ack",
      H002: "reject",
      H003: "ack",
    });

    const result = await scheduleDistribution(pkg, members, channel, repo, {
      ackTimeoutMs: 500,
      pollIntervalMs: 20,
      retryAttempts: 0,
    });

    expect(result.distribution.status).toBe("partial");
    expect(result.statuses.find((s) => s.hospital_id === "H001")?.status).toBe("ok");
    expect(result.statuses.find((s) => s.hospital_id === "H002")?.status).toBe("failed");
    expect(result.statuses.find((s) => s.hospital_id === "H003")?.status).toBe("ok");

    const summary = await ackSummary(result.distribution_id, repo);
    expect(summary.acked).toBe(2);
    expect(summary.failed).toBe(1);
    expect(summary.ratio).toBe(0.667);
    expect(summary.threshold_passed).toBe(false);
  });

  it("empty member list is rejected", async () => {
    const pkg = makeSealedPkg();
    const channel: ChannelAdapter = {
      name: "noop",
      async publish() { return { delivered: true }; },
    };

    await expect(
      scheduleDistribution(pkg, [], channel, repo, { ackTimeoutMs: 100 }),
    ).rejects.toThrow(/member list is empty/i);
  });

  it("ackSummary returns stable shape across calls", async () => {
    const pkg = makeSealedPkg();
    const members = makeMembers(2);
    const channel = makeMockChannel(repo, { H001: "ack", H002: "ack" }, 10);

    const result = await scheduleDistribution(pkg, members, channel, repo, {
      ackTimeoutMs: 500,
      pollIntervalMs: 10,
    });

    const s1 = await ackSummary(result.distribution_id, repo);
    const s2 = await ackSummary(result.distribution_id, repo);
    expect(s1).toEqual(s2);
    expect(s1.total).toBe(2);
    expect(s1.acked).toBe(2);
    expect(s1.threshold_passed).toBe(true);
    expect(s1.member_statuses).toHaveLength(2);
  });

  it("ackSummary on unknown distribution returns NOT_FOUND error", async () => {
    await expect(ackSummary("nonexistent", repo)).rejects.toThrow(/not found/i);
  });

  it("recordAck persists envelope correctly", async () => {
    const pkg = makeSealedPkg();
    const members = makeMembers(1);
    const channel = makeMockChannel(repo, { H001: "noack" }, 0);

    const result = await scheduleDistribution(pkg, members, channel, repo, {
      ackTimeoutMs: 100,
      pollIntervalMs: 20,
    });

    // 模拟 agent 端稍后到达的 ack（覆盖 timeout）
    await recordAck(
      result.distribution_id,
      {
        pkg_id: pkg.rule_package_id,
        hospital_id: "H001",
        status: "ok",
        latency_ms: 150,
      },
      repo,
    );

    const summary = await ackSummary(result.distribution_id, repo);
    expect(summary.acked).toBe(1);
    expect(summary.timed_out).toBe(0);
  });
});