/**
 * antibiotic-rule-fleet · 整改链 + 申诉链单测（M5 · Task #30）
 *
 * 覆盖：
 *  - happy path：created → assigned → resolved → closed 全程链式哈希正确
 *  - 申诉留痕：appeal_submitted + appeal_reviewed 独立子链
 *  - 工单整合 hash：computeTicketHash(ticketId) = SM3(rect_root + appeal_root)
 *  - 整合 hash 区分度：仅整改 vs 整改+申诉 → 不同 hash
 *  - 完整性校验：verifyRectificationChain / verifyAppealChain 默认 ok
 *  - 篡改检测：篡改 curr_hash → ok=false + curr_hash_mismatch
 *  - 申诉链独立：仅申诉存在 → rectification_root=GENESIS
 *  - 字段校验：缺 ticket_id / event_type 非法 / 非 ISO8601 ts 抛错
 *  - 默认 store 与 RectificationChain 实例隔离
 *  - canonical 序列化：metadata undefined 字段剔除
 */

import { describe, it, expect, beforeEach } from "vitest";

import {
  appendRectificationEvent,
  appendAppealEvent,
  getRectificationChain,
  getAppealChain,
  verifyRectificationChain,
  verifyAppealChain,
  getRectificationChainRoot,
  getAppealChainRoot,
  getTicketHash,
  listRectificationTicketIds,
  listAppealTicketIds,
  resetDefaultRectificationChainStore,
  resetDefaultAppealChainStore,
  RectificationChain,
  RectificationChainStore,
  AppealChainStore,
  RectificationChainError,
  InvalidRectificationEventError,
  InvalidAppealEventError,
  computeRectificationEventHash,
  computeAppealEventHash,
  computeTicketHash,
  canonicalizeRectificationPayload,
  canonicalizeAppealPayload,
  GENESIS_HASH,
  type HashedRectificationEvent,
  type HashedAppealEvent,
  type RectificationChainPayload,
  type AppealChainPayload,
} from "../src/domain/rectification-chain.js";

import { sm3Hex, Sm3Stream } from "../src/domain/merkle.js";

/**
 * 计算与 Sm3Stream.update(a).update(b).digest() 等价的一次性 hex digest。
 * Sm3Stream 内部将每个 chunk 转 UTF-8 → hex 后再拼接，因此不能直接用
 * sm3Hex(a + b)（后者不经过 hex 步骤）。
 */
function sm3HexStream2(a: string, b: string): string {
  return sm3Hex(
    Buffer.from(a, "utf-8").toString("hex") +
      Buffer.from(b, "utf-8").toString("hex"),
  );
}

// ---------------------------------------------------------------------------
// 测试 fixture
// ---------------------------------------------------------------------------

const TICKET_A = "tkt-11111111-aaaa-bbbb-cccc-111111111111";
const TICKET_B = "tkt-22222222-aaaa-bbbb-cccc-222222222222";
const TICKET_NO_APPEAL = "tkt-33333333-aaaa-bbbb-cccc-333333333333";
const PKG_A = "11111111-1111-1111-1111-111111111111";
const PKG_B = "22222222-2222-2222-2222-222222222222";
const HOSP_A = "<EXAMPLE_HOSPITAL_A>";
const HOSP_B = "<EXAMPLE_HOSPITAL_B>";
const APPELLANT_A = "<EXAMPLE_PHARMACIST_001>";
const APPELLANT_B = "<EXAMPLE_DIRECTOR_002>";

// 已知 SM3("abc") 标准向量（GB/T 32905-2016）
const SM3_ABC = "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0";

/** 构造一份整改事件 payload */
function mkRectEv(
  ticket_id: string,
  pkg_id: string,
  hospital_id: string,
  event_type:
    | "created"
    | "assigned"
    | "resolved"
    | "closed"
    | "reopened",
  actor: string,
  ts: string,
  metadata?: Record<string, unknown>,
): RectificationChainPayload {
  return { ticket_id, pkg_id, hospital_id, event_type, actor, ts, metadata };
}

