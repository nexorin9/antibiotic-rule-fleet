/**
 * antibiotic-rule-fleet · 设备证书校验器（Task #19 · M2）
 *
 * 设计要点：
 *  - 客户端证书校验三件套：
 *      (a) 格式合法（PEM 解析 + 字段非空）
 *      (b) 签名合法（issuer 公钥验签 SM3 digest）
 *      (c) 有效期合法（not_before <= now <= not_after）
 *      (d) 状态合法（state == "active" 且不在吊销名单）
 *      (e) 指纹白名单（白名单内医院才允许接入）
 *  - 白名单：来自 config/member_hospitals.json 的 hospital_id 集合；或显式传入
 *  - 错误分类：CertValidationError + CertErrorCode；调用方可按 code 决定是否 mTLS 拒绝
 *  - 测试不依赖 fs / 网络；in-memory 输入即可
 *
 * 与 device-cert.ts 关系：
 *  - device-cert.ts 签发 → cert-validator.ts 校验 → cert-monitor.ts 监控有效期
 */

import { sm3 } from "sm-crypto";
import { secp256r1 } from "@noble/curves/p256";
import {
  assertDeviceCertificate,
  parsePem,
  type DeviceCertificate,
} from "../infra/device-cert.js";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export type CertErrorCode =
  | "PEM_PARSE_FAILED"
  | "CERT_FORMAT_INVALID"
  | "CERT_EXPIRED"
  | "CERT_NOT_YET_VALID"
  | "CERT_REVOKED"
  | "CERT_NOT_ACTIVE"
  | "CERT_SIGNATURE_INVALID"
  | "CERT_FP_NOT_WHITELISTED"
  | "CERT_ISSUER_MISMATCH"
  | "VALIDATION_OK";

