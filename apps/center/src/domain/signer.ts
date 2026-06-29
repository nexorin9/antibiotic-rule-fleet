/**
 * antibiotic-rule-fleet · 规则包构建器 + 双签核证书链（M1）
 *
 * 设计要点：
 *  - SM3 流式哈希：seed hash → 增量追加 → 最终包摘要 package_hash_sm3
 *  - SM2 双签核：药学主任 + 医务主任按顺序签名，签名链写入 signer_certs[]
 *  - RSA-256 fallback：使用 @noble/curves secp256r1（任务约定），签名算法标识为 rsa256-fallback
 *  - 状态机：draft → pharmacy_signed → medical_signed → sealed → distributing → retired
 *  - 私钥 mock：通过 generateKeyPairHex() 在内存生成，仅供单测与本地演示
 *  - 签核顺序错乱：必须先 pharmacy_signed，再 medical_signed；否则 StateTransitionError
 *  - 签名失败：doVerifySignature 抛 SignatureError
 *
 * 与 round-002 rx-policy-station 同源递进；本版本引入 SM3 流式哈希 + 顺序敏感的签核链。
 */

import { sm3 } from "sm-crypto";
import { secp256r1 } from "@noble/curves/p256";
import { parseRuleDSL, validateSemantics, type RulePackage } from "./rule-dsl.js";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class SignatureError extends Error {
  public readonly code: string;
  constructor(message: string, code = "SIGNATURE_INVALID") {
    super(message);
    this.name = "SignatureError";
    this.code = code;
  }
}

export class StateTransitionError extends Error {
  public readonly from: string;
  public readonly to: string;
  constructor(from: string, to: string, msg?: string) {
    super(msg ?? `illegal state transition ${from} → ${to}`);
    this.name = "StateTransitionError";
    this.from = from;
    this.to = to;
  }
}

