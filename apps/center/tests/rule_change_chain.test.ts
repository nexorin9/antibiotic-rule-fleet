/**
 * antibiotic-rule-fleet · 规则变更链单测（M5 · Task #28）
 *
 * 覆盖：
 *  - happy path：null → draft → pharmacy_signed → medical_signed → sealed → distributing → retired
 *    全程 prev_hash / curr_hash 链式正确；canonical 序列化稳定
 *  - 链完整性：verify() 默认 ok
 *  - 篡改检测：篡改 curr_hash → brokenAt + curr_hash_mismatch
 *  - 篡改检测：篡改 prev_hash → brokenAt + prev_hash_mismatch
 *  - 状态机校验：非法转换抛 InvalidStateTransitionError
 *  - 状态机校验：null → 非 draft/sealed 抛错
 *  - skipStateMachineValidation 旁路
 *  - getRuleChangeChain 返回副本（外部修改不影响 store）
 *  - 链根：chainRoot 空链 = GENESIS_HASH；非空 = 最后 curr_hash
 *  - 跨实例隔离：RuleChangeChain(store) 自管 store
 *  - 顶层 facade 与类 façade 行为一致
 *  - canonical 序列化对 metadata undefined 字段剔除
 *  - 重放：从 hash 列表还原 payload 完整性（与 verification 一致）
 */

import { describe, it, expect, beforeEach } from "vitest";

import {
  appendChangeEvent,
  getRuleChangeChain,
  verifyRuleChangeChain,
  getRuleChangeChainRoot,
  listRuleChangeChainPkgIds,
  resetDefaultRuleChangeChainStore,
  RuleChangeChain,
  RuleChangeChainStore,
  RuleChangeChainError,
  InvalidStateTransitionError,
  computeChangeEventHash,
  canonicalizeChangePayload,
  GENESIS_HASH,
  type HashedChangeEvent,
  type ChangeEventPayload,
} from "../src/domain/rule-change-chain.js";

import { sm3Hex, Sm3Stream } from "../src/domain/merkle.js";

// 测试用 pkg_id / 指纹
const PKG_A = "11111111-1111-1111-1111-111111111111";
const PKG_B = "22222222-2222-2222-2222-222222222222";
const FP_PHARMACY = "sm3:aaaa1111bbbb2222cccc3333dddd4444";
const FP_MEDICAL = "sm3:eeee5555ffff6666aaaa7777bbbb8888";

// 已知 SM3("abc") 标准向量（GB/T 32905-2016）
const SM3_ABC = "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0";

beforeEach(() => {
  resetDefaultRuleChangeChainStore();
});

// ---------------------------------------------------------------------------
// 1. SM3 / canonical 工具
// ---------------------------------------------------------------------------

describe("sm3 / canonical utilities", () => {
  it("sm3Hex('abc') matches GB/T 32905-2016 known vector", () => {
    expect(sm3Hex("abc")).toBe(SM3_ABC);
  });

  it("Sm3Stream(prev + payload) is deterministic", () => {
    const a = new Sm3Stream().update("prev-1").update("payload-1").digest();
    const b = new Sm3Stream().update("prev-1").update("payload-1").digest();
    expect(a).toBe(b);
  });

  it("Sm3Stream is order-sensitive (swap chunks → different hash)", () => {
    const a = new Sm3Stream().update("aaa").update("bbb").digest();
    const b = new Sm3Stream().update("bbb").update("aaa").digest();
    expect(a).not.toBe(b);
  });

  it("canonicalizeChangePayload sorts keys & drops undefined", () => {
    const p: ChangeEventPayload = {
      pkg_id: "x",
      from_state: "draft",
      to_state: "pharmacy_signed",
      signer_fingerprint: "fp",
      actor: "alice",
      timestamp: "2026-06-30T00:00:00Z",
      // metadata omitted
    };
    const c = canonicalizeChangePayload(p);
    expect(c).toBe(
      '{"actor":"alice","from_state":"draft","pkg_id":"x","signer_fingerprint":"fp","timestamp":"2026-06-30T00:00:00Z","to_state":"pharmacy_signed"}',
    );
  });

  it("computeChangeEventHash is order-sensitive to prev_hash", () => {
    const p: ChangeEventPayload = {
      pkg_id: "x",
      from_state: null,
      to_state: "draft",
      signer_fingerprint: null,
      actor: "<SYSTEM>",
      timestamp: "2026-06-30T00:00:00Z",
    };
    const h1 = computeChangeEventHash(GENESIS_HASH, p);
    const h2 = computeChangeEventHash("f".repeat(64), p);
    expect(h1).not.toBe(h2);
  });

  it("computeChangeEventHash rejects non-hex prevHash", () => {
    const p: ChangeEventPayload = {
      pkg_id: "x",
      from_state: null,
      to_state: "draft",
      signer_fingerprint: null,
      actor: "<SYSTEM>",
      timestamp: "2026-06-30T00:00:00Z",
    };
    expect(() => computeChangeEventHash("not-hex", p)).toThrow(RuleChangeChainError);
    expect(() => computeChangeEventHash("abc", p)).toThrow(RuleChangeChainError);
  });
});

