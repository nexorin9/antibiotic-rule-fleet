/**
 * antibiotic-rule-fleet · 执行链单测（M5 · Task #29）
 *
 * 覆盖：
 *  - happy path: 多 hospital_id / 多 agent_id 并行写，SM3 链式追加正确
 *  - flush 乱序归并：events 按 decision_ts 升序追加；乱序输入与同 seq 输出一致
 *  - flush 去重：与已有事件 + 同批次内去重；dedup_key = (order_pseudo_id, agent_id, decision_ts)
 *  - 完整性校验：默认 ok；篡改 prev_hash / curr_hash 检测到 brokenAt + reason
 *  - since 时间过滤：仅校验 decision_ts >= since 的范围；since 之前无事件时 checked=0
 *  - 字段校验：缺字段 / 非法 decision / 非法 atc5 → InvalidExecutionEventError
 *  - chainRoot：空链 = GENESIS_HASH；非空 = 最后 curr_hash
 *  - getExecutionChain 返回副本（外部修改不影响 store）
 *  - ExecutionChain(store) 跨实例隔离
 *  - canonical 序列化对 undefined 字段剔除
 *  - flush 跨 hospital 拒绝：event.hospital_id != flush target 抛错
 */

import { describe, it, expect, beforeEach } from "vitest";

import {
  appendExecutionEvent,
  flushExecutionEvents,
  getExecutionChain,
  verifyExecutionChain,
  getExecutionChainRoot,
  listExecutionChainHospitalIds,
  resetDefaultExecutionChainStore,
  ExecutionChain,
  ExecutionChainStore,
  ExecutionChainError,
  InvalidExecutionEventError,
  computeExecutionEventHash,
  canonicalizeExecutionPayload,
  validateExecutionEventPayload,
  GENESIS_HASH,
  DECISION_VALUES,
  SEVERITY_VALUES,
  type ExecutionEventPayload,
  type HashedExecutionEvent,
} from "../src/domain/execution-chain.js";

import { sm3Hex, Sm3Stream } from "../src/domain/merkle.js";

// ---------------------------------------------------------------------------
// 测试夹具：医院 / agent / 处方 ID 占位
// ---------------------------------------------------------------------------

const HOSP_A = "<EXAMPLE_HOSP_1>";
const HOSP_B = "<EXAMPLE_HOSP_2>";
const AGENT_A1 = "<AGENT_001>";
const AGENT_A2 = "<AGENT_002>";

const ORDER_1 = "<PSEUDO_ORDER_001>";
const ORDER_2 = "<PSEUDO_ORDER_002>";
const ORDER_3 = "<PSEUDO_ORDER_003>";
const ORDER_4 = "<PSEUDO_ORDER_004>";

beforeEach(() => {
  resetDefaultExecutionChainStore();
});

// ---------------------------------------------------------------------------
// 工厂：构造测试 payload
// ---------------------------------------------------------------------------

function mkPayload(
  order_pseudo_id: string,
  decision: "pass" | "block" | "escalate",
  severity: "low" | "med" | "high",
  decision_ts: string,
  opts: Partial<ExecutionEventPayload> = {},
): ExecutionEventPayload {
  return {
    order_pseudo_id,
    decision,
    severity,
    hospital_id: HOSP_A,
    agent_id: AGENT_A1,
    atc5: "J01AA",
    prescriber_qual: "attending_physician",
    decision_ts,
    ...opts,
  };
}

// ---------------------------------------------------------------------------
// 1. SM3 / canonical 工具
// ---------------------------------------------------------------------------