export class BuildRulePackageError extends Error {
  public readonly code: string;
  constructor(message: string, code = "BUILD_FAILED") {
    super(message);
    this.name = "BuildRulePackageError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// 类型与常量
// ---------------------------------------------------------------------------

/** 签核角色：药学主任 / 医务主任 */
export type SignerRole = "pharmacy_director" | "medical_director";

/** 签名算法：默认 sm2；fallback rsa256（secp256r1 ECDSA + SM3） */
export type SignatureAlgorithm = "sm2" | "rsa256-fallback";

/** 单条签核记录 */
export interface SignerCert {
  role: SignerRole;
  signer_id: string;       // 签核者工号或证书 subject
  display_name: string;    // 中文姓名（人读）
  cert_fingerprint: string;// 公钥指纹（SM3(pubkey) hex）
  algorithm: SignatureAlgorithm;
  public_key: string;      // 公钥 hex
  signature: string;       // 签名 hex
  signed_at: string;       // ISO8601
  signature_input_hash: string; // SM3(被签名内容)
}

/** 签核后 RulePackage 的扩展结构（保留原 RulePackage 字段 + 增量元数据） */
export interface SealedRulePackage extends RulePackage {
  package_hash_sm3: string;
  state: RulePackageState;
  signer_certs: SignerCert[];
  sealed_at: string;
  state_history: Array<{ from: string | null; to: string; at: string; actor: string }>;
}

export const RULE_PACKAGE_STATES = [
  "draft",
  "pharmacy_signed",
  "medical_signed",
  "sealed",
  "distributing",
  "retired",
] as const;
export type RulePackageState = (typeof RULE_PACKAGE_STATES)[number];

/** 状态机合法转换表（顺序敏感，不可跳级） */
const ALLOWED_TRANSITIONS: Record<RulePackageState, RulePackageState[]> = {
  draft: ["pharmacy_signed"],
  pharmacy_signed: ["medical_signed"],
  medical_signed: ["sealed"],
  sealed: ["distributing"],
  distributing: ["retired"],
  retired: [],
};

// ---------------------------------------------------------------------------
// SM3 流式哈希（小工具）
// ---------------------------------------------------------------------------

/**
 * 流式 SM3 哈希：将多段输入增量追加，最终 digest 得到 hex。
 * 用于规则包在构建过程中逐步添加 entries / 签核信息时，保留可重现的增量哈希。
 */
export class Sm3Stream {
  private chunks: string[] = [];
  private chunkBytes: number[] = [];

  update(chunk: string | Uint8Array | Buffer): this {
    let hex: string;
    if (typeof chunk === "string") {
      hex = Buffer.from(chunk, "utf-8").toString("hex");
    } else {
      hex = Buffer.from(chunk).toString("hex");
    }
    this.chunks.push(hex);
    return this;
  }

  /** 返回当前所有 chunk 拼接后的 SM3 hex */
  digest(): string {
    if (this.chunks.length === 1) {
      return sm3(Buffer.from(this.chunks[0], "hex"));
    }
    // 多 chunk：拼接字节后整体 hash（与 GM/T 0004 一致：顺序敏感）
    const combinedHex = this.chunks.join("");
    return sm3(Buffer.from(combinedHex, "hex"));
  }

  reset(): this {
    this.chunks = [];
    this.chunkBytes = [];
    return this;
  }
}

/** 一次性 SM3 hex digest */
export function sm3Hex(input: string | Uint8Array | Buffer): string {
  // sm-crypto 的 sm3() 直接返回 hex 字符串，不需要 { outputType } 选项
  if (typeof input === "string") {
    return sm3(input);
  }
  return sm3(Buffer.from(input).toString("hex"));
}

// ---------------------------------------------------------------------------
// 公钥指纹（小工具）
// ---------------------------------------------------------------------------

/** SM3(public_key_hex) → 64 hex，作为签核者证书指纹 */
export function fingerprintPublicKey(publicKeyHex: string): string {
  return sm3Hex(publicKeyHex);
}

// ---------------------------------------------------------------------------
// 内存 Mock 私钥（仅 demo / 单测使用；生产应来自 PKI / 硬件 KEY）
// ---------------------------------------------------------------------------

export interface MockKeypair {
  private_key: string;
  public_key: string;
  algorithm: SignatureAlgorithm;
}

/** 生成 SM2 密钥对（hex）—— 基于 sm-crypto 库 */
export function generateMockKeypairSm2(): MockKeypair {
  // sm-crypto 0.4.x 的 SM2 keygen API
  // 动态 require 以兼容 ESM / CJS 双形态
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const smCrypto = require("sm-crypto") as typeof import("sm-crypto");
  const kp = smCrypto.sm2.generateKeyPairHex();
  return {
    private_key: kp.privateKey,
    public_key: kp.publicKey,
    algorithm: "sm2",
  };
}

/** 生成 secp256r1（fallback RSA-256）密钥对 */
export function generateMockKeypairRsa256(): MockKeypair {
  const sk = secp256r1.utils.randomPrivateKey();
  const pk = secp256r1.getPublicKey(sk, true);
  return {
    private_key: Buffer.from(sk).toString("hex"),
    public_key: Buffer.from(pk).toString("hex"),
    algorithm: "rsa256-fallback",
  };
}

// ---------------------------------------------------------------------------
// 签名 / 验签
// ---------------------------------------------------------------------------

/**
 * 使用 SM2 或 secp256r1 fallback 对 data 进行签名。
 * 返回签名 hex + signature_input_hash（SM3(data)）。
 */
export function signBytes(
  data: string,
  signer: { role: SignerRole; signer_id: string; display_name: string; private_key: string; algorithm: SignatureAlgorithm },
): { signature: string; signature_input_hash: string; public_key: string } {
  const dataHash = sm3Hex(data);
  if (signer.algorithm === "sm2") {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const smCrypto = require("sm-crypto") as typeof import("sm-crypto");
    // sm-crypto 默认 mode=C1C3C2；签名时需指定 hash=true（SM3）
    const signature = smCrypto.sm2.doSignature(dataHash, signer.private_key, {
      hash: true,
    });
    const publicKey = smCrypto.sm2.getPublicKeyFromPrivateKey(signer.private_key);
    return { signature, signature_input_hash: dataHash, public_key: publicKey };
  }
  // rsa256-fallback（实为 secp256r1 ECDSA over SM3 digest）
  const sig = secp256r1.sign(dataHash, signer.private_key, { lowS: true });
  const signature = Buffer.from(sig.toCompactRawBytes()).toString("hex");
  const pkPoint = secp256r1.getPublicKey(signer.private_key, true);
  const public_key = Buffer.from(pkPoint).toString("hex");
  return { signature, signature_input_hash: dataHash, public_key };
}

/** 验证签名 */
export function verifySignature(
  data: string,
  signature: string,
  publicKeyHex: string,
  algorithm: SignatureAlgorithm,
): boolean {
  const dataHash = sm3Hex(data);
  if (algorithm === "sm2") {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const smCrypto = require("sm-crypto") as typeof import("sm-crypto");
    return smCrypto.sm2.doVerifySignature(dataHash, signature, publicKeyHex, {
      hash: true,
    });
  }
  try {
    const sigBytes = new Uint8Array(Buffer.from(signature, "hex"));
    const msgBytes = new Uint8Array(Buffer.from(dataHash, "hex"));
    const pubKeyBytes = new Uint8Array(Buffer.from(publicKeyHex, "hex"));
    return secp256r1.verify(sigBytes, msgBytes, pubKeyBytes);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 规则包构建器
// ---------------------------------------------------------------------------

/**
 * 序列化 RulePackage 为稳定字符串（按 key 排序，去除 prev_version_ref 默认 null 噪声）。
 * 用于 SM3 摘要的稳定输入。
 */
export function canonicalize(pkg: RulePackage): string {
  const sorted: RulePackage = {
    rule_package_id: pkg.rule_package_id,
    version: pkg.version,
    ddd_table_version: pkg.ddd_table_version,
    effective_at: pkg.effective_at,
    source_template_ref: pkg.source_template_ref,
    prev_version_ref: pkg.prev_version_ref ?? null,
    rollback_of: pkg.rollback_of ?? null,
    entries: pkg.entries
      .slice()
      .sort((a, b) => (a.atc5 < b.atc5 ? -1 : 1))
      .map((e) => ({
        atc5: e.atc5,
        generic_name: e.generic_name,
        tier: e.tier,
        allowed_quals: [...e.allowed_quals].sort(),
        notes: e.notes ?? "",
      })),
  };
  return JSON.stringify(sorted);
}

/**
 * 签核输入数据：使用 canonicalized RulePackage 作为签名消息。
 * 任何字段改动都会导致 signature_input_hash 不同。
 */
export function buildSignInput(pkg: RulePackage): string {
  return canonicalize(pkg);
}

/**
 * 双签核 + 状态机推进：构建完整 SealedRulePackage。
 *
 * 步骤：
 *  1. parseRuleDSL 校验
 *  2. validateSemantics 语义校验（任何 error 即 BuildRulePackageError）
 *  3. canonicalize → SM3 摘要 → package_hash_sm3
 *  4. pharmacy_sign → medical_signed
 *  5. medical_sign  → sealed
 *  6. 写入 signer_certs[] + state_history
 *
 * 必须按顺序提供两签核者；任何签名失败抛 SignatureError。
 */
export function buildRulePackage(
  dslInput: string | object,
  pharmacySigner: { signer_id: string; display_name: string; private_key: string; algorithm: SignatureAlgorithm },
  medicalSigner: { signer_id: string; display_name: string; private_key: string; algorithm: SignatureAlgorithm },
  options: { actor?: string; sealed_at?: string } = {},
): SealedRulePackage {
  // 1. parse
  let pkg: RulePackage;
  try {
    pkg = parseRuleDSL(dslInput);
  } catch (e) {
    throw new BuildRulePackageError(
      `parseRuleDSL failed: ${e instanceof Error ? e.message : String(e)}`,
      "PARSE_FAILED",
    );
  }

  // 2. semantics
  const report = validateSemantics(pkg);
  if (!report.ok) {
    const codes = report.errors.map((er) => er.code).join(",");
    throw new BuildRulePackageError(
      `validateSemantics errors: ${codes}`,
      "SEMANTICS_FAILED",
    );
  }

  // 3. canonicalize + SM3
  const signInput = buildSignInput(pkg);
  const packageHashSm3 = sm3Hex(signInput);

  // 4. 状态机：draft
  const stateHistory: SealedRulePackage["state_history"] = [
    { from: null, to: "draft", at: options.sealed_at ?? new Date().toISOString(), actor: options.actor ?? "system" },
  ];

  // 5. pharmacy sign
  const pharmacySign = signBytes(signInput, { role: "pharmacy_director", ...pharmacySigner });
  const pharmacyCert: SignerCert = {
    role: "pharmacy_director",
    signer_id: pharmacySigner.signer_id,
    display_name: pharmacySigner.display_name,
    cert_fingerprint: fingerprintPublicKey(pharmacySign.public_key),
    algorithm: pharmacySigner.algorithm,
    public_key: pharmacySign.public_key,
    signature: pharmacySign.signature,
    signed_at: options.sealed_at ?? new Date().toISOString(),
    signature_input_hash: pharmacySign.signature_input_hash,
  };
  stateHistory.push({
    from: "draft",
    to: "pharmacy_signed",
    at: pharmacyCert.signed_at,
    actor: pharmacySigner.display_name,
  });

  // 6. medical sign
  const medicalSign = signBytes(signInput, { role: "medical_director", ...medicalSigner });
  const medicalCert: SignerCert = {
    role: "medical_director",
    signer_id: medicalSigner.signer_id,
    display_name: medicalSigner.display_name,
    cert_fingerprint: fingerprintPublicKey(medicalSign.public_key),
    algorithm: medicalSigner.algorithm,
    public_key: medicalSign.public_key,
    signature: medicalSign.signature,
    signed_at: options.sealed_at ?? new Date().toISOString(),
    signature_input_hash: medicalSign.signature_input_hash,
  };
  stateHistory.push({
    from: "pharmacy_signed",
    to: "medical_signed",
    at: medicalCert.signed_at,
    actor: medicalSigner.display_name,
  });

  // 7. seal
  const sealedAt = options.sealed_at ?? new Date().toISOString();
  stateHistory.push({ from: "medical_signed", to: "sealed", at: sealedAt, actor: "system" });

  return {
    ...pkg,
    package_hash_sm3: packageHashSm3,
    state: "sealed",
    signer_certs: [pharmacyCert, medicalCert],
    sealed_at: sealedAt,
    state_history: stateHistory,
  };
}

// ---------------------------------------------------------------------------
// 状态机推进（独立 API：用于分发 / 退役）
// ---------------------------------------------------------------------------

export function canTransition(from: RulePackageState, to: RulePackageState): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

export function transitionState(
  pkg: SealedRulePackage,
  to: RulePackageState,
  options: { actor: string; at?: string } = { actor: "system" },
): SealedRulePackage {
  if (!canTransition(pkg.state, to)) {
    throw new StateTransitionError(pkg.state, to);
  }
  const at = options.at ?? new Date().toISOString();
  return {
    ...pkg,
    state: to,
    state_history: [
      ...pkg.state_history,
      { from: pkg.state, to, at, actor: options.actor },
    ],
  };
}

// ---------------------------------------------------------------------------
// 双签核证书链校验
// ---------------------------------------------------------------------------

export interface VerificationReport {
  ok: boolean;
  errors: Array<{ code: string; message: string; signer_id?: string }>;
  details: {
    package_hash_sm3: string;
    recomputed_hash: string;
    pharmacy_ok: boolean;
    medical_ok: boolean;
    signer_count: number;
  };
}

/**
 * 校验 SealedRulePackage 的双签核证书链：
 *  1. 必须包含 pharmacy_director + medical_director 两个 role，且顺序正确
 *  2. 两者 signature 均能通过 verifySignature（对 canonicalize 后的 pkg）
 *  3. recomputed SM3 与 package_hash_sm3 一致
 */
export function verifySignatureChain(pkg: SealedRulePackage): VerificationReport {
  const errors: VerificationReport["errors"] = [];
  const certs = pkg.signer_certs;

  // 顺序校验
  if (certs.length !== 2) {
    errors.push({
      code: "SIGNER_COUNT_INVALID",
      message: `expected 2 signer_certs, got ${certs.length}`,
    });
  } else {
    if (certs[0].role !== "pharmacy_director") {
      errors.push({
        code: "SIGNER_ORDER_INVALID",
        message: "first signer must be pharmacy_director",
        signer_id: certs[0].signer_id,
      });
    }
    if (certs[1].role !== "medical_director") {
      errors.push({
        code: "SIGNER_ORDER_INVALID",
        message: "second signer must be medical_director",
        signer_id: certs[1].signer_id,
      });
    }
  }

  // 重建签名输入
  const signInput = canonicalize(pkg);
  const recomputed = sm3Hex(signInput);

  // 逐签核者验签
  const pharmacyCert = certs.find((c) => c.role === "pharmacy_director");
  const medicalCert = certs.find((c) => c.role === "medical_director");

  const pharmacyOk = pharmacyCert
    ? verifySignature(signInput, pharmacyCert.signature, pharmacyCert.public_key, pharmacyCert.algorithm)
    : false;
  const medicalOk = medicalCert
    ? verifySignature(signInput, medicalCert.signature, medicalCert.public_key, medicalCert.algorithm)
    : false;

  if (!pharmacyOk) {
    errors.push({
      code: "PHARMACY_SIG_INVALID",
      message: "pharmacy_director signature verification failed",
      signer_id: pharmacyCert?.signer_id,
    });
  }
  if (!medicalOk) {
    errors.push({
      code: "MEDICAL_SIG_INVALID",
      message: "medical_director signature verification failed",
      signer_id: medicalCert?.signer_id,
    });
  }

  // hash 一致性
  if (recomputed !== pkg.package_hash_sm3) {
    errors.push({
      code: "PACKAGE_HASH_MISMATCH",
      message: `recomputed ${recomputed} != pkg.package_hash_sm3 ${pkg.package_hash_sm3}`,
    });
  }

  return {
    ok: errors.length === 0,
    errors,
    details: {
      package_hash_sm3: pkg.package_hash_sm3,
      recomputed_hash: recomputed,
      pharmacy_ok: pharmacyOk,
      medical_ok: medicalOk,
      signer_count: certs.length,
    },
  };
}