// ---------------------------------------------------------------------------
// 2. appendChangeEvent · 状态机集成 + 链式追加
// ---------------------------------------------------------------------------

describe("appendChangeEvent: state machine + chained hash", () => {
  it("happy: null → draft → pharmacy_signed → medical_signed → sealed → distributing → retired", () => {
    // genesis
    const e0 = appendChangeEvent(PKG_A, null, "draft", null, { actor: "pharmacy_lead" });
    expect(e0.seq).toBe(0);
    expect(e0.prev_hash).toBe(GENESIS_HASH);
    expect(e0.curr_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(e0.payload.from_state).toBeNull();
    expect(e0.payload.to_state).toBe("draft");

    const e1 = appendChangeEvent(PKG_A, "draft", "pharmacy_signed", FP_PHARMACY, {
      actor: "pharmacy_director",
    });
    expect(e1.seq).toBe(1);
    expect(e1.prev_hash).toBe(e0.curr_hash);

    const e2 = appendChangeEvent(PKG_A, "pharmacy_signed", "medical_signed", FP_MEDICAL, {
      actor: "medical_director",
    });
    expect(e2.prev_hash).toBe(e1.curr_hash);

    const e3 = appendChangeEvent(PKG_A, "medical_signed", "sealed", null, {
      actor: "system",
      metadata: { sealed_at: "2026-06-30T00:00:05Z" },
    });
    expect(e3.prev_hash).toBe(e2.curr_hash);

    const e4 = appendChangeEvent(PKG_A, "sealed", "distributing", null, {
      actor: "scheduler",
      metadata: { distribution_id: "dist-<EXAMPLE_DISTRIBUTION_1>" },
    });
    expect(e4.prev_hash).toBe(e3.curr_hash);

    const e5 = appendChangeEvent(PKG_A, "distributing", "retired", null, {
      actor: "ops",
      metadata: { reason: "superseded by v2026.28" },
    });
    expect(e5.prev_hash).toBe(e4.curr_hash);

    // 链根 = 最后一条 curr_hash
    expect(getRuleChangeChainRoot(PKG_A)).toBe(e5.curr_hash);
  });

  it("skips state machine validation when opt.skipStateMachineValidation = true", () => {
    // draft → sealed 跳级，本应被拒；显式旁路后允许
    const e = appendChangeEvent(PKG_A, "draft", "sealed", null, {
      skipStateMachineValidation: true,
      actor: "test",
    });
    expect(e.payload.from_state).toBe("draft");
    expect(e.payload.to_state).toBe("sealed");
    expect(e.seq).toBe(0);
  });

  it("rejects illegal state transition: draft → sealed (skip state machine off)", () => {
    appendChangeEvent(PKG_A, null, "draft", null);
    expect(() =>
      appendChangeEvent(PKG_A, "draft", "sealed", null, { skipStateMachineValidation: false }),
    ).toThrow(InvalidStateTransitionError);
  });

  it("rejects illegal state transition: retired → draft (terminal state)", () => {
    appendChangeEvent(PKG_A, null, "draft", null);
    appendChangeEvent(PKG_A, "draft", "pharmacy_signed", FP_PHARMACY);
    appendChangeEvent(PKG_A, "pharmacy_signed", "medical_signed", FP_MEDICAL);
    appendChangeEvent(PKG_A, "medical_signed", "sealed", null);
    appendChangeEvent(PKG_A, "sealed", "distributing", null);
    appendChangeEvent(PKG_A, "distributing", "retired", null);

    expect(() =>
      appendChangeEvent(PKG_A, "retired", "draft", null),
    ).toThrow(InvalidStateTransitionError);
  });

  it("rejects null → non-draft transition (only draft or sealed allowed)", () => {
    expect(() => appendChangeEvent(PKG_A, null, "pharmacy_signed", null)).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => appendChangeEvent(PKG_A, null, "retired", null)).toThrow(
      InvalidStateTransitionError,
    );
  });

  it("rejects unknown to_state", () => {
    // biome-ignore lint/suspicious/noExplicitAny: testing runtime guard
    expect(() => appendChangeEvent(PKG_A, null, "phantom_state" as any, null)).toThrow(
      InvalidStateTransitionError,
    );
  });
});