describe("sm3 / canonical utilities", () => {
  it("sm3Hex('abc') matches GB/T 32905-2016 known vector", () => {
    expect(sm3Hex("abc")).toBe(
      "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0",
    );
  });

  it("Sm3Stream(prev + payload) is deterministic", () => {
    const a = new Sm3Stream().update("prev-1").update("payload-1").digest();
    const b = new Sm3Stream().update("prev-1").update("payload-1").digest();
    expect(a).toBe(b);
  });

  it("canonicalizeExecutionPayload sorts keys & drops undefined", () => {
    const p: ExecutionEventPayload = {
      order_pseudo_id: "o1",
      decision: "block",
      severity: "high",
      hospital_id: HOSP_A,
      agent_id: AGENT_A1,
      atc5: "J01AA",
      prescriber_qual: "attending_physician",
      decision_ts: "2026-06-30T00:00:00Z",
      // rule_id / reason / metadata omitted
    };
    const c = canonicalizeExecutionPayload(p);
    expect(c).toBe(
      '{"agent_id":"<AGENT_001>","atc5":"J01AA","decision":"block","decision_ts":"2026-06-30T00:00:00Z","hospital_id":"<EXAMPLE_HOSP_1>","order_pseudo_id":"o1","prescriber_qual":"attending_physician","severity":"high"}',
    );
  });

  it("computeExecutionEventHash is order-sensitive to prev_hash", () => {
    const p: ExecutionEventPayload = mkPayload(
      ORDER_1,
      "pass",
      "low",
      "2026-06-30T00:00:00Z",
    );
    const h1 = computeExecutionEventHash(GENESIS_HASH, p);
    const h2 = computeExecutionEventHash("f".repeat(64), p);
    expect(h1).not.toBe(h2);
  });

  it("computeExecutionEventHash rejects non-hex prevHash", () => {
    const p: ExecutionEventPayload = mkPayload(
      ORDER_1,
      "pass",
      "low",
      "2026-06-30T00:00:00Z",
    );
    expect(() => computeExecutionEventHash("not-hex", p)).toThrow(ExecutionChainError);
    expect(() => computeExecutionEventHash("abc", p)).toThrow(ExecutionChainError);
  });
});

// ---------------------------------------------------------------------------
// 2. 字段校验
// ---------------------------------------------------------------------------

describe("validateExecutionEventPayload", () => {
  it("happy: valid payload passes", () => {
    const p = mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z");
    expect(() => validateExecutionEventPayload(p)).not.toThrow();
  });

  it("rejects missing required field: order_pseudo_id", () => {
    const p: any = mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z");
    p.order_pseudo_id = "";
    expect(() => validateExecutionEventPayload(p)).toThrow(InvalidExecutionEventError);
  });

  it("rejects invalid decision value", () => {
    const p: any = mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z");
    p.decision = "approve";
    expect(() => validateExecutionEventPayload(p)).toThrow(InvalidExecutionEventError);
  });

  it("rejects invalid severity value", () => {
    const p: any = mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z");
    p.severity = "critical";
    expect(() => validateExecutionEventPayload(p)).toThrow(InvalidExecutionEventError);
  });

  it("rejects invalid atc5 format", () => {
    const p = mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z");
    const bad = { ...p, atc5: "antibiotic" };
    expect(() => validateExecutionEventPayload(bad)).toThrow(InvalidExecutionEventError);
  });

  it("rejects invalid decision_ts (not ISO8601)", () => {
    const p = mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z");
    const bad = { ...p, decision_ts: "2026/06/30 00:00:00" };
    expect(() => validateExecutionEventPayload(bad)).toThrow(InvalidExecutionEventError);
  });

  it("exposes decision / severity enums", () => {
    expect(DECISION_VALUES).toEqual(["pass", "block", "escalate"]);
    expect(SEVERITY_VALUES).toEqual(["low", "med", "high"]);
  });
});

// ---------------------------------------------------------------------------
// 3. appendExecutionEvent · 链式追加
// ---------------------------------------------------------------------------

