/**
 * antibiotic-rule-fleet · RFC 3161 TSA 锚定后端（占位 HTTP 客户端）
 *
 * 设计要点：
 *  - 真实 RFC 3161 协议基于 ASN.1 DER + HTTP POST 到 TSA endpoint；
 *    本模块作为「占位 HTTP 客户端」封装请求/响应结构 + SM3 message imprint，
 *    让上层 AnchorRegistry 可在 mock-tsa 与真实 TSA 之间平滑切换。
 *  - 请求结构：
 *      POST {tsa_url}
 *      Content-Type: application/timestamp-query
 *      Body (ASN.1 DER, simplified here as JSON):
 *        { algo: "sm3", message_imprint: <SM3(audit_root)>, nonce, policy_oid? }
 *  - 响应（简化 JSON 形态，与 mock-tsa 对齐）：
 *      { pki_status, gen_time, nonce, message_imprint, signature_b64, tsa_cert_fingerprint }
 *  - 失败降级：fetch 失败 / 非 2xx / 响应解析失败 → 调用 mock_tsa.generateMockTimestamp() 生成 fallback token。
 *    降级行为在 receipt 上打 fallback=true，让审计员区分真实 / 模拟锚定。
 *  - 实现：原生 fetch（Node ≥18）。
 *  - 异常：
 *      - TsaResponseError（响应非 2xx）
 *      - TsaParseError（响应解析失败）
 *      - 降级时返回的 receipt.backend 仍是 "rfc3161-tsa"，但带 fallback=true 标记
 *
 * 与锚定管线契约：
 *  - AnchorRegistry 调用 postTsaRequest({audit_root, tsa_url, ...})
 *  - 返回值兼容 mock-tsa 的 MockTsaToken 形状，便于统一 verify
 *  - 失败 → 返回降级 token（fallback=true）而不是抛错，由上层决定是否告警
 */

import { sm3Hex } from "../../domain/merkle.js";
import { generateMockTimestamp, type MockTsaToken } from "./mock_tsa.js";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class TsaResponseError extends Error {
  public readonly url: string;
  public readonly status: number;
  constructor(url: string, status: number) {
    super(`rfc3161-tsa responded ${status} on ${url}`);
    this.name = "TsaResponseError";
    this.url = url;
    this.status = status;
  }
}