// ---------------------------------------------------------------------------
// 3. verifyRuleChangeChain · 完整性
// ---------------------------------------------------------------------------

describe("verifyRuleChangeChain: integrity", () => {
  it("returns ok=true for valid chain", () => {
    appendChangeEvent(PKG_A, null, "draft", null);
    appendChangeEvent(PKG_A, "draft", "pharmacy_signed", FP_PHARMACY);
    appendChangeEvent(PKG_A, "pharmacy_signed", "medical_signed", FP_MEDICAL);
    appendChangeEvent(PKG_A, "medical_signed", "sealed", null);

    const r = verifyRuleChangeChain(PKG_A);
    expect(r).toEqual({ ok: true, total: 4 });
  });

  it("returns ok=true with total=0 for empty chain", () => {
    const r = verifyRuleChangeChain(PKG_B);
    expect(r.ok).toBe(true);
    expect(r.total).toBe(0);
  });

  it("detects curr_hash tampering → brokenAt + curr_hash_mismatch", () => {
    const store = new RuleChangeChainStore();
    const chain = new RuleChangeChain(store);
    chain.append(PKG_A, null, "draft", null);
    chain.append(PKG_A, "draft", "pharmacy_signed", FP_PHARMACY);
    chain.append(PKG_A, "pharmacy_signed", "medical_signed", FP_MEDICAL);

    // 抓取 store 内部 array 直接篡改（get() 已返回深拷贝，绕过只读防御）
    const internal = (store as unknown as { chains: Map<string, HashedChangeEvent[]> }).chains.get(PKG_A)!;
    const originalHash = internal[1].curr_hash;
    const tampered = "f".repeat(64);
    internal[1].curr_hash = tampered;

    const r = store.verify(PKG_A);
    expect(r.ok).toBe(false);
    expect(r.brokenAt).toBe(1);
    expect(r.brokenReason).toBe("curr_hash_mismatch");
    // 篡改后 hash 必然不等于原值
    expect(internal[1].curr_hash).toBe(tampered);
    expect(originalHash).not.toBe(tampered);
  });

  it("detects prev_hash tampering → brokenAt + prev_hash_mismatch", () => {
    const store = new RuleChangeChainStore();
    const chain = new RuleChangeChain(store);
    chain.append(PKG_A, null, "draft", null);
    chain.append(PKG_A, "draft", "pharmacy_signed", FP_PHARMACY);
    chain.append(PKG_A, "pharmacy_signed", "medical_signed", FP_MEDICAL);

    // 绕过 get() 的深拷贝防御，直接篡改内部 array
    const internal = (store as unknown as { chains: Map<string, HashedChangeEvent[]> }).chains.get(PKG_A)!;
    const tamperedPrev = "1".repeat(64);
    internal[2].prev_hash = tamperedPrev;

    const r = store.verify(PKG_A);
    expect(r.ok).toBe(false);
    expect(r.brokenAt).toBe(2);
    expect(r.brokenReason).toBe("prev_hash_mismatch");
  });

  it("detects payload tampering (curr_hash no longer matches recompute)", () => {
    const store = new RuleChangeChainStore();
    const chain = new RuleChangeChain(store);
    chain.append(PKG_A, null, "draft", null);
    chain.append(PKG_A, "draft", "pharmacy_signed", FP_PHARMACY);

    // 绕过 get() 的深拷贝防御，直接篡改内部 payload
    const internal = (store as unknown as { chains: Map<string, HashedChangeEvent[]> }).chains.get(PKG_A)!;
    internal[1].payload.actor = "<EVIL>";

    const r = store.verify(PKG_A);
    expect(r.ok).toBe(false);
    expect(r.brokenAt).toBe(1);
    expect(r.brokenReason).toBe("curr_hash_mismatch");
  });

  it("two pkg chains are independent", () => {
    const store = new RuleChangeChainStore();
    const chain = new RuleChangeChain(store);
    chain.append(PKG_A, null, "draft", null);
    chain.append(PKG_B, null, "draft", null);

    // 篡改 PKG_A 不影响 PKG_B（绕过 get() 的深拷贝）
    const internalA = (store as unknown as { chains: Map<string, HashedChangeEvent[]> }).chains.get(PKG_A)!;
    internalA[0].curr_hash = "9".repeat(64);

    expect(store.verify(PKG_A).ok).toBe(false);
    expect(store.verify(PKG_B).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. 顶层查询与 root
// ---------------------------------------------------------------------------

describe("top-level queries", () => {
  it("getRuleChangeChain returns a defensive copy (mutating result does not affect store)", () => {
    appendChangeEvent(PKG_A, null, "draft", null);
    const arr = getRuleChangeChain(PKG_A);
    expect(arr.length).toBe(1);
    const originalHash = arr[0].curr_hash;

    // 外部变更返回数组
    arr[0].curr_hash = "0".repeat(64);
    arr.pop();

    // store 内部不变
    const arr2 = getRuleChangeChain(PKG_A);
    expect(arr2.length).toBe(1);
    expect(arr2[0].curr_hash).toBe(originalHash);
  });

  it("chainRoot for empty pkg = GENESIS_HASH", () => {
    expect(getRuleChangeChainRoot("non-existent-pkg")).toBe(GENESIS_HASH);
  });

  it("listRuleChangeChainPkgIds returns sorted pkgIds", () => {
    appendChangeEvent(PKG_A, null, "draft", null);
    appendChangeEvent(PKG_B, null, "draft", null);
    const ids = listRuleChangeChainPkgIds();
    expect(ids).toEqual([PKG_A, PKG_B].sort());
  });

  it("size() returns event count for a pkg", () => {
    const store = new RuleChangeChainStore();
    const chain = new RuleChangeChain(store);
    expect(chain.size(PKG_A)).toBe(0);
    chain.append(PKG_A, null, "draft", null);
    chain.append(PKG_A, "draft", "pharmacy_signed", FP_PHARMACY);
    expect(chain.size(PKG_A)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 5. 链式 SM3 重放：从 events 还原并独立校验
// ---------------------------------------------------------------------------

describe("chain replay: independent re-computation matches stored hash", () => {
  it("replay: recompute every curr_hash from scratch yields same chain", () => {
    appendChangeEvent(PKG_A, null, "draft", null, { actor: "pharmacy_lead" });
    appendChangeEvent(PKG_A, "draft", "pharmacy_signed", FP_PHARMACY, {
      actor: "pharmacy_director",
    });
    appendChangeEvent(PKG_A, "pharmacy_signed", "medical_signed", FP_MEDICAL, {
      actor: "medical_director",
    });
    appendChangeEvent(PKG_A, "medical_signed", "sealed", null, {
      actor: "system",
      metadata: { sealed_at: "2026-06-30T00:00:05Z" },
    });

    const stored = getRuleChangeChain(PKG_A);

    // 独立重新计算
    let prev = GENESIS_HASH;
    for (let i = 0; i < stored.length; i++) {
      const ev = stored[i];
      const recomputed = computeChangeEventHash(prev, ev.payload);
      expect(recomputed).toBe(ev.curr_hash);
      expect(ev.prev_hash).toBe(prev);
      prev = ev.curr_hash;
    }
  });

  it("replay: chain root survives serialization roundtrip (copy payload)", () => {
    appendChangeEvent(PKG_A, null, "draft", null);
    appendChangeEvent(PKG_A, "draft", "pharmacy_signed", FP_PHARMACY);
    const events = getRuleChangeChain(PKG_A);

    // 拷贝 payload 重新计算
    const recomputed: HashedChangeEvent[] = [];
    let prev = GENESIS_HASH;
    for (const ev of events) {
      const cloned: ChangeEventPayload = { ...ev.payload };
      const curr = computeChangeEventHash(prev, cloned);
      recomputed.push({ seq: ev.seq, prev_hash: prev, curr_hash: curr, payload: cloned });
      prev = curr;
    }
    expect(recomputed[recomputed.length - 1].curr_hash).toBe(getRuleChangeChainRoot(PKG_A));
  });
});

// ---------------------------------------------------------------------------
// 6. 反拟真：actor / pkg_id / signer_fingerprint 占位纪律
// ---------------------------------------------------------------------------

describe("anti-realism: default identifiers use placeholder markers", () => {
  it("default actor is <SYSTEM> when not specified", () => {
    const e = appendChangeEvent(PKG_A, null, "draft", null);
    expect(e.payload.actor).toBe("<SYSTEM>");
  });

  it("store accepts <EXAMPLE_HOSPITAL_ID> style placeholders without modification", () => {
    const e = appendChangeEvent(
      "<EXAMPLE_HOSPITAL_ID>",
      null,
      "draft",
      "sm3:<EXAMPLE_FINGERPRINT>",
      { actor: "<EXAMPLE_ACTOR>" },
    );
    expect(e.payload.pkg_id).toBe("<EXAMPLE_HOSPITAL_ID>");
    expect(e.payload.signer_fingerprint).toBe("sm3:<EXAMPLE_FINGERPRINT>");
    expect(e.payload.actor).toBe("<EXAMPLE_ACTOR>");
  });
});
