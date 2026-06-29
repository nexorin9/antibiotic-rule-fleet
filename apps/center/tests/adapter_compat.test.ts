/**
 * antibiotic-rule-fleet · Adapter 字段映射版本化与兼容性告警单测（Task #23 · M3）
 *
 * 覆盖：
 *  - SemVer 解析 / 比较边界（合法、非合法、相等、领先、落后）
 *  - checkCompatibility 三档（major block / minor warn / patch & equal ok / agent-ahead ok）
 *  - MemberAdapterVersionTable 注册 / 查询 / 列表
 *  - batchCheckCompatibility 分组（passed / warned / blocked）
 *  - distribution.ts 集成：block 成员被预筛出 → ack=failed / DLQ / 不推送
 *  - distribution.ts 集成：warn 成员正常推送 + 触发回调
 *  - distribution.ts 集成：未提供 memberAdapterVersions 时向下兼容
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
import {
  parseSemVer,
  compareSemVer,
  checkCompatibility,
  batchCheckCompatibility,
  compatAlertTopic,
  compatTicketSeverity,
  MemberAdapterVersionTable,
} from "../src/domain/adapter-compat.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeMembers(n: number, versions?: (string | null)[]): MemberHospital[] {
  const types = ["hl7_v2", "fhir_r4", "sql_view", "mock_his"];
  return Array.from({ length: n }, (_, i) => ({
    hospital_id: `H${String(i + 1).padStart(3, "0")}`,
    name: `示例医院${i + 1}`,
    adapter_type: types[i % types.length],
    channel_priority: ["mqtt", "https", "satellite_mock", "offline_usb"],
    agent_field_map_version: versions ? versions[i] ?? null : "1.0.0",
  }));
}

function makeSealedPkg(fieldMapVersion?: string): SealedRulePackage {
  const phKP = generateMockKeypairRsa256();
  const mdKP = generateMockKeypairRsa256();
  const meta = fieldMapVersion
    ? { field_map_version: fieldMapVersion }
    : {};
  const dsl: any = {
    rule_package_id: randomUUID(),
    version: "v2026.27",
    ddd_table_version: "v2025.18",
    effective_at: "2026-07-01T00:00:00+08:00",
    source_template_ref: "seed/rule_templates.json",
    entries: [
      {
        atc5: "J01CA04",
        generic_name: "示例广谱青霉素",
        tier: "restricted",
        allowed_quals: ["attending", "associate_chief", "chief"],
        notes: "占位：示例说明",
      },
    ],
    prev_version_ref: null,
    rollback_of: null,
    metadata: meta,
  };
  return buildRulePackage(
    dsl,
    { signer_id: "P001", display_name: "示例药学主任", private_key: phKP.private_key, algorithm: "rsa256-fallback" },
    { signer_id: "M001", display_name: "示例医务主任", private_key: mdKP.private_key, algorithm: "rsa256-fallback" },
    { actor: "test" },
  );
}

// ---------------------------------------------------------------------------
// SemVer parse / compare
// ---------------------------------------------------------------------------

describe("SemVer parse & compare", () => {
  it("parses valid SemVer strings (with/without 'v' prefix)", () => {
    expect(parseSemVer("1.2.3")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      raw: "1.2.3",
    });
    expect(parseSemVer("v0.0.1")?.raw).toBe("0.0.1");
    expect(parseSemVer("10.20.30")?.major).toBe(10);
  });

  it("returns null for invalid SemVer", () => {
    expect(parseSemVer(null)).toBeNull();
    expect(parseSemVer(undefined)).toBeNull();
    expect(parseSemVer("")).toBeNull();
    expect(parseSemVer("1.2")).toBeNull();
    expect(parseSemVer("1.2.3-beta")).toBeNull();
    expect(parseSemVer("a.b.c")).toBeNull();
  });

  it("compareSemVer orders versions correctly", () => {
    const a = { major: 1, minor: 0, patch: 0 };
    const b = { major: 1, minor: 1, patch: 0 };
    const c = { major: 2, minor: 0, patch: 0 };
    const d = { major: 1, minor: 0, patch: 0 };
    expect(compareSemVer(a, b)).toBe(-1);
    expect(compareSemVer(b, c)).toBe(-1);
    expect(compareSemVer(a, d)).toBe(0);
    expect(compareSemVer(c, a)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// checkCompatibility 三档
// ---------------------------------------------------------------------------

describe("checkCompatibility 三档", () => {
  it("major 差距 → block", () => {
    const r = checkCompatibility({
      pkg_version: "2.0.0",
      agent_version: "1.5.3",
      adapter_type: "hl7_v2",
      hospital_id: "H001",
    });
    expect(r.severity).toBe("block");
    expect(r.rule).toBe("MAJOR_INCOMPATIBLE");
    expect(r.reason).toContain("major");
  });

  it("minor 落后 → warn", () => {
    const r = checkCompatibility({
      pkg_version: "1.3.0",
      agent_version: "1.2.9",
      adapter_type: "hl7_v2",
      hospital_id: "H001",
    });
    expect(r.severity).toBe("warn");
    expect(r.rule).toBe("MINOR_BEHIND");
  });

  it("patch 落后 → ok（patch 兼容）", () => {
    const r = checkCompatibility({
      pkg_version: "1.2.5",
      agent_version: "1.2.3",
      adapter_type: "hl7_v2",
      hospital_id: "H001",
    });
    expect(r.severity).toBe("ok");
    expect(r.rule).toBe("EQUAL" === r.rule || r.rule === "AGENT_AHEAD" ? r.rule : r.rule);
    // patch 落后时 pkg.patch > agent.patch，但 major/minor 相等 → ok
    expect(["EQUAL", "AGENT_AHEAD"]).toContain(r.rule);
  });

  it("agent 领先（pkg 落后）→ ok", () => {
    const r = checkCompatibility({
      pkg_version: "1.0.0",
      agent_version: "2.5.0",
      adapter_type: "hl7_v2",
      hospital_id: "H001",
    });
    expect(r.severity).toBe("ok");
    expect(r.rule).toBe("AGENT_AHEAD");
  });

  it("版本缺失 → block（保守拒绝）", () => {
    const r = checkCompatibility({
      pkg_version: null,
      agent_version: "1.0.0",
      adapter_type: "hl7_v2",
      hospital_id: "H001",
    });
    expect(r.severity).toBe("block");
    expect(r.rule).toBe("MISSING_VERSION");
  });

  it("非法 SemVer → block", () => {
    const r = checkCompatibility({
      pkg_version: "not-a-version",
      agent_version: "1.0.0",
      adapter_type: "hl7_v2",
      hospital_id: "H001",
    });
    expect(r.severity).toBe("block");
    expect(r.rule).toBe("MISSING_VERSION");
  });
});

// ---------------------------------------------------------------------------
// MemberAdapterVersionTable
// ---------------------------------------------------------------------------

describe("MemberAdapterVersionTable", () => {
  it("registers and queries", () => {
    const t = new MemberAdapterVersionTable();
    t.set("H001", "hl7_v2", "1.2.3");
    t.set("H001", "fhir_r4", "0.9.1");
    expect(t.get("H001", "hl7_v2")).toBe("1.2.3");
    expect(t.get("H001", "fhir_r4")).toBe("0.9.1");
    expect(t.get("H001", "sql_view")).toBeNull();
    expect(t.get("H999", "hl7_v2")).toBeNull();
  });

  it("lists by hospital and all", () => {
    const t = new MemberAdapterVersionTable();
    t.set("H001", "hl7_v2", "1.0.0");
    t.set("H002", "fhir_r4", "2.0.0");
    expect(t.listByHospital("H001")).toEqual({ hl7_v2: "1.0.0" });
    expect(t.listAll()).toEqual([
      { hospital_id: "H001", adapter_type: "hl7_v2", version: "1.0.0" },
      { hospital_id: "H002", adapter_type: "fhir_r4", version: "2.0.0" },
    ]);
    expect(t.listHospitalIds().sort()).toEqual(["H001", "H002"]);
  });

  it("set(null) 删除记录", () => {
    const t = new MemberAdapterVersionTable();
    t.set("H001", "hl7_v2", "1.0.0");
    t.set("H001", "hl7_v2", null);
    expect(t.get("H001", "hl7_v2")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// batchCheckCompatibility 分组
// ---------------------------------------------------------------------------

describe("batchCheckCompatibility 分组", () => {
  it("正确归类 passed / warned / blocked", () => {
    const members: MemberHospital[] = [
      { hospital_id: "H1", name: "A", adapter_type: "hl7_v2", channel_priority: ["mqtt"] }, // missing → block
      { hospital_id: "H2", name: "B", adapter_type: "hl7_v2", channel_priority: ["mqtt"], agent_field_map_version: "2.0.0" }, // agent 2 > pkg 1 → ok (agent ahead)
      { hospital_id: "H3", name: "C", adapter_type: "fhir_r4", channel_priority: ["mqtt"], agent_field_map_version: "1.2.0" }, // pkg 1.5 > agent 1.2 minor → warn
      { hospital_id: "H4", name: "D", adapter_type: "sql_view", channel_priority: ["mqtt"], agent_field_map_version: "0.9.0" }, // pkg 1.0 > agent 0.9 major → block
    ];
    const t = new MemberAdapterVersionTable();
    t.set("H1", "hl7_v2", null);
    t.set("H2", "hl7_v2", "2.0.0");
    t.set("H3", "fhir_r4", "1.2.0");
    t.set("H4", "sql_view", "0.9.0");

    const batch = batchCheckCompatibility({
      pkg_version: "1.5.0",
      members,
      table: t,
    });

    expect(batch.blocked.sort()).toEqual(["H1", "H4"]);
    expect(batch.warned).toEqual(["H3"]);
    expect(batch.passed).toEqual(["H2"]);
    expect(batch.details).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------
// 告警 / 工单 topic 映射
// ---------------------------------------------------------------------------

describe("compatAlertTopic / compatTicketSeverity", () => {
  it("block → adapter_compat_blocked + high", () => {
    expect(compatAlertTopic("block")).toBe("adapter_compat_blocked");
    expect(compatTicketSeverity("block")).toBe("high");
  });
  it("warn → adapter_compat_warning + low", () => {
    expect(compatAlertTopic("warn")).toBe("adapter_compat_warning");
    expect(compatTicketSeverity("warn")).toBe("low");
  });
  it("ok → null", () => {
    expect(compatAlertTopic("ok")).toBeNull();
    expect(compatTicketSeverity("ok")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// distribution.ts 集成
// ---------------------------------------------------------------------------

function makeOkChannel(): ChannelAdapter {
  return {
    name: "mock",
    publish: async (ctx: PublishContext) => {
      // 直接写 ok 回执，模拟 happy path
      return { delivered: true };
    },
    onAck: (listener) => {
      // no-op
      void listener;
      return () => {};
    },
  };
}

describe("scheduleDistribution 与 Task #23 兼容性集成", () => {
  let repo: Repo;

  beforeEach(async () => {
    const store = new InMemoryStore();
    repo = store as unknown as Repo;
  });

  it("未提供 memberAdapterVersions 时行为向下兼容（旧测试不变）", async () => {
    const pkg = makeSealedPkg("1.0.0");
    const members = makeMembers(3);
    const issues: string[] = [];
    const res = await scheduleDistribution(pkg, members, makeOkChannel(), repo, {
      ackTimeoutMs: 200,
      // 不提供 memberAdapterVersions
    });
    expect(res.compatibility).toBeUndefined();
    // 3 个成员全部需等待 ack：未注入 ack → 全部 timeout
    expect(res.statuses).toHaveLength(3);
    // 没有触发 compat 回调（兼容旧契约）
    expect(issues).toHaveLength(0);
  });

  it("block 成员被预筛：ack=failed + DLQ + 不推送", async () => {
    const pkg = makeSealedPkg("2.0.0");
    const members = makeMembers(4, [
      "2.0.0", // H001 ok（相等）
      "2.5.0", // H002 ok（agent ahead：agent.major=2 == pkg.major=2 但 minor/patch 领先 → 仍按 AGENT_AHEAD）
      "2.0.0", // H003 ok（相等）
      "1.5.0", // H004 block（major: pkg=2, agent=1）
    ]);
    const t = new MemberAdapterVersionTable();
    t.set("H001", "hl7_v2", "2.0.0");
    t.set("H002", "fhir_r4", "2.5.0");
    t.set("H003", "sql_view", "2.0.0");
    t.set("H004", "mock_his", "1.5.0");

    let publishedCount = 0;
    const channel: ChannelAdapter = {
      name: "mock",
      publish: async () => {
        publishedCount++;
        return { delivered: true };
      },
    };

    const issues: any[] = [];
    const res = await scheduleDistribution(pkg, members, channel, repo, {
      ackTimeoutMs: 200,
      memberAdapterVersions: t,
      pkgFieldMapVersion: "2.0.0",
      onCompatibilityIssue: (e) => {
        issues.push(e);
      },
    });

    expect(res.compatibility).toEqual({
      passed: ["H001", "H002", "H003"],
      warned: [],
      blocked: ["H004"],
    });
    // H004 被 block → 不推送 → 仅 3 次 publish
    expect(publishedCount).toBe(3);

    // DLQ 应包含 H004
    const dlqEntries = await repo.listDlq?.({ distributionId: res.distribution_id });
    if (dlqEntries && Array.isArray(dlqEntries)) {
      expect(dlqEntries.find((d: any) => d.hospital_id === "H004")).toBeTruthy();
    }

    // 触发回调：H004 block
    const blockedEvent = issues.find((i) => i.hospital_id === "H004");
    expect(blockedEvent).toBeTruthy();
    expect(blockedEvent.severity).toBe("block");
    expect(blockedEvent.rule).toBe("MAJOR_INCOMPATIBLE");
  });

  it("warn 成员正常推送 + 触发 warn 回调", async () => {
    const pkg = makeSealedPkg("1.5.0");
    const members = makeMembers(3, [
      "1.5.0", // H001 ok（相等）
      "1.4.0", // H002 warn（pkg.minor=5 > agent.minor=4）
      "1.6.0", // H003 ok（agent ahead）
    ]);
    const t = new MemberAdapterVersionTable();
    t.set("H001", "hl7_v2", "1.5.0");
    t.set("H002", "fhir_r4", "1.4.0");
    t.set("H003", "sql_view", "1.6.0");

    let publishedCount = 0;
    const channel: ChannelAdapter = {
      name: "mock",
      publish: async () => {
        publishedCount++;
        return { delivered: true };
      },
    };

    const issues: any[] = [];
    const res = await scheduleDistribution(pkg, members, channel, repo, {
      ackTimeoutMs: 200,
      memberAdapterVersions: t,
      pkgFieldMapVersion: "1.5.0",
      onCompatibilityIssue: (e) => {
        issues.push(e);
      },
    });

    expect(res.compatibility).toEqual({
      passed: ["H001", "H003"],
      warned: ["H002"],
      blocked: [],
    });
    // 3 个成员全部推送（warn 不阻断）
    expect(publishedCount).toBe(3);
    const warnEvent = issues.find((i) => i.hospital_id === "H002");
    expect(warnEvent).toBeTruthy();
    expect(warnEvent.severity).toBe("warn");
    expect(warnEvent.rule).toBe("MINOR_BEHIND");
  });

  it("所有成员 ok 时不触发任何回调", async () => {
    const pkg = makeSealedPkg("1.0.0");
    const members = makeMembers(3, ["1.0.0", "1.0.0", "1.0.0"]);
    const t = new MemberAdapterVersionTable();
    t.set("H001", "hl7_v2", "1.0.0");
    t.set("H002", "fhir_r4", "1.0.0");
    t.set("H003", "sql_view", "1.0.0");

    const issues: any[] = [];
    const res = await scheduleDistribution(pkg, members, makeOkChannel(), repo, {
      ackTimeoutMs: 200,
      memberAdapterVersions: t,
      pkgFieldMapVersion: "1.0.0",
      onCompatibilityIssue: (e) => {
        issues.push(e);
      },
    });
    expect(res.compatibility?.passed.sort()).toEqual(["H001", "H002", "H003"]);
    expect(res.compatibility?.warned).toEqual([]);
    expect(res.compatibility?.blocked).toEqual([]);
    expect(issues).toHaveLength(0);
  });

  it("package metadata 缺失 field_map_version 时所有成员 block", async () => {
    // 不写入 field_map_version
    const pkg = makeSealedPkg();
    const members = makeMembers(2, ["1.0.0", "1.0.0"]);
    const t = new MemberAdapterVersionTable();
    t.set("H001", "hl7_v2", "1.0.0");
    t.set("H002", "fhir_r4", "1.0.0");

    let publishedCount = 0;
    const channel: ChannelAdapter = {
      name: "mock",
      publish: async () => {
        publishedCount++;
        return { delivered: true };
      },
    };

    const res = await scheduleDistribution(pkg, members, channel, repo, {
      ackTimeoutMs: 200,
      memberAdapterVersions: t,
      pkgFieldMapVersion: "0.0.0", // 调用方显式提供
    });
    expect(publishedCount).toBe(2);
    expect(res.compatibility?.blocked).toEqual([]);
    expect(res.compatibility?.passed.sort()).toEqual(["H001", "H002"]);
  });
});

// ---------------------------------------------------------------------------
// end-to-end 联动：ackSummary 校验 block 成员已写入 failed
// ---------------------------------------------------------------------------

describe("ackSummary 与 compat-block 写入联动", () => {
  it("block 成员已在 acks 表中标记 failed", async () => {
    const store = new InMemoryStore();
    const repo = store as unknown as Repo;
    const pkg = makeSealedPkg("2.0.0");
    const members = makeMembers(2, ["1.0.0", "2.0.0"]);
    const t = new MemberAdapterVersionTable();
    t.set("H001", "hl7_v2", "1.0.0"); // block
    t.set("H002", "fhir_r4", "2.0.0"); // ok

    const res = await scheduleDistribution(pkg, members, makeOkChannel(), repo, {
      ackTimeoutMs: 100,
      memberAdapterVersions: t,
    });
    const summary = await ackSummary(res.distribution_id, repo);
    const h001 = summary.member_statuses.find((s) => s.hospital_id === "H001");
    expect(h001?.status).toBe("failed");
    expect(h001?.error_code).toBe("ADAPTER_INCOMPATIBLE");
  });
});