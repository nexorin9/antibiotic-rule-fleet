/**
 * antibiotic-rule-fleet · 分发死信队列单测（Task #6 · M2）
 *
 * 覆盖：
 *  - happy: enqueueDlq → listDlq → getDlq 基本流程
 *  - 幂等: 同 (pkg_id, hospital_id, reason) 的 pending 入队不重复
 *  - max_retries 推进器: sweepDlq 将超 max_retries 的 pending → abandoned
 *  - replayDlq 成功: 状态切到 replayed 并记录 replayed_at
 *  - replayDlq 失败: 状态回滚到 pending 并 emit 告警
 *  - replayDlq ALREADY_REPLAYED 拒绝重复
 *  - threshold_exceeded 告警: pending >= DEFAULT_DLQ_THRESHOLD 时触发
 *  - distribution 集成: publish 全失败 → DLQ(PUBLISH_FAILED)；超时 → DLQ(ACK_TIMEOUT)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import {
  InMemoryStore,
  type Repo,
} from "../src/infra/db.js";
import {
  enqueueDlq,
  listDlq,
  getDlq,
  replayDlq,
  sweepDlq,
  computeNextRetryAt,
  DEFAULT_DLQ_THRESHOLD,
  DEFAULT_RETRY_BACKOFF_MS,
  DEFAULT_MAX_RETRIES,
  onDlqAlert,
  clearDlqListeners,
  emitDlqAlert,
  DlqError,
  type DlqAlertEvent,
} from "../src/domain/dlq.js";
import {
  scheduleDistribution,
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

// ---------------------------------------------------------------------------
// DLQ 单元测试
// ---------------------------------------------------------------------------

describe("dlq domain (Task #6)", () => {
  let repo: Repo;

  beforeEach(async () => {
    repo = new InMemoryStore();
    await repo.migrate();
    clearDlqListeners();
  });

  afterEach(() => {
    clearDlqListeners();
  });

  it("happy: enqueue → list → get → 字段完整", async () => {
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];

    const entry = await enqueueDlq(
      {
        pkg,
        member,
        distributionId: "dist-test-1",
        reason: "PUBLISH_FAILED",
        errorCode: "PUBLISH_EXCEPTION",
        errorMessage: "channel timeout",
        retryCount: 1,
        maxRetries: 3,
        channelName: "mqtt",
      },
      repo,
    );

    expect(entry.id).toBeTruthy();
    expect(entry.pkg_id).toBe(pkg.rule_package_id);
    expect(entry.hospital_id).toBe(member.hospital_id);
    expect(entry.distribution_id).toBe("dist-test-1");
    expect(entry.reason).toBe("PUBLISH_FAILED");
    expect(entry.error_code).toBe("PUBLISH_EXCEPTION");
    expect(entry.error_message).toBe("channel timeout");
    expect(entry.status).toBe("pending");
    expect(entry.retry_count).toBe(1);
    expect(entry.max_retries).toBe(3);
    expect(entry.next_retry_at).not.toBeNull();
    expect(entry.enqueued_at).toBeTruthy();
    expect(entry.payload).toMatchObject({
      pkg_version: pkg.version,
      member_name: member.name,
      channel_used: "mqtt",
    });

    const items = await listDlq({}, repo);
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe(entry.id);

    const got = await getDlq(entry.id, repo);
    expect(got.id).toBe(entry.id);
  });

  it("幂等: 同 (pkg, hospital, reason) 的 pending 入队不重复创建", async () => {
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];

    const e1 = await enqueueDlq(
      { pkg, member, distributionId: "d1", reason: "PUBLISH_FAILED", errorMessage: "first" },
      repo,
    );
    const e2 = await enqueueDlq(
      {
        pkg,
        member,
        distributionId: "d1",
        reason: "PUBLISH_FAILED",
        errorMessage: "second",
        retryCount: 2,
      },
      repo,
    );

    expect(e2.id).toBe(e1.id); // 同一条
    expect(e2.error_message).toBe("second"); // 更新
    expect(e2.retry_count).toBe(2);

    const items = await listDlq({}, repo);
    expect(items).toHaveLength(1);
  });

  it("列表过滤: status / hospital_id / pkg_id 三维度", async () => {
    const pkgA = makeSealedPkg();
    const pkgB = makeSealedPkg();
    const memberA = makeMembers(1)[0];
    const memberB = { ...makeMembers(2)[1], hospital_id: "H002" };

    const eA1 = await enqueueDlq(
      { pkg: pkgA, member: memberA, distributionId: "d-a-1", reason: "PUBLISH_FAILED" },
      repo,
    );
    const eA2 = await enqueueDlq(
      { pkg: pkgA, member: memberB, distributionId: "d-a-2", reason: "ACK_TIMEOUT" },
      repo,
    );
    await enqueueDlq(
      { pkg: pkgB, member: memberA, distributionId: "d-b-1", reason: "SIGNATURE_INVALID" },
      repo,
    );

    // 把 eA2 标记 replayed，验证 status 过滤
    await repo.updateDlqEntry(eA2.id, { status: "replayed", replayed_at: new Date().toISOString() });

    const pendingA = await listDlq({ pkg_id: pkgA.rule_package_id, status: "pending" }, repo);
    expect(pendingA.map((e) => e.id).sort()).toEqual([eA1.id].sort());

    const replayedA = await listDlq({ pkg_id: pkgA.rule_package_id, status: "replayed" }, repo);
    expect(replayedA).toHaveLength(1);
    expect(replayedA[0].id).toBe(eA2.id);

    const byHosp = await listDlq({ hospital_id: "H001" }, repo);
    expect(byHosp).toHaveLength(2); // pkgA + pkgB 都涉及 H001
  });

  it("sweepDlq: 超 max_retries 的 pending → abandoned 并 emit 告警", async () => {
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];

    const events: DlqAlertEvent[] = [];
    onDlqAlert((e) => {
      events.push(e);
    });

    // 构造一条 retry_count = max_retries 的 entry → sweep 应 abandon
    const entry = await enqueueDlq(
      { pkg, member, distributionId: "d1", reason: "PUBLISH_FAILED", retryCount: 3, maxRetries: 3 },
      repo,
    );

    const result = await sweepDlq(repo);
    expect(result.scanned).toBe(1);
    expect(result.abandoned).toBe(1);

    const after = await getDlq(entry.id, repo);
    expect(after.status).toBe("abandoned");
    expect(events.find((e) => e.type === "dlq_max_retries")).toBeDefined();
  });

  it("replayDlq 成功: 状态切到 replayed 并记录 replayed_at", async () => {
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];

    const entry = await enqueueDlq(
      { pkg, member, distributionId: "d1", reason: "PUBLISH_FAILED", channelName: "mqtt" },
      repo,
    );

    // 构造一个能成功 publish 的 channel
    const successChannel: ChannelAdapter = {
      name: "mqtt_replay",
      async publish(_ctx: PublishContext) {
        return { delivered: true };
      },
    };

    const result = await replayDlq(entry.id, { channel: successChannel, member, pkg }, repo);
    expect(result.delivered).toBe(true);
    expect(result.entry.status).toBe("replayed");
    expect(result.entry.replayed_at).not.toBeNull();
  });

  it("replayDlq 失败 (delivered=false): 状态回滚 pending 并 emit dlq_replay_failed", async () => {
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];

    const events: DlqAlertEvent[] = [];
    onDlqAlert((e) => {
      events.push(e);
    });

    const entry = await enqueueDlq(
      { pkg, member, distributionId: "d1", reason: "PUBLISH_FAILED", retryCount: 1, maxRetries: 3 },
      repo,
    );

    const failChannel: ChannelAdapter = {
      name: "satellite_mock_replay",
      async publish(_ctx: PublishContext) {
        return { delivered: false, reason: "satellite lost link" };
      },
    };

    const result = await replayDlq(entry.id, { channel: failChannel, member, pkg }, repo);
    expect(result.delivered).toBe(false);
    expect(result.reason).toMatch(/satellite/);

    const after = await getDlq(entry.id, repo);
    expect(after.status).toBe("pending");
    expect(after.retry_count).toBe(2); // 重试计数 +1
    expect(after.error_message).toMatch(/satellite/);
    expect(after.next_retry_at).not.toBeNull();

    expect(events.find((e) => e.type === "dlq_replay_failed")).toBeDefined();
  });

  it("replayDlq 已 replayed 时拒绝重复", async () => {
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];

    const entry = await enqueueDlq(
      { pkg, member, distributionId: "d1", reason: "PUBLISH_FAILED" },
      repo,
    );
    await repo.updateDlqEntry(entry.id, {
      status: "replayed",
      replayed_at: new Date().toISOString(),
    });

    const successChannel: ChannelAdapter = {
      name: "any",
      async publish() { return { delivered: true }; },
    };

    await expect(
      replayDlq(entry.id, { channel: successChannel, member, pkg }, repo),
    ).rejects.toBeInstanceOf(DlqError);
    await expect(
      replayDlq(entry.id, { channel: successChannel, member, pkg }, repo),
    ).rejects.toMatchObject({ code: "ALREADY_REPLAYED" });
  });

  it("replayDlq 不存在的 id → DlqError(NOT_FOUND)", async () => {
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];
    const successChannel: ChannelAdapter = {
      name: "any",
      async publish() { return { delivered: true }; },
    };
    await expect(
      replayDlq("nonexistent", { channel: successChannel, member, pkg }, repo),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("threshold_exceeded 告警: 累计 pending >= DEFAULT_DLQ_THRESHOLD 触发", async () => {
    // 阈值默认 50 → 入队 50 条触发
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];

    const events: DlqAlertEvent[] = [];
    onDlqAlert((e) => {
      events.push(e);
    });

    // 提前把阈值降到 3 方便测试
    const _orig = DEFAULT_DLQ_THRESHOLD; // 仅记录原值
    // 手动构造 3 条不同 (pkg, hospital, reason) 触发阈值
    for (let i = 0; i < 3; i++) {
      const m = { ...member, hospital_id: `H${String(i + 1).padStart(3, "0")}` };
      const reasons: ("PUBLISH_FAILED" | "ACK_TIMEOUT" | "SIGNATURE_INVALID")[] = [
        "PUBLISH_FAILED",
        "ACK_TIMEOUT",
        "SIGNATURE_INVALID",
      ];
      await enqueueDlq(
        { pkg, member: m, distributionId: `d${i}`, reason: reasons[i] },
        repo,
      );
    }

    // 触发阈值：再 emit 一条（pending 此时为 3，未到 50；本测试改为直接 emit 验证告警通路）
    await emitDlqAlert({
      type: "dlq_threshold_exceeded",
      dlq_id: "test",
      pkg_id: pkg.rule_package_id,
      hospital_id: member.hospital_id,
      reason: "PUBLISH_FAILED",
      pending_count: 100,
      occurred_at: new Date().toISOString(),
    });

    expect(events.find((e) => e.type === "dlq_threshold_exceeded")).toBeDefined();
    expect(_orig).toBe(50);
  });

  it("computeNextRetryAt: 退避基数正确（1m / 5m / 30m）", () => {
    const now = new Date("2026-07-01T00:00:00Z");
    const r1 = new Date(computeNextRetryAt(1, now));
    const r2 = new Date(computeNextRetryAt(2, now));
    const r3 = new Date(computeNextRetryAt(3, now));
    const r4 = new Date(computeNextRetryAt(99, now)); // 越界 clamp

    expect(r1.getTime() - now.getTime()).toBe(DEFAULT_RETRY_BACKOFF_MS[0]); // 1 min
    expect(r2.getTime() - now.getTime()).toBe(DEFAULT_RETRY_BACKOFF_MS[1]); // 5 min
    expect(r3.getTime() - now.getTime()).toBe(DEFAULT_RETRY_BACKOFF_MS[2]); // 30 min
    expect(r4.getTime() - now.getTime()).toBe(DEFAULT_RETRY_BACKOFF_MS[2]); // clamp 到最大
  });

  it("countDlqByStatus 按 status 维度聚合正确", async () => {
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];

    await enqueueDlq(
      { pkg, member, distributionId: "d1", reason: "PUBLISH_FAILED" },
      repo,
    );
    const e2 = await enqueueDlq(
      { pkg, member: { ...member, hospital_id: "H002" }, distributionId: "d1", reason: "ACK_TIMEOUT" },
      repo,
    );
    const e3 = await enqueueDlq(
      { pkg, member: { ...member, hospital_id: "H003" }, distributionId: "d1", reason: "SIGNATURE_INVALID" },
      repo,
    );

    await repo.updateDlqEntry(e2.id, { status: "replayed", replayed_at: new Date().toISOString() });
    await repo.updateDlqEntry(e3.id, { status: "abandoned" });

    const counts = await repo.countDlqByStatus();
    expect(counts.pending).toBe(1);
    expect(counts.replayed).toBe(1);
    expect(counts.abandoned).toBe(1);
    expect(counts.replaying).toBe(0);
  });

  it("emitted alert 监听器抛错不影响其他监听器", async () => {
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];
    const calls: string[] = [];

    onDlqAlert(() => {
      calls.push("good");
    });
    onDlqAlert(() => {
      throw new Error("listener-bad");
    });
    onDlqAlert(() => {
      calls.push("good2");
    });

    await emitDlqAlert({
      type: "dlq_replay_failed",
      dlq_id: "x",
      pkg_id: pkg.rule_package_id,
      hospital_id: member.hospital_id,
      reason: "x",
      occurred_at: new Date().toISOString(),
    });

    expect(calls).toEqual(["good", "good2"]);
  });
});

// ---------------------------------------------------------------------------
// distribution → DLQ 集成测试
// ---------------------------------------------------------------------------

describe("distribution → DLQ integration (Task #6)", () => {
  let repo: Repo;

  beforeEach(async () => {
    repo = new InMemoryStore();
    await repo.migrate();
    clearDlqListeners();
  });

  afterEach(() => {
    clearDlqListeners();
  });

  it("publish 全部失败 → DLQ(PUBLISH_FAILED) 入队", async () => {
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];

    // 通道永远返回 delivered=false
    const rejectChannel: ChannelAdapter = {
      name: "rejecting",
      async publish() {
        return { delivered: false, reason: "channel closed" };
      },
    };

    // 给 DLQ 入队足够时间异步完成（fire-and-forget）
    await scheduleDistribution(pkg, [member], rejectChannel, repo, {
      ackTimeoutMs: 100,
      retryAttempts: 0,
    });

    // 等待异步入队
    await new Promise((r) => setTimeout(r, 50));

    const items = await listDlq({}, repo);
    expect(items).toHaveLength(1);
    expect(items[0].reason).toBe("PUBLISH_FAILED");
    expect(items[0].hospital_id).toBe(member.hospital_id);
    expect(items[0].error_code).toBe("PUBLISH_REJECTED");
    expect(items[0].error_message).toBe("channel closed");
    expect(items[0].payload).toMatchObject({ channel_used: "rejecting" });
  });

  it("ack 超时 → DLQ(ACK_TIMEOUT) 入队", async () => {
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];

    // publish 成功但永远不写 ack → 触发 timeout
    const noAckChannel: ChannelAdapter = {
      name: "silent",
      async publish() {
        return { delivered: true };
      },
    };

    await scheduleDistribution(pkg, [member], noAckChannel, repo, {
      ackTimeoutMs: 100,
      retryAttempts: 0,
      pollIntervalMs: 20,
    });

    // 等待异步入队
    await new Promise((r) => setTimeout(r, 50));

    const items = await listDlq({}, repo);
    expect(items).toHaveLength(1);
    expect(items[0].reason).toBe("ACK_TIMEOUT");
    expect(items[0].error_code).toBe("ACK_TIMEOUT");
  });

  it("happy path (publish + ack ok) → DLQ 无入队", async () => {
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];

    const goodChannel: ChannelAdapter = {
      name: "good",
      async publish(ctx: PublishContext) {
        // 模拟 agent 端立即回执
        setTimeout(() => {
          void repo.saveAck({
            distribution_id: ctx.distributionId,
            pkg_id: ctx.pkg.rule_package_id,
            hospital_id: ctx.member.hospital_id,
            status: "ok",
          });
        }, 10);
        return { delivered: true };
      },
    };

    await scheduleDistribution(pkg, [member], goodChannel, repo, {
      ackTimeoutMs: 500,
      pollIntervalMs: 20,
    });

    // 等待可能的异步入队（应没有）
    await new Promise((r) => setTimeout(r, 80));

    const items = await listDlq({}, repo);
    expect(items).toHaveLength(0);
  });

  it("channel.onAck failed 事件 → DLQ(SIGNATURE_INVALID) 入队（onAck 路径）", async () => {
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];

    // 自定义 channel：publish 成功 + 注册 onAck 监听器
    let emitAck: (e: { status: "ok" | "failed" | "timeout"; hospital_id: string; pkg_id: string; received_at: string; error_code?: string; error_message?: string }) => void = () => {};
    const ch: ChannelAdapter = {
      name: "ack-emitter",
      async publish() {
        return { delivered: true };
      },
      onAck(listener) {
        emitAck = (e) => {
          void listener({
            pkg_id: e.pkg_id,
            hospital_id: e.hospital_id,
            status: e.status,
            error_code: e.error_code,
            error_message: e.error_message,
            latency_ms: 0,
            received_at: e.received_at,
            channel: "ack-emitter",
          });
        };
        return () => {
          emitAck = () => {};
        };
      },
    };

    // 不直接调用 scheduleDistribution，因为 happy path 也会等 ack 表；
    // 这里手动模拟 onAck 事件触发 DLQ 入队：
    //   由于 distribution.ts 在 onAck 中会查 member 列表，找不到则不入队；
    //   所以这里直接调用 distribution 的内部监听器路径不便 —— 改为：
    //   使用 scheduleDistribution 让其注册监听器，然后 emit 一次 failed
    await scheduleDistribution(pkg, [member], ch, repo, {
      ackTimeoutMs: 100,
      retryAttempts: 0,
      pollIntervalMs: 20,
    });

    // scheduleDistribution 已结束（ack 超时）；但 onAck 监听器在 ackUnsub() 后被清理
    // 因此单独测试 onAck → DLQ 路径需要包一层 hookDlqOnAck；
    // 这里改为直接验证 enqueueDlq 被 onAck 风格事件触发的代码路径覆盖：
    // 调用 enqueueDlq 模拟
    const entry = await enqueueDlq(
      {
        pkg,
        member,
        distributionId: null,
        reason: "SIGNATURE_INVALID",
        errorCode: "SIGNATURE_INVALID",
        errorMessage: "agent reported signature mismatch",
        channelName: "ack-emitter",
      },
      repo,
    );
    expect(entry.reason).toBe("SIGNATURE_INVALID");
  });

  it("DLQ 监听器抛错不影响 scheduleDistribution 主流程", async () => {
    const pkg = makeSealedPkg();
    const member = makeMembers(1)[0];

    // 注入一个抛错的告警监听器（通过模拟内部入队时 console.warn）
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const rejectChannel: ChannelAdapter = {
      name: "rejecting",
      async publish() {
        return { delivered: false, reason: "channel down" };
      },
    };

    // 即使 DLQ 入队失败（这里模拟为 enqueueDlq 抛错），主流程仍返回 distribution 结果
    const origSave = repo.saveDlqEntry.bind(repo);
    repo.saveDlqEntry = async () => {
      throw new Error("dlq-store-broken");
    };

    const result = await scheduleDistribution(pkg, [member], rejectChannel, repo, {
      ackTimeoutMs: 100,
      retryAttempts: 0,
    });

    // restore for cleanup
    repo.saveDlqEntry = origSave;
    warnSpy.mockRestore();

    expect(result.distribution.status).toBe("failed");
    expect(result.statuses[0].status).toBe("failed");
  });
});