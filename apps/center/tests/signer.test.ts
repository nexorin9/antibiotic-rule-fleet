/**
 * antibiotic-rule-fleet · signer.test.ts
 *
 * ≥4 happy + 异常用例：
 *  - happy: buildRulePackage → verifySignatureChain 双签核 OK
 *  - happy: rsa256-fallback 路径同样能 roundtrip
 *  - happy: state machine transition sealed → distributing → retired
 *  - happy: Sm3Stream 与 sm3 一致（streaming 可复现）
 *  - 异常: parseRuleDSL 失败 → BuildRulePackageError(PARSE_FAILED)
 *  - 异常: semantics 失败（special 缺 infection_md）→ BuildRulePackageError(SEMANTICS_FAILED)
 *  - 异常: 篡改 entries 后 verifySignatureChain → PACKAGE_HASH_MISMATCH + SIGNATURE_INVALID
 *  - 异常: 签核顺序错乱（先 medical 再 pharmacy）→ SIGNER_ORDER_INVALID
 *  - 异常: 状态机非法转换 sealed → retired → StateTransitionError
 *  - 异常: sm3 流式不同 chunk 顺序得到不同 hash
 */

import { describe, it, expect } from "vitest";

import {
  buildRulePackage,
  verifySignatureChain,
  transitionState,
  canTransition,
  sm3Hex,
  Sm3Stream,
  fingerprintPublicKey,
  generateMockKeypairSm2,
  generateMockKeypairRsa256,
  signBytes,
  verifySignature,
  canonicalize,
  BuildRulePackageError,
  StateTransitionError,
  type SealedRulePackage,
  type RulePackage,
} from "../src/domain/signer.ts";

const fixtureDsl = (overrides: Partial<RulePackage> = {}): RulePackage => ({
  rule_package_id: "11111111-1111-4111-8111-111111111111",
  version: "v2026.27",
  ddd_table_version: "v2026.10",
  effective_at: "2026-07-01T00:00:00+08:00",
  source_template_ref: "guo-wei-ban-yi-fa-2017-10",
  prev_version_ref: null,
  rollback_of: null,
  entries: [
    {
      atc5: "J01CA04",
      generic_name: "amoxicillin",
      tier: "non_restricted",
      allowed_quals: ["resident", "attending", "associate_chief", "chief", "infection_md"],
    },
    {
      atc5: "J01DD04",
      generic_name: "ceftriaxone",
      tier: "restricted",
      allowed_quals: ["attending", "associate_chief", "chief", "infection_md"],
    },
    {
      atc5: "J01DH02",
      generic_name: "meropenem",
      tier: "special",
      allowed_quals: ["infection_md"],
    },
  ],
  ...overrides,
});

describe("sm3 utilities", () => {
  it("sm3Hex of 'abc' matches GB/T 32905-2016 known vector", () => {
    expect(sm3Hex("abc")).toBe("66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0");
  });

  it("Sm3Stream digest matches one-shot sm3 when chunks concatenated", () => {
    const oneShot = sm3Hex("abc");
    const stream = new Sm3Stream().update("a").update("bc").digest();
    expect(stream).toBe(oneShot);
  });

  it("Sm3Stream order-sensitive: reordering chunks yields different hash", () => {
    const a = new Sm3Stream().update("abc").digest();
    const b = new Sm3Stream().update("bc").update("a").digest();
    expect(a).not.toBe(b);
  });
});