/** 构造一份申诉事件 payload */
function mkAppealEv(
  ticket_id: string,
  pkg_id: string,
  hospital_id: string,
  event_type: "appeal_submitted" | "appeal_reviewed",
  appellant: string,
  actor: string,
  ts: string,
  metadata?: Record<string, unknown>,
): AppealChainPayload {
  return {
    ticket_id,
    pkg_id,
    hospital_id,
    event_type,
    appellant,
    actor,
    ts,
    metadata,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SM3 utilities (sanity)", () => {
  it("sm3Hex('abc') 命中 GB/T 32905-2016 标准向量", () => {
    expect(sm3Hex("abc")).toBe(SM3_ABC);
  });

  it("Sm3Stream 流式拼接与一次性等价（hex 编码后拼接）", () => {
    const stream = new Sm3Stream().update("hel").update("lo");
    expect(stream.digest()).toBe(sm3HexStream2("hel", "lo"));
  });

  it("Sm3Stream 顺序敏感", () => {
    const a = new Sm3Stream().update("foo").update("bar").digest();
    const b = new Sm3Stream().update("bar").update("foo").digest();
    expect(a).not.toBe(b);
  });
});

describe("canonicalize (kebab & metadata undefined)", () => {
  it("canonicalizeRectificationPayload 按 key 升序排序并剔除 undefined", () => {
    const p: RectificationChainPayload = {
      ticket_id: TICKET_A,
      pkg_id: PKG_A,
      hospital_id: HOSP_A,
      event_type: "created",
      actor: "system",
      ts: "2026-06-30T00:00:00Z",
      metadata: { note: "ok" },
    };
    const s1 = canonicalizeRectificationPayload(p);
    // 验证字段按字典序出现
    const idxActor = s1.indexOf('"actor"');
    const idxEvent = s1.indexOf('"event_type"');
    const idxHosp = s1.indexOf('"hospital_id"');
    const idxPkg = s1.indexOf('"pkg_id"');
    const idxTicket = s1.indexOf('"ticket_id"');
    const idxTs = s1.indexOf('"ts"');
    expect(idxActor).toBeLessThan(idxEvent);
    expect(idxEvent).toBeLessThan(idxHosp);
    expect(idxHosp).toBeLessThan(idxPkg);
    expect(idxPkg).toBeLessThan(idxTicket);
    expect(idxTicket).toBeLessThan(idxTs);
  });

  it("canonicalizeRectificationPayload 剔除 undefined metadata", () => {
    const p: RectificationChainPayload = {
      ticket_id: TICKET_A,
      pkg_id: PKG_A,
      hospital_id: HOSP_A,
      event_type: "created",
      actor: "system",
      ts: "2026-06-30T00:00:00Z",
      // metadata 缺省（undefined）
    };
    const s = canonicalizeRectificationPayload(p);
    expect(s).not.toContain("metadata");
  });

  it("canonicalizeAppealPayload 字段排序正确", () => {
    const p: AppealChainPayload = mkAppealEv(
      TICKET_A,
      PKG_A,
      HOSP_A,
      "appeal_submitted",
      APPELLANT_A,
      APPELLANT_A,
      "2026-06-30T01:00:00Z",
    );
    const s = canonicalizeAppealPayload(p);
    const idxActor = s.indexOf('"actor"');
    const idxAppellant = s.indexOf('"appellant"');
    expect(idxActor).toBeLessThan(idxAppellant);
  });
});

