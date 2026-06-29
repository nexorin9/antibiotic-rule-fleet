/**
 * antibiotic-rule-fleet · 三链合并 + 多锚定后端 测试（M5 · Task #31）
 *
 * 测试覆盖（≥5 条 + ≥5 子项）：
 *  1. computeAuditRoot 三链合并：固定输入 → 固定 audit_root
 *  2. WORM 后端：writeOnce 落盘 → readWormAnchor 读回 → verifyWormAnchor = true
 *  3. WORM 后端：篡改 payload 文件 → verify = false
 *  4. WORM 后端：AnchorExistsError（重复 anchor_id）
 *  5. mock TSA：generateMockTimestamp + verifyMockTimestamp roundtrip
 *  6. mock TSA：篡改 token audit_root → verify = false
 *  7. rfc3161-tsa：失败降级 → fallback=true
 *  8. AnchorRegistry：register 三后端 → listAnchors 返回 3 条
 *  9. AnchorRegistry：幂等（同 audit_root + backend 在窗口内 → 返回现有记录）
 * 10. AnchorScheduler：固定 provider + 默认 backend 列表 → runOnce 出 2 条 anchor
 * 11. AnchorScheduler：provider 抛错 → onAlert 收到 + 失败计数 +1（rate limit 内只告警一次）
 * 12. AnchorScheduler：rate limit（同 reason 5min 内只发一次）
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

import { computeAuditRoot, sm3Hex } from "../src/domain/merkle.js";
import {
  writeOnce,
  readWormAnchor,
  verifyWormAnchor,
  listWormAnchors,
  AnchorExistsError,
  ChecksumMismatchError,
} from "../src/infra/anchor-backends/worm.js";
import {
  generateMockTimestamp,
  verifyMockTimestamp,
  assertMockTimestampValid,
  SignatureMismatchError,
  MOCK_TSA_SIGNER_FINGERPRINT,
} from "../src/infra/anchor-backends/mock_tsa.js";
import { postTsaRequest, TsaResponseError } from "../src/infra/anchor-backends/rfc3161_tsa.js";
import {
  AnchorRegistry,
  InMemoryAnchorStore,
  type AnchorBackend,
} from "../src/infra/anchor-registry.js";
import {
  AnchorScheduler,
  FixedAuditRootProvider,
  type AnchorAlertEvent,
} from "../src/infra/anchor-scheduler.js";

// ---------------------------------------------------------------------------
// 工具：固定 audit_root
// ---------------------------------------------------------------------------

function fakeAuditRoot(seed: string): string {
  return sm3Hex(seed).toLowerCase();
}

// ===========================================================================
// 1. computeAuditRoot 三链合并
// ===========================================================================

describe("merkle anchor · computeAuditRoot", () => {
  it("合并三条子链根 → 固定 audit_root", () => {
    const r1 = fakeAuditRoot("rule-change-chain");
    const r2 = fakeAuditRoot("execution-chain");
    const r3 = fakeAuditRoot("rectification-chain");
    const out = computeAuditRoot({
      rule_change_root: r1,
      execution_root: r2,
      rectification_root: r3,
    });
    expect(out.audit_root).toMatch(/^[0-9a-f]{64}$/);
    // 3 个叶子节点 → 第一层 3 个节点 → 第二层 2 个节点 → 第三层 1 个根 → height = 3
    expect(out.three_chain_merkle_tree.height).toBe(3);
    expect(out.three_chain_merkle_tree.leaves).toEqual([r1, r2, r3]);

    // 同样输入 → 同样输出
    const out2 = computeAuditRoot({
      rule_change_root: r1,
      execution_root: r2,
      rectification_root: r3,
    });
    expect(out2.audit_root).toBe(out.audit_root);
  });
});

// ===========================================================================
// 2-4. WORM 后端
// ===========================================================================

describe("merkle anchor · WORM backend", () => {
  let wormDir: string;

  beforeEach(async () => {
    wormDir = await fs.mkdtemp(path.join(os.tmpdir(), "worm-test-"));
  });

  afterEach(async () => {
    try {
      await fs.rm(wormDir, { recursive: true, force: true });
    } catch {
      /* 忽略 */
    }
  });

  it("writeOnce 落盘 → readWormAnchor 读回 → verify = true", async () => {
    const root = fakeAuditRoot("worm-roundtrip");
    const payload = JSON.stringify({ audit_root: root, kind: "anchor-worm" });
    const receipt = await writeOnce(wormDir, { audit_root: root, payload, source: "test" });
    expect(receipt.audit_root).toBe(root);
    expect(receipt.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(receipt.seq).toBe(1);

    const rec = await readWormAnchor(wormDir, receipt.anchor_id);
    expect(rec.payload).toBe(payload);
    expect(rec.receipt.sha256).toBe(receipt.sha256);
    expect(await verifyWormAnchor(wormDir, receipt.anchor_id)).toBe(true);
  });

  it("篡改 payload 文件 → verify = false", async () => {
    const root = fakeAuditRoot("worm-tamper");
    const receipt = await writeOnce(wormDir, {
      audit_root: root,
      payload: JSON.stringify({ v: 1 }),
    });
    const payloadPath = path.join(wormDir, receipt.rel_path);
    await fs.writeFile(payloadPath, JSON.stringify({ v: 999 }), "utf-8");
    await expect(verifyWormAnchor(wormDir, receipt.anchor_id)).resolves.toBe(false);
    await expect(readWormAnchor(wormDir, receipt.anchor_id)).rejects.toBeInstanceOf(ChecksumMismatchError);
  });

  it("重复 anchor_id → AnchorExistsError + seq 自增", async () => {
    const root = fakeAuditRoot("worm-dup");
    const anchorId = "11111111-1111-4111-8111-111111111111";
    const r1 = await writeOnce(wormDir, { audit_root: root, payload: "{}", anchor_id: anchorId });
    expect(r1.seq).toBe(1);
    await expect(
      writeOnce(wormDir, { audit_root: root, payload: "{}", anchor_id: anchorId }),
    ).rejects.toBeInstanceOf(AnchorExistsError);

    // 第二次不同 anchor_id → seq 应自增到 2
    const r2 = await writeOnce(wormDir, { audit_root: root, payload: "{}" });
    expect(r2.seq).toBe(2);
  });

  it("listWormAnchors 返回按 seq 升序", async () => {
    const a = fakeAuditRoot("a");
    const b = fakeAuditRoot("b");
    const c = fakeAuditRoot("c");
    await writeOnce(wormDir, { audit_root: a, payload: "{}" });
    await writeOnce(wormDir, { audit_root: b, payload: "{}" });
    await writeOnce(wormDir, { audit_root: c, payload: "{}" });
    const list = await listWormAnchors(wormDir);
    expect(list.map((r) => r.seq)).toEqual([1, 2, 3]);
  });
});