describe("appendExecutionEvent: chained hash", () => {
  it("happy: 3 events append, prev_hash chain links correctly", () => {
    const e0 = appendExecutionEvent(
      mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z", {
        reason: "missing senior signature",
      }),
    );
    expect(e0.seq).toBe(0);
    expect(e0.prev_hash).toBe(GENESIS_HASH);
    expect(e0.curr_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(e0.payload.decision).toBe("block");

    const e1 = appendExecutionEvent(
      mkPayload(ORDER_2, "escalate", "med", "2026-06-30T00:00:01Z", {
        agent_id: AGENT_A2,
        reason: "special-class without MDT consult",
      }),
    );
    expect(e1.seq).toBe(1);
    expect(e1.prev_hash).toBe(e0.curr_hash);
    expect(e1.curr_hash).not.toBe(e0.curr_hash);

    const e2 = appendExecutionEvent(
      mkPayload(ORDER_3, "pass", "low", "2026-06-30T00:00:02Z", {
        reason: "qualification matches tier",
      }),
    );
    expect(e2.prev_hash).toBe(e1.curr_hash);

    expect(getExecutionChainRoot(HOSP_A)).toBe(e2.curr_hash);
    expect(getExecutionChain(HOSP_A)).toHaveLength(3);
  });

  it("multi-hospital chains are isolated", () => {
    appendExecutionEvent(mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"));
    const eB = appendExecutionEvent({
      ...mkPayload(ORDER_1, "pass", "low", "2026-06-30T00:00:00Z"),
      hospital_id: HOSP_B,
    });
    // 独立链：HOSP_B 首条 prev_hash 也应是 GENESIS
    expect(eB.prev_hash).toBe(GENESIS_HASH);
    expect(listExecutionChainHospitalIds()).toEqual([HOSP_A, HOSP_B]);
    expect(getExecutionChain(HOSP_A)).toHaveLength(1);
    expect(getExecutionChain(HOSP_B)).toHaveLength(1);
    expect(getExecutionChainRoot(HOSP_A)).not.toBe(getExecutionChainRoot(HOSP_B));
  });

  it("multi-agent within same hospital: chain continues across agent_id", () => {
    // 与多 hospital 隔离不同，多 agent 共用同一条 hospital 链（链不分 agent）
    const e0 = appendExecutionEvent(
      mkPayload(ORDER_1, "pass", "low", "2026-06-30T00:00:00Z", { agent_id: AGENT_A1 }),
    );
    const e1 = appendExecutionEvent(
      mkPayload(ORDER_2, "block", "high", "2026-06-30T00:00:01Z", { agent_id: AGENT_A2 }),
    );
    expect(e1.prev_hash).toBe(e0.curr_hash);
    expect(e1.payload.agent_id).toBe(AGENT_A2);
  });

  it("getExecutionChain returns deep copies (external mutation safe)", () => {
    appendExecutionEvent(mkPayload(ORDER_1, "pass", "low", "2026-06-30T00:00:00Z"));
    const snapshot = getExecutionChain(HOSP_A);
    snapshot[0].payload.decision = "block";
    snapshot[0].curr_hash = "f".repeat(64);
    const again = getExecutionChain(HOSP_A);
    expect(again[0].payload.decision).toBe("pass");
    expect(again[0].curr_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(again[0].curr_hash).not.toBe("f".repeat(64));
  });

  it("chainRoot: empty chain returns GENESIS_HASH", () => {
    expect(getExecutionChainRoot(HOSP_A)).toBe(GENESIS_HASH);
    expect(getExecutionChainRoot("<UNUSED_HOSPITAL>")).toBe(GENESIS_HASH);
  });
});

// ---------------------------------------------------------------------------
// 4. flushExecutionEvents · 乱序归并
// ---------------------------------------------------------------------------

describe("flushExecutionEvents: out-of-order merge", () => {
  it("sorts events by decision_ts before append", () => {
    // 故意乱序：ts02 → ts04 → ts01 → ts03
    const r = flushExecutionEvents(HOSP_A, [
      mkPayload(ORDER_2, "block", "high", "2026-06-30T00:00:02Z"),
      mkPayload(ORDER_4, "pass", "low", "2026-06-30T00:00:04Z"),
      mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:01Z"),
      mkPayload(ORDER_3, "escalate", "med", "2026-06-30T00:00:03Z"),
    ]);
    expect(r.appended).toBe(4);
    expect(r.skipped_duplicates).toBe(0);
    expect(r.total).toBe(4);

    const chain = getExecutionChain(HOSP_A);
    expect(chain.map((e) => e.payload.decision_ts)).toEqual([
      "2026-06-30T00:00:01Z",
      "2026-06-30T00:00:02Z",
      "2026-06-30T00:00:03Z",
      "2026-06-30T00:00:04Z",
    ]);
    // 链式 hash 仍连贯
    for (let i = 1; i < chain.length; i++) {
      expect(chain[i].prev_hash).toBe(chain[i - 1].curr_hash);
    }
  });

  it("deterministic: same input set → same audit root regardless of order", () => {
    const set = [
      mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:01Z"),
      mkPayload(ORDER_2, "pass", "low", "2026-06-30T00:00:02Z"),
      mkPayload(ORDER_3, "escalate", "med", "2026-06-30T00:00:03Z"),
    ];

    resetDefaultExecutionChainStore();
    const r1 = flushExecutionEvents(HOSP_A, set);
    const root1 = getExecutionChainRoot(HOSP_A);

    resetDefaultExecutionChainStore();
    // 同一集合，shuffle 顺序
    const r2 = flushExecutionEvents(HOSP_A, [set[2], set[0], set[1]]);
    const root2 = getExecutionChainRoot(HOSP_A);

    expect(r1.appended).toBe(3);
    expect(r2.appended).toBe(3);
    expect(root1).toBe(root2);
  });

  it("deduplicates within batch (same order_pseudo_id+agent_id+decision_ts)", () => {
    const r = flushExecutionEvents(HOSP_A, [
      mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"),
      mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"), // 重复
      mkPayload(ORDER_2, "pass", "low", "2026-06-30T00:00:01Z"),
    ]);
    expect(r.appended).toBe(2);
    expect(r.skipped_duplicates).toBe(1);
  });

  it("deduplicates against already-flushed events", () => {
    appendExecutionEvent(mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"));
    const r = flushExecutionEvents(HOSP_A, [
      mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"), // 已存在
      mkPayload(ORDER_2, "pass", "low", "2026-06-30T00:00:01Z"),
    ]);
    expect(r.appended).toBe(1);
    expect(r.skipped_duplicates).toBe(1);
    expect(r.total).toBe(2); // 原 1 + 新 1
  });

  it("rejects event with mismatched hospital_id", () => {
    expect(() =>
      flushExecutionEvents(HOSP_A, [
        mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z", {
          hospital_id: HOSP_B, // 跨院区
        }),
      ]),
    ).toThrow(InvalidExecutionEventError);
  });

  it("returns empty result for empty input", () => {
    const r = flushExecutionEvents(HOSP_A, []);
    expect(r.appended).toBe(0);
    expect(r.skipped_duplicates).toBe(0);
    expect(r.events).toEqual([]);
    expect(getExecutionChainRoot(HOSP_A)).toBe(GENESIS_HASH);
  });

  it("rejects non-array input", () => {
    // biome-ignore lint/suspicious/noExplicitAny: testing runtime guard
    expect(() => flushExecutionEvents(HOSP_A, null as any)).toThrow(ExecutionChainError);
    // biome-ignore lint/suspicious/noExplicitAny: testing runtime guard
    expect(() => flushExecutionEvents(HOSP_A, "not-array" as any)).toThrow(ExecutionChainError);
  });
});

