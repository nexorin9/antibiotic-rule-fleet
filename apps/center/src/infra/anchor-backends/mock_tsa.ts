/**
 * antibiotic-rule-fleet · Mock TSA (Time-Stamp Authority) 锚定后端
 *
 * 设计要点：
 *  - 模拟「RFC 3161 Internet X.509 Time-Stamp Protocol」响应结构，
 *    但内容完全是本地生成（不依赖外部 TSA 服务）。
 *  - 真实 TSA 响应结构（简化）：
 *      PKIStatusInfo { status, statusString? }
 *      TimeStampToken { signedData (CMS), tstInfo { genTime, policy, nonce, messageImprint } }
 *  - 本 mock 把上述结构序列化为 JSON-LD-ish 形式，便于审计员解析 + 校验：
 *      {
 *        tsa_backend: "mock-tsa",
 *        policy_oid: "1.2.3.4.5.mock",
 *        message_imprint_algo: "sm3",
 *        message_imprint: <sm3(audit_root)>,
 *        gen_time: <ISO8601>,
 *        nonce: <16 bytes hex>,
 *        serial_number: <hex>,
 *        pki_status: "granted",
 *        signer_key_fingerprint: <sm3(pubkey)>,
 *        signature_sm3: <sm3(signed_payload)>,
 *      }
 *  - 用途：单元测试 / 离线环境 / 演示模式（不要求真实 TSA）；
 *    真实生产应使用 rfc3161_tsa.ts 调用真实 TSA（如 freetsa.org）。
 *  - 异常：
 *      - 缺 audit_root → InvalidTimestampRequestError
 *      - verifyMockTimestamp 时签名不匹配 → SignatureMismatchError
 *
 * 与锚定管线契约：
 *  - generateMockTimestamp({audit_root, source?}) → MockTsaToken
 *  - verifyMockTimestamp(token, expectedAuditRoot) → boolean
 *  - 后端名固定 "mock-tsa"，AnchorRegistry 选 backend 时区分
 */

import { createHash, randomBytes } from "node:crypto";
import { sm3Hex } from "../../domain/merkle.js";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class InvalidTimestampRequestError extends Error {
  public readonly field: string;
  constructor(field: string, msg?: string) {
    super(`invalid mock-tsa request: ${field}${msg ? ` (${msg})` : ""}`);
    this.name = "InvalidTimestampRequestError";
    this.field = field;
  }
}

export class SignatureMismatchError extends Error {
  public readonly tokenSerial: string;
  constructor(tokenSerial: string) {
    super(`mock-tsa token signature mismatch: serial=${tokenSerial}`);
    this.name = "SignatureMismatchError";
    this.tokenSerial = tokenSerial;
  }
}

// ---------------------------------------------------------------------------
// 数据结构
// ---------------------------------------------------------------------------

export interface MockTsaRequest {
  /** 三链合并 audit_root（64 hex） */
  audit_root: string;
  /** 来源描述（pkg_id / hospital_id 等），写入 token 的 source 字段 */
  source?: string;
  /** 可选覆盖时间戳（ISO8601）；缺省取 Date.now() */
  gen_time?: string;
  /** 可选 nonce（hex）；缺省随机 16 字节 */
  nonce?: string;
  /** 模拟 TSA 策略 OID（占位） */
  policy_oid?: string;
  /** 模拟 TSA 私钥指纹（占位 hex）；缺省 = 内置 mock signer fingerprint */
  signer_fingerprint?: string;
}

export interface MockTsaToken {
  /** 序列化 token（JSON 字符串）；AnchorRegistry 落库即存此字符串 */
  encoded: string;
  /** 解析后的对象 */
  decoded: MockTsaTokenPayload;
}

export interface MockTsaTokenPayload {
  /**
   * 后端标识：
   *  - "mock-tsa" = 本地生成
   *  - "rfc3161-tsa" = 真实 TSA 服务（或其降级）
   * verifyMockTimestamp 接受两者以保证上层统一校验。
   */
  tsa_backend: "mock-tsa" | "rfc3161-tsa";
  policy_oid: string;
  message_imprint_algo: "sm3";
  message_imprint: string;
  gen_time: string;
  nonce: string;
  serial_number: string;
  pki_status: "granted" | "rejected";
  source: string | null;
  audit_root: string;
  signer_key_fingerprint: string;
  signed_payload: string;
  signature_sm3: string;
  /** RFC 3161 专属：是否因服务不可达降级到 mock */
  fallback?: boolean;
  fallback_reason?: string | null;
  /** RFC 3161 专属：尝试的 TSA URL */
  tsa_url?: string | null;
}

// ---------------------------------------------------------------------------
// 内置常量
// ---------------------------------------------------------------------------

/** 内置 mock signer 指纹（占位 SM3 hex；测试可覆盖） */
export const MOCK_TSA_SIGNER_FINGERPRINT = sm3Hex("antibiotic-rule-fleet/mock-tsa/v1");
export const MOCK_TSA_POLICY_OID = "1.3.6.1.4.1.99999.1.mock";

// ---------------------------------------------------------------------------
// 生成
// ---------------------------------------------------------------------------