// ===========================================================================
// 5-6. mock TSA
// ===========================================================================

describe("merkle anchor · mock TSA backend", () => {
  it("generate + verify roundtrip（合法 token 通过）", () => {
    const root = fakeAuditRoot("tsa-roundtrip");
    const tok = generateMockTimestamp({ audit_root: root, source: "test" });
    expect(tok.decoded.tsa_backend).toBe("mock-tsa");
    expect(tok.decoded.audit_root).toBe(root);
    expect(tok.decoded.message_imprint).toBe(sm3Hex(root));
    expect(verifyMockTimestamp(tok, root)).toBe(true);
    expect(() => assertMockTimestampValid(tok, root)).not.toThrow();
  });

  it("篡改 audit_root → verify = false", () => {
    const root = fakeAuditRoot("tsa-tamper");
    const tok = generateMockTimestamp({ audit_root: root });
    // 直接改 encoded JSON
    const hacked = JSON.parse(tok.encoded);
    hacked.audit_root = fakeAuditRoot("different");
    const tampered = { encoded: JSON.stringify(hacked), decoded: hacked };
    expect(verifyMockTimestamp(tampered, root)).toBe(false);
    expect(() => assertMockTimestampValid(tampered, root)).toThrow(SignatureMismatchError);
  });

  it("篡改 message_imprint → verify = false", () => {
    const root = fakeAuditRoot("tsa-imprint-tamper");
    const tok = generateMockTimestamp({ audit_root: root });
    const hacked = JSON.parse(tok.encoded);
    hacked.message_imprint = "00".repeat(32);
    const tampered = { encoded: JSON.stringify(hacked), decoded: hacked };
    expect(verifyMockTimestamp(tampered, root)).toBe(false);
  });

  it("缺 audit_root → InvalidTimestampRequestError", () => {
    expect(() => generateMockTimestamp({ audit_root: "not-hex" })).toThrow(/invalid mock-tsa request/);
  });

  it("内置 signer fingerprint 稳定", () => {
    expect(MOCK_TSA_SIGNER_FINGERPRINT).toMatch(/^[0-9a-f]{64}$/);
    expect(MOCK_TSA_SIGNER_FINGERPRINT).toBe(sm3Hex("antibiotic-rule-fleet/mock-tsa/v1"));
  });
});