// ---------------------------------------------------------------------------
// 5. verifyExecutionChain · 完整性
// ---------------------------------------------------------------------------

describe("verifyExecutionChain: integrity check", () => {
  it("ok: empty chain", () => {
    const r = verifyExecutionChain(HOSP_A);
    expect(r.ok).toBe(true);
    expect(r.checked).toBe(0);
    expect(r.total).toBe(0);
  });

  it("ok: full chain after happy path", () => {
    flushExecutionEvents(HOSP_A, [
      mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"),
      mkPayload(ORDER_2, "pass", "low", "2026-06-30T00:00:01Z"),
      mkPayload(ORDER_3, "escalate", "med", "2026-06-30T00:00:02Z"),
    ]);
    const r = verifyExecutionChain(HOSP_A);
    expect(r.ok).toBe(true);
    expect(r.checked).toBe(3);
    expect(r.total).toBe(3);
  });

  it("detects curr_hash tampering", () => {
    const chain = new ExecutionChain();
    chain.append(mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"));
    chain.append(mkPayload(ORDER_2, "pass", "low", "2026-06-30T00:00:01Z"));
    chain.append(mkPayload(ORDER_3, "escalate", "med", "2026-06-30T00:00:02Z"));
    // 篡改第 1 条的 curr_hash
    const store = chain.getStore();
    const arr = (store as any).chains.get(HOSP_A) as HashedExecutionEvent[];
    arr[1].curr_hash = "a".repeat(64);

    const r = chain.verify(HOSP_A);
    expect(r.ok).toBe(false);
    expect(r.brokenAt).toBe(1);
    expect(r.brokenReason).toBe("curr_hash_mismatch");
  });

  it("detects prev_hash tampering", () => {
    const chain = new ExecutionChain();
    chain.append(mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"));
    chain.append(mkPayload(ORDER_2, "pass", "low", "2026-06-30T00:00:01Z"));
    chain.append(mkPayload(ORDER_3, "escalate", "med", "2026-06-30T00:00:02Z"));
    // 篡改第 2 条的 prev_hash
    const store = chain.getStore();
    const arr = (store as any).chains.get(HOSP_A) as HashedExecutionEvent[];
    arr[2].prev_hash = "0".repeat(64);

    const r = chain.verify(HOSP_A);
    expect(r.ok).toBe(false);
    expect(r.brokenAt).toBe(2);
    expect(r.brokenReason).toBe("prev_hash_mismatch");
  });

  it("since filter: only checks events with decision_ts >= since", () => {
    flushExecutionEvents(HOSP_A, [
      mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"),
      mkPayload(ORDER_2, "pass", "low", "2026-06-30T00:00:01Z"),
      mkPayload(ORDER_3, "escalate", "med", "2026-06-30T00:00:02Z"),
      mkPayload(ORDER_4, "block", "med", "2026-06-30T00:00:03Z"),
    ]);
    const r = verifyExecutionChain(HOSP_A, "2026-06-30T00:00:02Z");
    expect(r.ok).toBe(true);
    expect(r.checked).toBe(2);
    expect(r.total).toBe(4);
    expect(r.since).toBe("2026-06-30T00:00:02Z");
  });

  it("since filter: returns ok=true / checked=0 when all events before since", () => {
    flushExecutionEvents(HOSP_A, [
      mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"),
    ]);
    const r = verifyExecutionChain(HOSP_A, "2026-06-30T01:00:00Z");
    expect(r.ok).toBe(true);
    expect(r.checked).toBe(0);
    expect(r.total).toBe(1);
  });

  it("rejects invalid since timestamp", () => {
    expect(() => verifyExecutionChain(HOSP_A, "not-a-date")).toThrow(ExecutionChainError);
  });
});

// ---------------------------------------------------------------------------
// 6. 跨实例隔离 / 默认 store
// ---------------------------------------------------------------------------

describe("ExecutionChain / ExecutionChainStore: cross-instance isolation", () => {
  it("two ExecutionChain instances with separate stores are independent", () => {
    const c1 = new ExecutionChain();
    const c2 = new ExecutionChain();
    c1.append(mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"));
    expect(c1.size(HOSP_A)).toBe(1);
    expect(c2.size(HOSP_A)).toBe(0);
    expect(c1.chainRoot(HOSP_A)).not.toBe(c2.chainRoot(HOSP_A));
  });

  it("ExecutionChainStore.clear() resets both chains and dedup", () => {
    const store = new ExecutionChainStore();
    store.append(mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"));
    store.flush(HOSP_A, [mkPayload(ORDER_2, "pass", "low", "2026-06-30T00:00:01Z")]);
    expect(store.size(HOSP_A)).toBe(2);
    store.clear();
    expect(store.size(HOSP_A)).toBe(0);
    // clear 后 dedup 也清空，允许再次 append
    const r = store.flush(HOSP_A, [
      mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"),
    ]);
    expect(r.appended).toBe(1);
  });

  it("default store facade matches class facade behavior", () => {
    appendExecutionEvent(mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"));
    const viaDefault = getExecutionChainRoot(HOSP_A);

    resetDefaultExecutionChainStore();
    const c = new ExecutionChain();
    c.append(mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"));
    const viaClass = c.chainRoot(HOSP_A);

    expect(viaDefault).toBe(viaClass);
  });
});

// ---------------------------------------------------------------------------
// 7. 端到端：append → flush → verify
// ---------------------------------------------------------------------------

describe("end-to-end: append (individual) + flush (batch) + verify", () => {
  it("mixes single appends and batch flushes; chain stays consistent", () => {
    appendExecutionEvent(mkPayload(ORDER_1, "block", "high", "2026-06-30T00:00:00Z"));
    appendExecutionEvent(mkPayload(ORDER_2, "pass", "low", "2026-06-30T00:00:01Z"));

    // 模拟 agent 断网后批量回传（乱序）
    flushExecutionEvents(HOSP_A, [
      mkPayload(ORDER_4, "escalate", "med", "2026-06-30T00:00:03Z", { agent_id: AGENT_A2 }),
      mkPayload(ORDER_3, "block", "high", "2026-06-30T00:00:02Z", { agent_id: AGENT_A1 }),
    ]);

    const r = verifyExecutionChain(HOSP_A);
    expect(r.ok).toBe(true);
    expect(r.total).toBe(4);

    const chain = getExecutionChain(HOSP_A);
    // 顺序应按 decision_ts
    expect(chain.map((e) => e.payload.decision_ts)).toEqual([
      "2026-06-30T00:00:00Z",
      "2026-06-30T00:00:01Z",
      "2026-06-30T00:00:02Z",
      "2026-06-30T00:00:03Z",
    ]);
    // 链根 = 最后 curr_hash
    expect(getExecutionChainRoot(HOSP_A)).toBe(chain[3].curr_hash);
  });
});