export class TsaParseError extends Error {
  public readonly url: string;
  public readonly reason: string;
  constructor(url: string, reason: string) {
    super(`rfc3161-tsa response parse failed from ${url}: ${reason}`);
    this.name = "TsaParseError";
    this.url = url;
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------
// 数据结构
// ---------------------------------------------------------------------------

export interface Rfc3161TsaRequest {
  /** 三链合并 audit_root（64 hex） */
  audit_root: string;
  /** 真实 TSA 服务地址（如 https://freetsa.org/tsr） */
  tsa_url: string;
  /** 来源描述（pkg_id 等） */
  source?: string;
  /** 策略 OID（占位） */
  policy_oid?: string;
  /** fetch 超时（ms）；缺省 5000 */
  timeout_ms?: number;
  /** 失败时是否允许降级到 mock-tsa；缺省 true */
  fallback_to_mock?: boolean;
}

export interface Rfc3161TsaResponse {
  /** 原始 fetch 响应（JSON 体） */
  raw: unknown;
  /** HTTP 状态码 */
  status: number;
  /** 与 mock-tsa 形状兼容的 token */
  token: MockTsaToken;
  /** 是否降级到 mock-tsa */
  fallback: boolean;
  /** 降级原因（如 "http-503", "parse-failure", "timeout"） */
  fallback_reason: string | null;
}

/** 请求体（简化 JSON 形态，便于占位 HTTP 实现） */
export interface Rfc3161QueryBody {
  algo: "sm3";
  message_imprint: string;
  nonce: string;
  policy_oid: string | null;
  audit_root: string;
}

/** 响应体（简化） */
export interface Rfc3161ResponseBody {
  pki_status: "granted" | "rejected";
  gen_time: string;
  nonce: string;
  message_imprint: string;
  signature_b64: string;
  tsa_cert_fingerprint: string;
  policy_oid: string | null;
}

// ---------------------------------------------------------------------------
// 主要入口
// ---------------------------------------------------------------------------

/**
 * POST 到真实 TSA 服务；失败时降级到 mock-tsa（默认开启）。
 * 返回值中 token 形状与 mock-tsa 完全一致（含 audit_root / signed_payload / signature_sm3），
 * AnchorRegistry 落库时直接 JSON.stringify(token.encoded)。
 *
 * 若 fallback_to_mock=false 且请求失败，则抛 TsaResponseError / TsaParseError，由上层处理。
 */
export async function postTsaRequest(req: Rfc3161TsaRequest): Promise<Rfc3161TsaResponse> {
  if (!req.audit_root || !/^[0-9a-fA-F]{64}$/.test(req.audit_root)) {
    throw new Error("rfc3161-tsa: invalid audit_root (expected 64 hex)");
  }
  if (!req.tsa_url || !/^https?:\/\//.test(req.tsa_url)) {
    throw new Error("rfc3161-tsa: invalid tsa_url (expected http(s)://...)");
  }

  const timeoutMs = req.timeout_ms ?? 5000;
  const fallback = req.fallback_to_mock ?? true;
  const auditRoot = req.audit_root.toLowerCase();
  const messageImprint = sm3Hex(auditRoot).toLowerCase();
  const nonce = randomNonce();

  const body: Rfc3161QueryBody = {
    algo: "sm3",
    message_imprint: messageImprint,
    nonce,
    policy_oid: req.policy_oid ?? null,
    audit_root: auditRoot,
  };

  let raw: unknown = null;
  let status = 0;
  let reason: string | null = null;

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let resp: Response;
    try {
      resp = await fetch(req.tsa_url, {
        method: "POST",
        headers: { "Content-Type": "application/timestamp-query" },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    status = resp.status;
    const text = await resp.text();
    try {
      raw = text ? JSON.parse(text) : null;
    } catch {
      raw = text;
    }

    if (!resp.ok) {
      reason = `http-${resp.status}`;
      throw new TsaResponseError(req.tsa_url, resp.status);
    }

    const parsed = parseResponse(raw, req.tsa_url);
    const token = buildMockCompatibleToken(parsed, auditRoot, req.source ?? null);
    return { raw, status, token, fallback: false, fallback_reason: null };
  } catch (e) {
    if (!fallback) {
      if (e instanceof TsaResponseError) throw e;
      throw new TsaResponseError(req.tsa_url, status || 0);
    }
    const fallbackReason = reason ?? classifyError(e);
    const mockToken = generateMockTimestamp({
      audit_root: auditRoot,
      source: req.source,
      nonce,
      policy_oid: req.policy_oid,
    });
    // 在 mock token 上标记 fallback，便于审计员识别
    const payload = {
      ...mockToken.decoded,
      fallback: true,
      fallback_reason: fallbackReason,
      tsa_url_attempted: req.tsa_url,
    };
    return {
      raw,
      status,
      token: { encoded: JSON.stringify(payload), decoded: payload as typeof mockToken.decoded & { fallback: boolean; fallback_reason: string } },
      fallback: true,
      fallback_reason: fallbackReason,
    };
  }
}

// ---------------------------------------------------------------------------
// 解析与构造
// ---------------------------------------------------------------------------

function parseResponse(raw: unknown, url: string): Rfc3161ResponseBody {
  if (!raw || typeof raw !== "object") {
    throw new TsaParseError(url, "response not a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const required = ["pki_status", "gen_time", "nonce", "message_imprint", "signature_b64", "tsa_cert_fingerprint"] as const;
  for (const k of required) {
    if (!(k in obj)) {
      throw new TsaParseError(url, `missing field: ${k}`);
    }
  }
  if (obj.pki_status !== "granted" && obj.pki_status !== "rejected") {
    throw new TsaParseError(url, `invalid pki_status: ${obj.pki_status}`);
  }
  return obj as unknown as Rfc3161ResponseBody;
}

/**
 * 把真实 TSA 响应包装成与 mock-tsa 形状兼容的 token：
 *  - signed_payload = canonicalJson({...响应字段 + audit_root + source})
 *  - signature_sm3 = SM3(signed_payload)（占位；真实场景为 CMS 验签）
 *  - message_imprint / audit_root / gen_time / nonce 透传
 *
 * 这样 verifyMockTimestamp(token) 可在不分支的情况下工作。
 */
function buildMockCompatibleToken(resp: Rfc3161ResponseBody, auditRoot: string, source: string | null) {
  // 复用 mock-tsa 的 canonicalJson 思路（独立实现避免循环 import 时拖入 mock_tsa.ts 的依赖）
  const signedPayload = canonicalJson({
    audit_root: auditRoot,
    message_imprint: resp.message_imprint,
    nonce: resp.nonce,
    gen_time: resp.gen_time,
    pki_status: resp.pki_status,
    signature_b64: resp.signature_b64,
    tsa_cert_fingerprint: resp.tsa_cert_fingerprint,
    policy_oid: resp.policy_oid,
    source,
  });
  const sig = sm3Hex(signedPayload);

  const decoded = {
    tsa_backend: "rfc3161-tsa" as const,
    policy_oid: resp.policy_oid ?? "",
    message_imprint_algo: "sm3" as const,
    message_imprint: resp.message_imprint.toLowerCase(),
    gen_time: resp.gen_time,
    nonce: resp.nonce,
    serial_number: resp.signature_b64.slice(0, 16),
    pki_status: resp.pki_status,
    source,
    audit_root: auditRoot,
    signer_key_fingerprint: resp.tsa_cert_fingerprint,
    signed_payload: signedPayload,
    signature_sm3: sig,
    fallback: false,
    fallback_reason: null as string | null,
    tsa_url: null as string | null,
  };

  return { encoded: JSON.stringify(decoded), decoded };
}

// ---------------------------------------------------------------------------
// 内部
// ---------------------------------------------------------------------------

function randomNonce(): string {
  // 16 bytes hex
  const arr = new Uint8Array(16);
  for (let i = 0; i < 16; i++) arr[i] = Math.floor(Math.random() * 256);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function classifyError(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === "AbortError") return "timeout";
    if (e instanceof TsaParseError) return "parse-failure";
    if (e instanceof TsaResponseError) return `http-${e.status}`;
    // Node 原生 fetch 在 ECONNREFUSED / DNS / 不可达端口下抛 TypeError("fetch failed")
    // 或 FetchError，需在 message 中识别
    const msg = (e.message || "").toLowerCase();
    if (msg.includes("fetch failed") || msg.includes("enotfound") || msg.includes("econnrefused")) {
      return "network-error";
    }
    if (msg.includes("invalid url")) return "invalid-url";
    return e.message.slice(0, 64);
  }
  return "unknown-error";
}

function canonicalJson(value: unknown): string {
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