// ===========================================================================
// 7. RFC 3161 TSA（失败降级）
// ===========================================================================

describe("merkle anchor · RFC 3161 TSA backend", () => {
  it("真实服务不可达 → fallback = true + 返回 mock 兼容 token", async () => {
    const root = fakeAuditRoot("rfc3161-fallback");
    const resp = await postTsaRequest({
      audit_root: root,
      tsa_url: "http://127.0.0.1:1/tsr", // 不可达端口
      fallback_to_mock: true,
      timeout_ms: 500,
      source: "test",
    });
    expect(resp.fallback).toBe(true);
    expect(resp.fallback_reason).toMatch(/http-|timeout|parse-failure|network-error/);
    expect(resp.token.decoded.audit_root).toBe(root);
    // 降级 token 仍然可被 verifyMockTimestamp 校验
    expect(verifyMockTimestamp(resp.token, root)).toBe(true);
  });

  it("fallback_to_mock=false 且不可达 → 抛 TsaResponseError", async () => {
    const root = fakeAuditRoot("rfc3161-no-fallback");
    await expect(
      postTsaRequest({
        audit_root: root,
        tsa_url: "http://127.0.0.1:1/tsr",
        fallback_to_mock: false,
        timeout_ms: 500,
      }),
    ).rejects.toBeInstanceOf(TsaResponseError);
  });

  it("非法 tsa_url → 抛错（不发起请求）", async () => {
    const root = fakeAuditRoot("rfc3161-bad-url");
    await expect(
      postTsaRequest({ audit_root: root, tsa_url: "not-a-url" }),
    ).rejects.toThrow(/invalid tsa_url/);
  });
});

// ===========================================================================
// 8-9. AnchorRegistry
// ===========================================================================