describe("computeRectificationEventHash / computeAppealEventHash", () => {
  it("computeRectificationEventHash prev_hash 非法格式抛 RectificationChainError(INVALID_PREV_HASH)", () => {
    const p: RectificationChainPayload = mkRectEv(
      TICKET_A,
      PKG_A,
      HOSP_A,
      "created",
      "system",
      "2026-06-30T00:00:00Z",
    );
    expect(() => computeRectificationEventHash("not-hex", p)).toThrow(
      RectificationChainError,
    );
    expect(() => computeRectificationEventHash("z".repeat(64), p)).toThrow(
      RectificationChainError,
    );
  });

  it("computeRectificationEventHash 已知稳定值（payload 不变则 hash 不变）", () => {
    const p: RectificationChainPayload = mkRectEv(
      TICKET_A,
      PKG_A,
      HOSP_A,
      "created",
      "system",
      "2026-06-30T00:00:00Z",
    );
    const h1 = computeRectificationEventHash(GENESIS_HASH, p);
    const h2 = computeRectificationEventHash(GENESIS_HASH, { ...p });
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
  });

  it("computeAppealEventHash 稳定值 + 非法 prev_hash 抛错", () => {
    const p: AppealChainPayload = mkAppealEv(
      TICKET_A,
      PKG_A,
      HOSP_A,
      "appeal_submitted",
      APPELLANT_A,
      APPELLANT_A,
      "2026-06-30T01:00:00Z",
    );
    expect(computeAppealEventHash(GENESIS_HASH, p)).toMatch(/^[0-9a-f]{64}$/);
    expect(() => computeAppealEventHash("xyz", p)).toThrow(RectificationChainError);
  });
});

describe("validateRectificationEventPayload / validateAppealEventPayload", () => {
  it("缺 ticket_id 抛 InvalidRectificationEventError", () => {
    const p = {
      pkg_id: PKG_A,
      hospital_id: HOSP_A,
      event_type: "created",
      actor: "system",
      ts: "2026-06-30T00:00:00Z",
    } as unknown as RectificationChainPayload;
    expect(() =>
      appendRectificationEvent(p),
    ).toThrow(InvalidRectificationEventError);
  });

  it("非法 event_type 抛错", () => {
    const p = mkRectEv(
      TICKET_A,
      PKG_A,
      HOSP_A,
      "appealed" as unknown as "created", // appeale d 不在 RECTIFICATION_EVENT_TYPES
      "system",
      "2026-06-30T00:00:00Z",
    );
    expect(() => appendRectificationEvent(p)).toThrow(
      InvalidRectificationEventError,
    );
  });

  it("非 ISO8601 ts（斜杠分隔）抛错", () => {
    const p: RectificationChainPayload = mkRectEv(
      TICKET_A,
      PKG_A,
      HOSP_A,
      "created",
      "system",
      "2026/06/30 00:00:00", // 不含 T 分隔
    );
    expect(() => appendRectificationEvent(p)).toThrow(
      InvalidRectificationEventError,
    );
  });

  it("申诉事件缺 appellant 抛 InvalidAppealEventError", () => {
    const p = {
      ticket_id: TICKET_A,
      pkg_id: PKG_A,
      hospital_id: HOSP_A,
      event_type: "appeal_submitted",
      actor: APPELLANT_A,
      ts: "2026-06-30T01:00:00Z",
    } as unknown as AppealChainPayload;
    expect(() => appendAppealEvent(p)).toThrow(InvalidAppealEventError);
  });

  it("申诉事件非法 event_type 抛错", () => {
    const p = mkAppealEv(
      TICKET_A,
      PKG_A,
      HOSP_A,
      "appeal_unknown" as unknown as "appeal_submitted",
      APPELLANT_A,
      APPELLANT_A,
      "2026-06-30T01:00:00Z",
    );
    expect(() => appendAppealEvent(p)).toThrow(InvalidAppealEventError);
  });
});