describe("sm2 keygen + sign/verify", () => {
  it("roundtrip: sm2 sign → verify true", () => {
    const kp = generateMockKeypairSm2();
    const sig = signBytes("hello world", {
      role: "pharmacy_director",
      signer_id: "PD001",
      display_name: "张三",
      private_key: kp.private_key,
      algorithm: kp.algorithm,
    });
    expect(verifySignature("hello world", sig.signature, sig.public_key, "sm2")).toBe(true);
    expect(fingerprintPublicKey(sig.public_key)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("roundtrip: secp256r1 (rsa256-fallback) sign → verify true", () => {
    const kp = generateMockKeypairRsa256();
    const sig = signBytes("another message", {
      role: "pharmacy_director",
      signer_id: "PD002",
      display_name: "李四",
      private_key: kp.private_key,
      algorithm: kp.algorithm,
    });
    expect(verifySignature("another message", sig.signature, sig.public_key, "rsa256-fallback")).toBe(true);
  });

  it("verify false when message tampered", () => {
    const kp = generateMockKeypairSm2();
    const sig = signBytes("original", {
      role: "pharmacy_director",
      signer_id: "PD003",
      display_name: "王五",
      private_key: kp.private_key,
      algorithm: kp.algorithm,
    });
    expect(verifySignature("tampered", sig.signature, sig.public_key, "sm2")).toBe(false);
  });
});

describe("buildRulePackage · dual signature chain", () => {
  it("happy: SM2 dual signature → verifySignatureChain ok=true", () => {
    const pharmacy = generateMockKeypairSm2();
    const medical = generateMockKeypairSm2();
    const sealed = buildRulePackage(
      fixtureDsl(),
      { signer_id: "PD001", display_name: "药学主任A", private_key: pharmacy.private_key, algorithm: "sm2" },
      { signer_id: "MD001", display_name: "医务主任A", private_key: medical.private_key, algorithm: "sm2" },
      { sealed_at: "2026-06-29T10:00:00.000Z", actor: "pharmacy_director" },
    );

    expect(sealed.state).toBe("sealed");
    expect(sealed.signer_certs).toHaveLength(2);
    expect(sealed.signer_certs[0].role).toBe("pharmacy_director");
    expect(sealed.signer_certs[1].role).toBe("medical_director");
    expect(sealed.package_hash_sm3).toMatch(/^[0-9a-f]{64}$/);

    const report = verifySignatureChain(sealed);
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.details.pharmacy_ok).toBe(true);
    expect(report.details.medical_ok).toBe(true);
    expect(report.details.signer_count).toBe(2);
    expect(report.details.recomputed_hash).toBe(sealed.package_hash_sm3);
  });

  it("happy: rsa256-fallback dual signature also verifies", () => {
    const pharmacy = generateMockKeypairRsa256();
    const medical = generateMockKeypairRsa256();
    const sealed = buildRulePackage(
      fixtureDsl(),
      { signer_id: "PD010", display_name: "药学B", private_key: pharmacy.private_key, algorithm: "rsa256-fallback" },
      { signer_id: "MD010", display_name: "医务B", private_key: medical.private_key, algorithm: "rsa256-fallback" },
    );
    const report = verifySignatureChain(sealed);
    expect(report.ok).toBe(true);
    expect(sealed.signer_certs.every((c) => c.algorithm === "rsa256-fallback")).toBe(true);
  });

  it("异常: parseRuleDSL 失败 → BuildRulePackageError PARSE_FAILED", () => {
    const pharmacy = generateMockKeypairSm2();
    const medical = generateMockKeypairSm2();
    expect(() =>
      buildRulePackage(
        "{not json",
        { signer_id: "PD", display_name: "X", private_key: pharmacy.private_key, algorithm: "sm2" },
        { signer_id: "MD", display_name: "Y", private_key: medical.private_key, algorithm: "sm2" },
      ),
    ).toThrowError(BuildRulePackageError);
    try {
      buildRulePackage(
        "{not json",
        { signer_id: "PD", display_name: "X", private_key: pharmacy.private_key, algorithm: "sm2" },
        { signer_id: "MD", display_name: "Y", private_key: medical.private_key, algorithm: "sm2" },
      );
    } catch (e) {
      expect((e as BuildRulePackageError).code).toBe("PARSE_FAILED");
    }
  });

  it("异常: semantics 失败（special 缺 infection_md）→ BuildRulePackageError SEMANTICS_FAILED", () => {
    const pharmacy = generateMockKeypairSm2();
    const medical = generateMockKeypairSm2();
    const dsl = fixtureDsl({
      entries: [
        {
          atc5: "J01DH02",
          generic_name: "meropenem",
          tier: "special",
          allowed_quals: ["chief"], // 缺 infection_md
        },
      ],
    });
    expect(() =>
      buildRulePackage(
        dsl,
        { signer_id: "PD", display_name: "X", private_key: pharmacy.private_key, algorithm: "sm2" },
        { signer_id: "MD", display_name: "Y", private_key: medical.private_key, algorithm: "sm2" },
      ),
    ).toThrowError(BuildRulePackageError);
    try {
      buildRulePackage(
        dsl,
        { signer_id: "PD", display_name: "X", private_key: pharmacy.private_key, algorithm: "sm2" },
        { signer_id: "MD", display_name: "Y", private_key: medical.private_key, algorithm: "sm2" },
      );
    } catch (e) {
      expect((e as BuildRulePackageError).code).toBe("SEMANTICS_FAILED");
    }
  });

  it("异常: 篡改 entries 后 verifySignatureChain 失败（PACKAGE_HASH_MISMATCH + SIGNATURE_INVALID）", () => {
    const pharmacy = generateMockKeypairSm2();
    const medical = generateMockKeypairSm2();
    const sealed = buildRulePackage(
      fixtureDsl(),
      { signer_id: "PD", display_name: "X", private_key: pharmacy.private_key, algorithm: "sm2" },
      { signer_id: "MD", display_name: "Y", private_key: medical.private_key, algorithm: "sm2" },
    );
    const tampered: SealedRulePackage = {
      ...sealed,
      entries: [
        ...sealed.entries,
        {
          atc5: "J01XX00",
          generic_name: "sneaky_addition",
          tier: "non_restricted",
          allowed_quals: ["resident"],
        },
      ],
    };
    const report = verifySignatureChain(tampered);
    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.code === "PACKAGE_HASH_MISMATCH")).toBe(true);
    expect(report.errors.some((e) => e.code === "PHARMACY_SIG_INVALID" || e.code === "MEDICAL_SIG_INVALID")).toBe(true);
  });

  it("异常: 签核顺序错乱（先 medical 再 pharmacy）→ verifySignatureChain SIGNER_ORDER_INVALID", () => {
    const pharmacy = generateMockKeypairSm2();
    const medical = generateMockKeypairSm2();
    const sealed = buildRulePackage(
      fixtureDsl(),
      { signer_id: "PD", display_name: "X", private_key: pharmacy.private_key, algorithm: "sm2" },
      { signer_id: "MD", display_name: "Y", private_key: medical.private_key, algorithm: "sm2" },
    );
    // 手动打乱 signer_certs 顺序
    const reordered: SealedRulePackage = {
      ...sealed,
      signer_certs: [sealed.signer_certs[1], sealed.signer_certs[0]],
    };
    const report = verifySignatureChain(reordered);
    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.code === "SIGNER_ORDER_INVALID")).toBe(true);
  });

  it("异常: 状态机非法转换 sealed → retired → StateTransitionError", () => {
    const pharmacy = generateMockKeypairSm2();
    const medical = generateMockKeypairSm2();
    const sealed = buildRulePackage(
      fixtureDsl(),
      { signer_id: "PD", display_name: "X", private_key: pharmacy.private_key, algorithm: "sm2" },
      { signer_id: "MD", display_name: "Y", private_key: medical.private_key, algorithm: "sm2" },
    );
    expect(canTransition("sealed", "distributing")).toBe(true);
    expect(canTransition("sealed", "retired")).toBe(false);
    expect(() => transitionState(sealed, "retired")).toThrowError(StateTransitionError);
  });
});

describe("canonicalize · stable serialization", () => {
  it("entries 排序后哈希稳定，与原顺序无关", () => {
    const a = fixtureDsl({
      entries: [
        { atc5: "J01CA04", generic_name: "a", tier: "non_restricted", allowed_quals: ["attending"] },
        { atc5: "J01DD04", generic_name: "b", tier: "restricted", allowed_quals: ["attending"] },
      ],
    });
    const b = fixtureDsl({
      entries: [
        { atc5: "J01DD04", generic_name: "b", tier: "restricted", allowed_quals: ["attending"] },
        { atc5: "J01CA04", generic_name: "a", tier: "non_restricted", allowed_quals: ["attending"] },
      ],
    });
    expect(canonicalize(a)).toBe(canonicalize(b));
    expect(sm3Hex(canonicalize(a))).toBe(sm3Hex(canonicalize(b)));
  });
});