describe("merkle anchor · AnchorRegistry", () => {
  let store: InMemoryAnchorStore;
  let wormDir: string;
  let registry: AnchorRegistry;

  beforeEach(async () => {
    store = new InMemoryAnchorStore();
    wormDir = await fs.mkdtemp(path.join(os.tmpdir(), "reg-worm-"));
    registry = new AnchorRegistry({
      store,
      wormDir,
      tsaUrl: "http://127.0.0.1:1/tsr",
      fallbackToMock: true,
      dedupWindowMs: 60_000,
    });
  });

  afterEach(async () => {
    try {
      await fs.rm(wormDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it("三后端 register → listAnchors 返回 3 条", async () => {
    const root = fakeAuditRoot("registry-three");
    await registry.register(root, "worm", { source: "rule-pkg-x" });
    await registry.register(root, "mock-tsa", { source: "rule-pkg-x" });
    const rfcResp = await registry.register(root, "rfc3161-tsa", { source: "rule-pkg-x" });

    expect(await registry.count()).toBe(3);
    const list = await registry.listAnchors();
    expect(list.map((r) => r.backend).sort()).toEqual(["mock-tsa", "rfc3161-tsa", "worm"]);
    expect(list.every((r) => r.audit_root === root)).toBe(true);

    // rfc3161 在不可达 URL + fallback=true 时应标记 fallback
    expect(rfcResp.fallback).toBe(true);
  });

  it("同 audit_root + backend 在窗口内 → 幂等（返回现有记录）", async () => {
    const root = fakeAuditRoot("registry-idem");
    const a1 = await registry.register(root, "mock-tsa");
    const a2 = await registry.register(root, "mock-tsa");
    expect(a1.anchor_id).toBe(a2.anchor_id);
    expect(await registry.count()).toBe(1);
  });

  it("force=true → 重新 register（同 audit_root 也产生新 anchor_id）", async () => {
    const root = fakeAuditRoot("registry-force");
    const a1 = await registry.register(root, "mock-tsa");
    const a2 = await registry.register(root, "mock-tsa", { force: true });
    expect(a2.anchor_id).not.toBe(a1.anchor_id);
    expect(await registry.count()).toBe(2);
  });

  it("按 backend 过滤 listAnchors", async () => {
    const r1 = fakeAuditRoot("filter-1");
    const r2 = fakeAuditRoot("filter-2");
    await registry.register(r1, "worm");
    await registry.register(r2, "mock-tsa");
    const onlyWorm = await registry.listAnchors({ backend: "worm" });
    expect(onlyWorm).toHaveLength(1);
    expect(onlyWorm[0].audit_root).toBe(r1);
  });

  it("verifyAnchor：WORM 校验通过 / mock-tsa 校验通过", async () => {
    const root = fakeAuditRoot("registry-verify");
    const w = await registry.register(root, "worm");
    const m = await registry.register(root, "mock-tsa");
    expect(await registry.verifyAnchor(w.anchor_id)).toBe(true);
    expect(await registry.verifyAnchor(m.anchor_id)).toBe(true);
  });
});

// ===========================================================================
// 10-12. AnchorScheduler
// ===========================================================================

describe("merkle anchor · AnchorScheduler", () => {
  let store: InMemoryAnchorStore;
  let wormDir: string;
  let registry: AnchorRegistry;
  const alerts: AnchorAlertEvent[] = [];

  beforeEach(async () => {
    store = new InMemoryAnchorStore();
    wormDir = await fs.mkdtemp(path.join(os.tmpdir(), "sched-worm-"));
    registry = new AnchorRegistry({
      store,
      wormDir,
      tsaUrl: "http://127.0.0.1:1/tsr",
      fallbackToMock: true,
    });
    alerts.length = 0;
  });

  afterEach(async () => {
    try {
      await fs.rm(wormDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it("runOnce + 固定 provider + 多 backend → 出 ≥2 条 anchor", async () => {
    const root = fakeAuditRoot("sched-runonce");
    const provider = new FixedAuditRootProvider(root);
    const scheduler = new AnchorScheduler(registry, provider, {
      backends: ["worm", "mock-tsa"],
      onAlert: (e) => alerts.push(e),
    });

    const result = await scheduler.runOnce();
    expect(result.anchored.length).toBe(2);
    expect(await registry.count()).toBe(2);

    const status = scheduler.status();
    expect(status.tick_count).toBe(1);
    expect(status.anchored_count).toBe(2);
    expect(status.failed_count).toBe(0);
    expect(status.last_audit_root).toBe(root);
  });

  it("provider 返回 null → 跳过本次 tick（不发告警）", async () => {
    const provider = new FixedAuditRootProvider(null);
    const scheduler = new AnchorScheduler(registry, provider, {
      backends: ["worm", "mock-tsa"],
      onAlert: (e) => alerts.push(e),
    });
    await scheduler.runOnce();
    expect(alerts).toHaveLength(0);
    expect(await registry.count()).toBe(0);
    expect(scheduler.status().tick_count).toBe(1);
  });

  it("provider 抛错 → onAlert 收到 + 失败计数 +1", async () => {
    const provider: AuditRootProviderLike = {
      async getCurrentAuditRoot() {
        throw new Error("downstream DB timeout");
      },
    };
    const scheduler = new AnchorScheduler(registry, provider, {
      backends: ["worm"],
      onAlert: (e) => alerts.push(e),
    });
    await scheduler.runOnce();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].reason).toMatch(/provider-error/);
    expect(alerts[0].severity).toBe("error");
    expect(scheduler.status().failed_count).toBe(1);
  });

  it("同 reason 在 5min 内只发一次告警（rate limit）", async () => {
    const provider: AuditRootProviderLike = {
      async getCurrentAuditRoot() {
        throw new Error("downstream DB timeout");
      },
    };
    const fakeNow = { t: 1_000_000 };
    const scheduler = new AnchorScheduler(registry, provider, {
      backends: ["worm"],
      onAlert: (e) => alerts.push(e),
      now: () => fakeNow.t,
    });
    await scheduler.runOnce();
    await scheduler.runOnce(); // t 不变 → rate limit
    fakeNow.t += 60_000; // +1min → 仍 rate limit
    await scheduler.runOnce();
    expect(alerts).toHaveLength(1);

    fakeNow.t += 5 * 60_000 + 1; // +5min → 可再次告警
    await scheduler.runOnce();
    expect(alerts).toHaveLength(2);
  });

  it("status: start/stop 切换 running", async () => {
    const root = fakeAuditRoot("sched-start-stop");
    const provider = new FixedAuditRootProvider(root);
    const scheduler = new AnchorScheduler(registry, provider, {
      intervalMs: 1_000_000, // 大值避免自动 tick
    });
    expect(scheduler.status().running).toBe(false);
    scheduler.start();
    expect(scheduler.status().running).toBe(true);
    scheduler.stop();
    expect(scheduler.status().running).toBe(false);
  });
});

// 轻量类型，仅供 scheduler 测试使用
type AuditRootProviderLike = import("../src/infra/anchor-scheduler.js").AuditRootProvider;