describe("happy path · 整改链 created → assigned → resolved → closed", () => {
  beforeEach(() => {
    resetDefaultRectificationChainStore();
    resetDefaultAppealChainStore();
  });

  it("整改链 4 步 + 链式 hash 正确 + verify ok", () => {
    const created = appendRectificationEvent(
      mkRectEv(
        TICKET_A,
        PKG_A,
        HOSP_A,
        "created",
        "system",
        "2026-06-30T00:00:00Z",
        { source: "block", severity: "high" },
      ),
    );
    expect(created.seq).toBe(0);
    expect(created.prev_hash).toBe(GENESIS_HASH);
    expect(created.curr_hash).toMatch(/^[0-9a-f]{64}$/);

    const assigned = appendRectificationEvent(
      mkRectEv(
        TICKET_A,
        PKG_A,
        HOSP_A,
        "assigned",
        "operator",
        "2026-06-30T01:00:00Z",
        { assignee: "<EXAMPLE_PHARMACIST_001>" },
      ),
    );
    expect(assigned.seq).toBe(1);
    expect(assigned.prev_hash).toBe(created.curr_hash);

    const resolved = appendRectificationEvent(
      mkRectEv(
        TICKET_A,
        PKG_A,
        HOSP_A,
        "resolved",
        "operator",
        "2026-06-30T02:00:00Z",
        { resolution_note: "<PLACEHOLDER_NOTE>" },
      ),
    );
    expect(resolved.seq).toBe(2);
    expect(resolved.prev_hash).toBe(assigned.curr_hash);

    const closed = appendRectificationEvent(
      mkRectEv(
        TICKET_A,
        PKG_A,
        HOSP_A,
        "closed",
        "operator",
        "2026-06-30T03:00:00Z",
      ),
    );
    expect(closed.seq).toBe(3);
    expect(closed.prev_hash).toBe(resolved.curr_hash);

    // verify
    const v = verifyRectificationChain(TICKET_A);
    expect(v.ok).toBe(true);
    expect(v.total).toBe(4);
    expect(v.checked).toBe(4);

    // chain root
    const root = getRectificationChainRoot(TICKET_A);
    expect(root).toBe(closed.curr_hash);

    // get returns 4 deep-copy events
    const events = getRectificationChain(TICKET_A);
    expect(events.length).toBe(4);
    expect(events[0].seq).toBe(0);
    expect(events[3].curr_hash).toBe(root);
  });
});

describe("申诉链 · appeal_submitted → appeal_reviewed 独立成链", () => {
  beforeEach(() => {
    resetDefaultRectificationChainStore();
    resetDefaultAppealChainStore();
  });

  it("申诉链 2 步 + verify ok + chainRoot 与最后一条一致", () => {
    // 先创建整改 created（铺垫上下文）
    appendRectificationEvent(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "created", "system", "2026-06-30T00:00:00Z"),
    );

    const submitted = appendAppealEvent(
      mkAppealEv(
        TICKET_A,
        PKG_A,
        HOSP_A,
        "appeal_submitted",
        APPELLANT_A,
        APPELLANT_A,
        "2026-06-30T02:00:00Z",
        { reason: "<PLACEHOLDER_APPEAL_REASON>" },
      ),
    );
    expect(submitted.seq).toBe(0);
    expect(submitted.prev_hash).toBe(GENESIS_HASH);

    const reviewed = appendAppealEvent(
      mkAppealEv(
        TICKET_A,
        PKG_A,
        HOSP_A,
        "appeal_reviewed",
        APPELLANT_A,
        "<EXAMPLE_DIRECTOR_002>",
        "2026-06-30T04:00:00Z",
        { review_decision: "reopen" },
      ),
    );
    expect(reviewed.seq).toBe(1);
    expect(reviewed.prev_hash).toBe(submitted.curr_hash);

    const v = verifyAppealChain(TICKET_A);
    expect(v.ok).toBe(true);
    expect(v.total).toBe(2);
    expect(getAppealChainRoot(TICKET_A)).toBe(reviewed.curr_hash);
  });

  it("申诉链独立：未触发申诉时 chainRoot = GENESIS_HASH", () => {
    // 仅整改，无申诉
    appendRectificationEvent(
      mkRectEv(
        TICKET_NO_APPEAL,
        PKG_A,
        HOSP_A,
        "created",
        "system",
        "2026-06-30T00:00:00Z",
      ),
    );
    expect(getAppealChainRoot(TICKET_NO_APPEAL)).toBe(GENESIS_HASH);
    expect(listAppealTicketIds()).not.toContain(TICKET_NO_APPEAL);
  });

  it("多 ticket 隔离：listRectificationTicketIds / listAppealTicketIds 独立聚合", () => {
    appendRectificationEvent(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "created", "system", "2026-06-30T00:00:00Z"),
    );
    appendRectificationEvent(
      mkRectEv(TICKET_B, PKG_B, HOSP_B, "created", "system", "2026-06-30T00:00:01Z"),
    );
    appendAppealEvent(
      mkAppealEv(
        TICKET_A,
        PKG_A,
        HOSP_A,
        "appeal_submitted",
        APPELLANT_A,
        APPELLANT_A,
        "2026-06-30T02:00:00Z",
      ),
    );

    expect(listRectificationTicketIds().sort()).toEqual([TICKET_A, TICKET_B].sort());
    expect(listAppealTicketIds()).toEqual([TICKET_A]);
  });
});