/**
 * 生成 mock TSA 时间戳 token。
 *  - message_imprint = SM3(audit_root)（与三链审计 SM3 一致）
 *  - signed_payload = canonical JSON（policy_oid + message_imprint + gen_time + nonce + serial + audit_root + source）
 *  - signature_sm3 = SM3(signed_payload)（mock 签名；真实场景为 CMS 签名）
 */
export function generateMockTimestamp(req: MockTsaRequest): MockTsaToken {
  if (!req.audit_root || !/^[0-9a-fA-F]{64}$/.test(req.audit_root)) {
    throw new InvalidTimestampRequestError("audit_root", "expected 64 hex chars");
  }

  const genTime = req.gen_time ?? new Date().toISOString();
  const nonce = req.nonce ?? randomBytes(16).toString("hex");
  const policyOid = req.policy_oid ?? MOCK_TSA_POLICY_OID;
  const signerFp = req.signer_fingerprint ?? MOCK_TSA_SIGNER_FINGERPRINT;
  const serial = randomSerial();
  const auditRoot = req.audit_root.toLowerCase();
  const messageImprint = sm3Hex(auditRoot).toLowerCase();
  const source = req.source ?? null;

  // 规范化字段顺序，避免 verify 时签名漂移
  const signedPayload = canonicalJson({
    policy_oid: policyOid,
    message_imprint: messageImprint,
    gen_time: genTime,
    nonce,
    serial_number: serial,
    audit_root: auditRoot,
    source,
    signer_key_fingerprint: signerFp,
  });

  const signature = sm3Hex(signedPayload);

  const payload: MockTsaTokenPayload = {
    tsa_backend: "mock-tsa",
    policy_oid: policyOid,
    message_imprint_algo: "sm3",
    message_imprint: messageImprint,
    gen_time: genTime,
    nonce,
    serial_number: serial,
    pki_status: "granted",
    source,
    audit_root: auditRoot,
    signer_key_fingerprint: signerFp,
    signed_payload: signedPayload,
    signature_sm3: signature,
  };

  return {
    encoded: JSON.stringify(payload),
    decoded: payload,
  };
}

// ---------------------------------------------------------------------------
// 验证
// ---------------------------------------------------------------------------

/**
 * 验证 mock TSA token 完整性：
 *  1. signed_payload 重新计算 → 与 signature_sm3 对比
 *  2. audit_root 与 expected 一致
 *  3. pki_status == "granted"
 * 失败返回 false（不抛错，便于上层 log 后降级）。
 */
export function verifyMockTimestamp(token: MockTsaToken | string, expectedAuditRoot?: string): boolean {
  const decoded = typeof token === "string" ? safeParse(token) : token.decoded;
  if (!decoded) return false;
  // 接受 mock-tsa 与 rfc3161-tsa 两种后端的 token；
  // 上层若要区分请读 receipt.backend。
  if (decoded.tsa_backend !== "mock-tsa" && decoded.tsa_backend !== "rfc3161-tsa") return false;
  if (decoded.pki_status !== "granted") return false;

  const recomputedSignedPayload = canonicalJson({
    policy_oid: decoded.policy_oid,
    message_imprint: decoded.message_imprint,
    gen_time: decoded.gen_time,
    nonce: decoded.nonce,
    serial_number: decoded.serial_number,
    audit_root: decoded.audit_root,
    source: decoded.source,
    signer_key_fingerprint: decoded.signer_key_fingerprint,
  });

  const recomputedSig = sm3Hex(recomputedSignedPayload);
  if (recomputedSig.toLowerCase() !== decoded.signature_sm3.toLowerCase()) return false;

  if (expectedAuditRoot && decoded.audit_root !== expectedAuditRoot.toLowerCase()) return false;

  // message_imprint 必须等于 SM3(audit_root)
  const expectedImprint = sm3Hex(decoded.audit_root);
  if (decoded.message_imprint !== expectedImprint) return false;

  return true;
}

/** 严格版：失败抛 SignatureMismatchError（用于需要明确错误的场景） */
export function assertMockTimestampValid(token: MockTsaToken | string, expectedAuditRoot?: string): MockTsaTokenPayload {
  if (!verifyMockTimestamp(token, expectedAuditRoot)) {
    const decoded = typeof token === "string" ? safeParse(token) : token.decoded;
    throw new SignatureMismatchError(decoded?.serial_number ?? "<unknown>");
  }
  return typeof token === "string" ? (safeParse(token) as MockTsaTokenPayload) : token.decoded;
}

// ---------------------------------------------------------------------------
// 内部
// ---------------------------------------------------------------------------

function randomSerial(): string {
  return randomBytes(8).toString("hex");
}

function safeParse(s: string): MockTsaTokenPayload | null {
  try {
    return JSON.parse(s) as MockTsaTokenPayload;
  } catch {
    return null;
  }
}

/**
 * 规范化 JSON：键按字典序排序，值稳定序列化（避免 {a:1,b:2} 与 {b:2,a:1} 漂移）。
 * 与现有 chain.ts 的 canonicalize 思路一致（独立实现以避免循环依赖）。
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(obj).sort()) {
    sorted[k] = canonicalize(obj[k]);
  }
  return sorted;
}