export class CertValidationError extends Error {
  public readonly code: CertErrorCode;
  constructor(message: string, code: CertErrorCode) {
    super(message);
    this.name = "CertValidationError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// 校验结果
// ---------------------------------------------------------------------------

export interface ValidationOk {
  ok: true;
  cert: DeviceCertificate;
}

export interface ValidationFail {
  ok: false;
  code: CertErrorCode;
  reason: string;
}

export type ValidationResult = ValidationOk | ValidationFail;

// ---------------------------------------------------------------------------
// 配置 / 上下文
// ---------------------------------------------------------------------------

export interface ValidatorContext {
  /** CA 公钥 hex（用于签名验证） */
  issuerPublicKeyHex: string;
  /** 允许接入的医院 ID 白名单（不传则不校验白名单） */
  whitelistHospitalIds?: Set<string> | string[];
  /** 当前时间（便于测试注入；不传则 Date.now()） */
  now?: () => Date;
}

// ---------------------------------------------------------------------------
// 签名验证（issuer 公钥 + SM3）
// ---------------------------------------------------------------------------

/**
 * 验证证书签名：使用 issuer 公钥对 SM3(cert_no_signature_payload) 验签。
 * 通过则返回 true；否则 false。
 */
export function verifySignature(cert: DeviceCertificate, issuerPublicKeyHex: string): boolean {
  if (!issuerPublicKeyHex || issuerPublicKeyHex.length < 2) return false;
  const { signature, ...payload } = cert;
  if (typeof signature !== "string" || !signature.startsWith("secp256r1sm3:")) {
    return false;
  }
  const sigHex = signature.slice("secp256r1sm3:".length);
  try {
    const digest = sm3(JSON.stringify(payload));
    const sigBytes = new Uint8Array(Buffer.from(sigHex, "hex"));
    const msgBytes = new Uint8Array(Buffer.from(digest, "hex"));
    const pubKeyBytes = new Uint8Array(Buffer.from(issuerPublicKeyHex, "hex"));
    return secp256r1.verify(sigBytes, msgBytes, pubKeyBytes);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 主入口：校验 PEM 客户端证书
// ---------------------------------------------------------------------------

/**
 * 校验客户端证书 PEM。返回 ValidationResult；不抛（便于上层路由决策）。
 *
 * 校验顺序（任一失败即终止）：
 *  1. PEM 解析（PEM_PARSE_FAILED）
 *  2. 格式字段（CERT_FORMAT_INVALID）
 *  3. 有效期（CERT_EXPIRED / CERT_NOT_YET_VALID）
 *  4. 状态（CERT_NOT_ACTIVE / CERT_REVOKED）
 *  5. 签名（CERT_SIGNATURE_INVALID）
 *  6. 白名单（CERT_FP_NOT_WHITELISTED）
 */
export function validateClientCert(pem: string, ctx: ValidatorContext): ValidationResult {
  const nowFn = ctx.now ?? (() => new Date());

  // 1. PEM 解析
  let cert: DeviceCertificate;
  try {
    cert = parsePem(pem);
  } catch (e) {
    return {
      ok: false,
      code: "PEM_PARSE_FAILED",
      reason: e instanceof Error ? e.message : String(e),
    };
  }

  // 2. 字段格式（parsePem 已做；这里再 assert 一次防止外部绕过）
  try {
    assertDeviceCertificate(cert);
  } catch (e) {
    return {
      ok: false,
      code: "CERT_FORMAT_INVALID",
      reason: e instanceof Error ? e.message : String(e),
    };
  }

  // 3. 有效期
  const now = nowFn();
  const notBefore = new Date(cert.not_before);
  const notAfter = new Date(cert.not_after);
  if (now < notBefore) {
    return {
      ok: false,
      code: "CERT_NOT_YET_VALID",
      reason: `now=${now.toISOString()} < not_before=${cert.not_before}`,
    };
  }
  if (now > notAfter) {
    return {
      ok: false,
      code: "CERT_EXPIRED",
      reason: `now=${now.toISOString()} > not_after=${cert.not_after}`,
    };
  }

  // 4. 状态
  if (cert.state === "revoked") {
    return {
      ok: false,
      code: "CERT_REVOKED",
      reason: cert.revoked_reason ?? "no reason provided",
    };
  }
  if (cert.state !== "active") {
    return {
      ok: false,
      code: "CERT_NOT_ACTIVE",
      reason: `state=${cert.state}`,
    };
  }

  // 5. 签名
  if (!verifySignature(cert, ctx.issuerPublicKeyHex)) {
    return {
      ok: false,
      code: "CERT_SIGNATURE_INVALID",
      reason: "signature verification failed against issuer pubkey",
    };
  }

  // 6. 白名单
  if (ctx.whitelistHospitalIds) {
    const wl =
      ctx.whitelistHospitalIds instanceof Set
        ? ctx.whitelistHospitalIds
        : new Set(ctx.whitelistHospitalIds);
    if (!wl.has(cert.hospital_id)) {
      return {
        ok: false,
        code: "CERT_FP_NOT_WHITELISTED",
        reason: `hospital_id=${cert.hospital_id} not in whitelist`,
      };
    }
  }

  return { ok: true, cert };
}

// ---------------------------------------------------------------------------
// 便捷封装：抛错版本（路由层直接 try/catch）
// ---------------------------------------------------------------------------

/**
 * 校验客户端证书；失败抛 CertValidationError。成功返回 cert。
 */
export function assertValidClientCert(pem: string, ctx: ValidatorContext): DeviceCertificate {
  const r = validateClientCert(pem, ctx);
  if (!r.ok) {
    throw new CertValidationError(r.reason, r.code);
  }
  return r.cert;
}

// ---------------------------------------------------------------------------
// 指纹一致性检查（防止签发的公钥与指纹不匹配）
// ---------------------------------------------------------------------------

/**
 * 校验证书中的 subject_pubkey_fp 是否等于 SM3(public_key_hex)。
 * 仅用于本地一致性自检；不在主校验链路里（防止误判）。
 */
export function checkFingerprintIntegrity(cert: DeviceCertificate): boolean {
  const expected = `sm3:${sm3(Buffer.from(cert.public_key_hex, "utf8"))}`;
  return expected === cert.subject_pubkey_fp;
}