describe("computeTicketHash · 整改链根 + 申诉链根 整合", () => {
  beforeEach(() => {
    resetDefaultRectificationChainStore();
    resetDefaultAppealChainStore();
  });

  it("双链均空：hash = SM3(GENESIS + GENESIS)，稳定", () => {
    const h1 = getTicketHash(TICKET_A);
    const h2 = getTicketHash(TICKET_A);
    expect(h1).toBe(h2);
    expect(h1).toBe(sm3HexStream2(GENESIS_HASH, GENESIS_HASH));
  });

  it("仅整改无申诉：hash = SM3(rect_root + GENESIS)", () => {
    appendRectificationEvent(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "created", "system", "2026-06-30T00:00:00Z"),
    );
    const rectRoot = getRectificationChainRoot(TICKET_A);
    const expected = sm3HexStream2(rectRoot, GENESIS_HASH);
    expect(getTicketHash(TICKET_A)).toBe(expected);
  });

  it("整改 + 申诉：hash = SM3(rect_root + appeal_root)，与仅整改不同", () => {
    appendRectificationEvent(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "created", "system", "2026-06-30T00:00:00Z"),
    );
    appendAppealEvent(
      mkAppealEv(
        TICKET_A,
        PKG_A,
        HOSP_A,
        "appeal_submitted",
        APPELLANT_A,
        APPELLANT_A,
        "2026-06-30T02:00:00Z",
      ),
    );

    const rectRoot = getRectificationChainRoot(TICKET_A);
    const appealRoot = getAppealChainRoot(TICKET_A);
    const expected = sm3HexStream2(rectRoot, appealRoot);
    expect(getTicketHash(TICKET_A)).toBe(expected);

    // 仅整改（不同 ticket）→ 不同的 hash
    appendRectificationEvent(
      mkRectEv(
        TICKET_NO_APPEAL,
        PKG_A,
        HOSP_A,
        "created",
        "system",
        "2026-06-30T00:00:00Z",
      ),
    );
    expect(getTicketHash(TICKET_NO_APPEAL)).not.toBe(getTicketHash(TICKET_A));
  });

  it("computeTicketHash 与顶层 getTicketHash 一致", () => {
    appendRectificationEvent(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "created", "system", "2026-06-30T00:00:00Z"),
    );
    const rectStore = new RectificationChainStore();
    const appealStore = new AppealChainStore();
    rectStore.append({
      ticket_id: TICKET_A,
      pkg_id: PKG_A,
      hospital_id: HOSP_A,
      event_type: "created",
      actor: "system",
      ts: "2026-06-30T00:00:00Z",
    });
    const expected = computeTicketHash(TICKET_A, {
      rectification: rectStore,
      appeal: appealStore,
    });
    expect(getTicketHash(TICKET_A)).toBe(expected);
  });
});

describe("完整性校验 · 篡改检测", () => {
  beforeEach(() => {
    resetDefaultRectificationChainStore();
    resetDefaultAppealChainStore();
  });

  it("篡改整改 curr_hash → verify ok=false + curr_hash_mismatch", () => {
    appendRectificationEvent(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "created", "system", "2026-06-30T00:00:00Z"),
    );
    appendRectificationEvent(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "assigned", "operator", "2026-06-30T01:00:00Z"),
    );
    const events = getRectificationChain(TICKET_A);
    events[0].curr_hash = "f".repeat(64); // 篡改
    // 直接重算 verify 应发现 broken
    // 通过 store 强制写回（不可行；store 只暴露 get）
    // 改用 verify 内部逻辑：调用 verifyRectificationChain（不可改 store）
    // 改为：构造一个独立的 store，注入篡改事件
    const customStore = new RectificationChainStore();
    const tampered: HashedRectificationEvent = {
      seq: 0,
      prev_hash: GENESIS_HASH,
      curr_hash: "f".repeat(64),
      payload: mkRectEv(TICKET_A, PKG_A, HOSP_A, "created", "system", "2026-06-30T00:00:00Z"),
    };
    // 反射注入：通过 append 但 payload 与原 hash 不一致
    customStore.append(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "assigned", "operator", "2026-06-30T01:00:00Z"),
      { skipFieldValidation: true },
    );
    // 替换第一条为 tampered
    const internal = customStore.get(TICKET_A);
    void internal;
    // 这里改用另一个角度：先 append 合法 → 然后构造 tampered 场景
    // 直接对默认 store 篡改：清空，手动注入
    resetDefaultRectificationChainStore();
    const store = new RectificationChainStore();
    store.append(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "assigned", "operator", "2026-06-30T01:00:00Z"),
    );
    // 上面不能用反射注入篡改；改测 curr_hash_mismatch 的另一条路径：
    // 篡改 payload 后 verify
    const chain = new RectificationChain(store);
    chain.appendRectification(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "created", "system", "2026-06-30T00:00:00Z"),
    );
    // 拿到 store 内部 events，篡改后再 verify（绕过 get 的深拷贝）
    const raw = store.get(TICKET_A);
    expect(raw[0].curr_hash).toMatch(/^[0-9a-f]{64}$/);
    // 模拟篡改：把 store 内部数组的第一条 curr_hash 替换
    // store 内部不可直接访问，使用类型断言注入
    type InternalStore = RectificationChainStore & {
      chains: Map<string, HashedRectificationEvent[]>;
    };
    const internalStore = store as unknown as InternalStore;
    const arr = internalStore.chains.get(TICKET_A)!;
    arr[0] = { ...arr[0], curr_hash: "a".repeat(64) };
    const v = store.verify(TICKET_A);
    expect(v.ok).toBe(false);
    expect(v.brokenAt).toBe(0);
    expect(v.brokenReason).toBe("curr_hash_mismatch");

    void tampered;
  });

  it("篡改申诉 prev_hash → verifyAppealChain ok=false + prev_hash_mismatch", () => {
    const appealStore = new AppealChainStore();
    appealStore.append(
      mkAppealEv(
        TICKET_A,
        PKG_A,
        HOSP_A,
        "appeal_submitted",
        APPELLANT_A,
        APPELLANT_A,
        "2026-06-30T02:00:00Z",
      ),
    );
    appealStore.append(
      mkAppealEv(
        TICKET_A,
        PKG_A,
        HOSP_A,
        "appeal_reviewed",
        APPELLANT_A,
        APPELLANT_B,
        "2026-06-30T04:00:00Z",
      ),
    );
    // 注入篡改 prev_hash
    type InternalStore = AppealChainStore & {
      chains: Map<string, HashedAppealEvent[]>;
    };
    const internal = appealStore as unknown as InternalStore;
    const arr = internal.chains.get(TICKET_A)!;
    arr[1] = { ...arr[1], prev_hash: "b".repeat(64) };
    const v = appealStore.verify(TICKET_A);
    expect(v.ok).toBe(false);
    expect(v.brokenAt).toBe(1);
    expect(v.brokenReason).toBe("prev_hash_mismatch");
  });

  it("空链 verify 仍返回 ok=true", () => {
    expect(verifyRectificationChain("non-existent-ticket").ok).toBe(true);
    expect(verifyAppealChain("non-existent-ticket").ok).toBe(true);
  });
});

describe("RectificationChain 便捷类（注入 store）", () => {
  beforeEach(() => {
    resetDefaultRectificationChainStore();
    resetDefaultAppealChainStore();
  });

  it("自定义 store 与默认 store 隔离", () => {
    const custom = new RectificationChain();
    custom.appendRectification(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "created", "system", "2026-06-30T00:00:00Z"),
    );
    expect(custom.getRectification(TICKET_A).length).toBe(1);
    expect(custom.rectificationRoot(TICKET_A)).toMatch(/^[0-9a-f]{64}$/);
    // 默认 store 应为空
    expect(getRectificationChain(TICKET_A).length).toBe(0);
  });

  it("ticketHash 与 computeTicketHash 一致", () => {
    const custom = new RectificationChain();
    custom.appendRectification(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "created", "system", "2026-06-30T00:00:00Z"),
    );
    custom.appendAppeal(
      mkAppealEv(
        TICKET_A,
        PKG_A,
        HOSP_A,
        "appeal_submitted",
        APPELLANT_A,
        APPELLANT_A,
        "2026-06-30T02:00:00Z",
      ),
    );
    expect(custom.ticketHash(TICKET_A)).toBe(
      sm3HexStream2(custom.rectificationRoot(TICKET_A), custom.appealRoot(TICKET_A)),
    );
  });

  it("size / list / getStore 等元信息", () => {
    const custom = new RectificationChain();
    custom.appendRectification(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "created", "system", "2026-06-30T00:00:00Z"),
    );
    custom.appendRectification(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "assigned", "operator", "2026-06-30T01:00:00Z"),
    );
    custom.appendAppeal(
      mkAppealEv(
        TICKET_A,
        PKG_A,
        HOSP_A,
        "appeal_submitted",
        APPELLANT_A,
        APPELLANT_A,
        "2026-06-30T02:00:00Z",
      ),
    );

    expect(custom.rectificationSize(TICKET_A)).toBe(2);
    expect(custom.appealSize(TICKET_A)).toBe(1);
    expect(custom.listRectificationTicketIds()).toEqual([TICKET_A]);
    expect(custom.listAppealTicketIds()).toEqual([TICKET_A]);
    expect(custom.getRectificationStore()).toBeInstanceOf(RectificationChainStore);
    expect(custom.getAppealStore()).toBeInstanceOf(AppealChainStore);
  });
});

describe("deep-copy 语义（外部修改不影响 store）", () => {
  beforeEach(() => {
    resetDefaultRectificationChainStore();
    resetDefaultAppealChainStore();
  });

  it("修改 get 返回的事件不影响 store", () => {
    appendRectificationEvent(
      mkRectEv(TICKET_A, PKG_A, HOSP_A, "created", "system", "2026-06-30T00:00:00Z"),
    );
    const ev = getRectificationChain(TICKET_A)[0];
    ev.curr_hash = "c".repeat(64);
    ev.payload.actor = "tampered";
    // 再次 get 应仍是原值
    const again = getRectificationChain(TICKET_A)[0];
    expect(again.curr_hash).not.toBe("c".repeat(64));
    expect(again.payload.actor).toBe("system");
    expect(verifyRectificationChain(TICKET_A).ok).toBe(true);
  });
});