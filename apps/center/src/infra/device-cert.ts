/**
 * antibiotic-rule-fleet · 设备证书签发器（Task #19 · M2）
 *
 * 设计要点：
 *  - 每家成员医院 agent 在首次注册时由中心签发一张 SM2 设备证书（dev 环境 mock 实现）
 *  - 证书包含：医院 ID、公钥指纹、有效期（默认 365 天）、SM2 公钥（subjectPublicKeyInfo 占位）
 *  - 真实生产应使用真实 CA（如 CFCA / SM2 国密证书链）；本实现提供 SM2 公钥 → SM3 指纹 →
 *    证书签发 → PEM 序列化 → 落盘的完整流程；签名算法在 dev/test 走 fallback（@noble/curves
 *    secp256r1 ECDSA + SM3），生产可替换为 SM2 私钥签发
 *  - 私钥 mock：generateKeyPairHex() 在内存生成；不强制依赖外部 HSM
 *  - 持久化：签发的证书注册到 certRegistry（in-memory + 可选落盘到 data/device_certs.json）
 *  - 状态：active / revoked / expired
 *  - 关联：
 *      - cert-validator.ts  校验客户端证书
 *      - cert-monitor.ts    到期前 7 天告警
 *      - docker-compose.yml 挂载 certificates 目录到 mosquitto（实现 mTLS）
 *
 * PEM 格式（简化 X.509 子集，dev mock）：
 *   -----BEGIN ARF DEVICE CERT-----
 *   {
 *     "version": "arf-device-cert-v1",
 *     "hospital_id": "H001",
 *     "subject_pubkey_fp": "sm3:abcdef...",
 *     "issuer": "arf-center-ca",
 *     "issued_at": "2026-06-29T10:00:00Z",
 *     "not_before": "2026-06-29T10:00:00Z",
 *     "not_after": "2027-06-29T10:00:00Z",
 *     "public_key_hex": "04ab...",
 *     "signature": "sm2sig:abcdef...",
 *     "state": "active"
 *   }
 *   -----END ARF DEVICE CERT-----
 */

import { randomUUID } from "node:crypto";
import { sm3 } from "sm-crypto";
import { secp256r1 } from "@noble/curves/p256";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class DeviceCertError extends Error {
  public readonly code: string;
  constructor(message: string, code = "DEVICE_CERT_ERROR") {
    super(message);
    this.name = "DeviceCertError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// 类型与常量
// ---------------------------------------------------------------------------

export interface DeviceCertificate {
  /** 证书格式版本（dev 占位） */
  version: "arf-device-cert-v1";
  /** 证书唯一 ID（UUID v4） */
  cert_id: string;
  /** 成员医院 ID */
  hospital_id: string;
  /** 公钥 SM3 指纹（带 sm3: 前缀） */
  subject_pubkey_fp: string;
  /** 签发者标识 */
  issuer: string;
  /** 签发时间（ISO） */
  issued_at: string;
  /** 生效时间（ISO） */
  not_before: string;
  /** 失效时间（ISO） */
  not_after: string;
  /** SM2 公钥（hex，dev 简化为 secp256r1 曲线；生产可换 true SM2） */
  public_key_hex: string;
  /** 签名（dev: secp256r1 ECDSA over SM3(without DER)；生产：SM2 withSM3） */
  signature: string;
  /** 状态 */
  state: "active" | "revoked" | "expired";
  /** 可选：吊销原因 */
  revoked_reason?: string;
  /** 可选：吊销时间 */
  revoked_at?: string;
}

export interface IssueDeviceCertOptions {
  /** 证书有效期天数（默认 365） */
  validityDays?: number;
  /** 外部传入的公钥 hex（不传则自动生成密钥对） */
  publicKeyHex?: string;
  /** 外部传入的私钥 hex（用于签发；不传则自动生成） */
  issuerPrivateKeyHex?: string;
  /** 外部传入的 CA 公钥 hex（用于指纹） */
  issuerPublicKeyHex?: string;
  /** 证书输出目录（持久化；默认 ./data/device_certs） */
  outputDir?: string;
  /** 是否持久化（默认 false；测试中关闭） */
  persist?: boolean;
}

export interface IssueDeviceCertResult {
  cert: DeviceCertificate;
  /** 私钥 hex（用于 agent 端；只在本次签发生成时返回） */
  privateKeyHex?: string;
  /** PEM 字符串 */
  pem: string;
  /** 证书路径（persist=true 时） */
  path?: string;
}

/** CA 默认有效期 */
export const DEFAULT_VALIDITY_DAYS = 365;
/** 默认 issuer 标识 */
export const DEFAULT_ISSUER = "arf-center-ca";
/** 证书 PEM 标记 */
export const PEM_BEGIN = "-----BEGIN ARF DEVICE CERT-----";
export const PEM_END = "-----END ARF DEVICE CERT-----";

// ---------------------------------------------------------------------------
// 内存注册表（dev/test 用）
// ---------------------------------------------------------------------------

class DeviceCertRegistry {
  private readonly certs = new Map<string, DeviceCertificate>();

  register(cert: DeviceCertificate): void {
    this.certs.set(cert.cert_id, cert);
  }

  getById(certId: string): DeviceCertificate | undefined {
    return this.certs.get(certId);
  }

  listByHospital(hospitalId: string): DeviceCertificate[] {
    return Array.from(this.certs.values()).filter((c) => c.hospital_id === hospitalId);
  }

  listAll(): DeviceCertificate[] {
    return Array.from(this.certs.values());
  }

  revoke(certId: string, reason: string): DeviceCertificate | undefined {
    const cert = this.certs.get(certId);
    if (!cert) return undefined;
    const updated: DeviceCertificate = {
      ...cert,
      state: "revoked",
      revoked_reason: reason,
      revoked_at: new Date().toISOString(),
    };
    this.certs.set(certId, updated);
    return updated;
  }

  size(): number {
    return this.certs.size;
  }
}

const registry = new DeviceCertRegistry();

/** 测试使用：重置注册表 */
export function resetRegistryForTest(): void {
  (registry as unknown as { certs: Map<string, DeviceCertificate> }).certs.clear();
}

/** 测试 / monitor 使用：获取注册表快照 */
export function getRegistry(): DeviceCertRegistry {
  return registry;
}

// ---------------------------------------------------------------------------
// 证书签发
// ---------------------------------------------------------------------------

/**
 * 为成员医院签发 SM2 设备证书（dev mock 实现）。
 * @param hospitalId  成员医院 ID（H001 / H002 ...）
 * @param pubKey      公钥 hex（可选；不传则自动生成）
 * @param opts        签发选项
 */
export function issueDeviceCert(
  hospitalId: string,
  pubKey: string | undefined,
  opts: IssueDeviceCertOptions = {}
): IssueDeviceCertResult {
  if (!hospitalId || typeof hospitalId !== "string") {
    throw new DeviceCertError("invalid hospitalId", "INVALID_HOSPITAL_ID");
  }

  // 1. 准备密钥对
  let publicKeyHex = (pubKey ?? opts.publicKeyHex ?? "").trim();
  let privateKeyHex: string | undefined;
  let issuerPrivKeyHex = opts.issuerPrivateKeyHex;

  if (!publicKeyHex || publicKeyHex.length < 2) {
    // dev mock：自动生成 secp256r1 密钥对
    const sk = secp256r1.utils.randomSecretKey();
    const pk = secp256r1.getPublicKey(sk, true); // compressed
    publicKeyHex = Buffer.from(pk).toString("hex");
    privateKeyHex = Buffer.from(sk).toString("hex");
    if (!issuerPrivKeyHex) {
      // issuer 私钥也自动生成；并通过 PEM 之外的 side-channel 返回（仅 dev 用）
      issuerPrivKeyHex = privateKeyHex;
    }
  } else if (!issuerPrivKeyHex) {
    // 用户传入公钥但未传 issuer 私钥 → 自动生成
    const sk = secp256r1.utils.randomSecretKey();
    issuerPrivKeyHex = Buffer.from(sk).toString("hex");
  }

  if (!publicKeyHex || publicKeyHex.length < 2) {
    throw new DeviceCertError("public key derivation failed", "PUBKEY_DERIVE_FAILED");
  }

  // 2. 计算公钥指纹（SM3）
  const pubKeyFpRaw = sm3(Buffer.from(publicKeyHex, "utf8"));
  const subjectPubkeyFp = `sm3:${pubKeyFpRaw}`;

  // 3. 计算有效期
  const now = new Date();
  const validityDays = opts.validityDays ?? DEFAULT_VALIDITY_DAYS;
  const notBefore = now;
  const notAfter = new Date(now.getTime() + validityDays * 24 * 3600 * 1000);

  // 4. 构造待签名 payload（不含 signature）
  const draftPayload = {
    version: "arf-device-cert-v1" as const,
    cert_id: randomUUID(),
    hospital_id: hospitalId,
    subject_pubkey_fp: subjectPubkeyFp,
    issuer: DEFAULT_ISSUER,
    issued_at: now.toISOString(),
    not_before: notBefore.toISOString(),
    not_after: notAfter.toISOString(),
    public_key_hex: publicKeyHex,
    state: "active" as const,
  };

  // 5. 签名：dev 用 secp256r1 ECDSA over SM3(JSON.stringify(payload))
  const sigPayload = JSON.stringify(draftPayload);
  const sigDigest = sm3(sigPayload);
  const sig = secp256r1.sign(Buffer.from(sigDigest, "hex"), issuerPrivKeyHex);
  const sigHex = Buffer.from(sig.toBytes()).toString("hex");
  const signature = `secp256r1sm3:${sigHex}`;

  const cert: DeviceCertificate = { ...draftPayload, signature };

  // 6. 注册到内存表
  registry.register(cert);

  // 7. 序列化 PEM
  const pem = serializePem(cert);

  // 8. 可选：持久化到磁盘（生产 / dev 启动加载）
  let path: string | undefined;
  if (opts.persist) {
    const dir = opts.outputDir ?? join(process.cwd(), "data", "device_certs");
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    path = join(dir, `${cert.cert_id}.pem`);
    writeFileSync(path, pem, "utf8");
  }

  return { cert, privateKeyHex, pem, path };
}

// ---------------------------------------------------------------------------
// PEM 序列化 / 反序列化
// ---------------------------------------------------------------------------

/**
 * 将 DeviceCertificate 序列化为 PEM 字符串。
 * PEM 体使用 base64(JSON.stringify(cert))，便于人读与跨进程传输。
 */
export function serializePem(cert: DeviceCertificate): string {
  const json = JSON.stringify(cert);
  const b64 = Buffer.from(json, "utf8").toString("base64");
  // PEM 行宽 64 字符（标准 X.509 风格）
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return [PEM_BEGIN, ...lines, PEM_END].join("\n");
}

/**
 * 从 PEM 字符串解析回 DeviceCertificate。
 * 解析失败抛出 DeviceCertError。
 */
export function parsePem(pem: string): DeviceCertificate {
  if (typeof pem !== "string" || !pem.trim()) {
    throw new DeviceCertError("empty PEM input", "PEM_EMPTY");
  }
  const trimmed = pem.trim();
  if (!trimmed.startsWith(PEM_BEGIN) || !trimmed.endsWith(PEM_END)) {
    throw new DeviceCertError("PEM markers missing", "PEM_MARKER_MISSING");
  }
  const body = trimmed
    .slice(PEM_BEGIN.length, trimmed.length - PEM_END.length)
    .replace(/\s+/g, "");
  let json: string;
  try {
    json = Buffer.from(body, "base64").toString("utf8");
  } catch {
    throw new DeviceCertError("PEM body base64 decode failed", "PEM_B64_DECODE_FAILED");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new DeviceCertError("PEM body JSON parse failed", "PEM_JSON_PARSE_FAILED");
  }
  return assertDeviceCertificate(parsed);
}

/**
 * 类型守卫：检查对象是否为合法 DeviceCertificate。
 */
export function assertDeviceCertificate(obj: unknown): DeviceCertificate {
  if (!obj || typeof obj !== "object") {
    throw new DeviceCertError("cert object is not an object", "CERT_NOT_OBJECT");
  }
  const c = obj as Partial<DeviceCertificate>;
  const required = [
    "version",
    "cert_id",
    "hospital_id",
    "subject_pubkey_fp",
    "issuer",
    "issued_at",
    "not_before",
    "not_after",
    "public_key_hex",
    "signature",
    "state",
  ];
  for (const f of required) {
    if (!(f in c) || c[f as keyof DeviceCertificate] === undefined) {
      throw new DeviceCertError(`cert missing field: ${f}`, "CERT_FIELD_MISSING");
    }
  }
  if (c.version !== "arf-device-cert-v1") {
    throw new DeviceCertError(`unsupported cert version: ${c.version}`, "CERT_VERSION_UNSUPPORTED");
  }
  if (!["active", "revoked", "expired"].includes(c.state as string)) {
    throw new DeviceCertError(`invalid cert state: ${c.state}`, "CERT_STATE_INVALID");
  }
  if (typeof c.subject_pubkey_fp !== "string" || !c.subject_pubkey_fp.startsWith("sm3:")) {
    throw new DeviceCertError("subject_pubkey_fp missing sm3: prefix", "CERT_FP_INVALID");
  }
  return c as DeviceCertificate;
}

// ---------------------------------------------------------------------------
// 加载器（dev 启动时从 data/device_certs/*.pem 加载回内存）
// ---------------------------------------------------------------------------

/**
 * 从指定目录加载所有 .pem 证书到注册表。
 * 加载失败仅记录 warning；不抛（保证启动可恢复）。
 */
export function loadCertsFromDir(dir: string): { loaded: number; failed: number } {
  if (!existsSync(dir)) return { loaded: 0, failed: 0 };
  const { readdirSync } = require("node:fs") as typeof import("node:fs");
  let loaded = 0;
  let failed = 0;
  for (const fname of readdirSync(dir)) {
    if (!fname.endsWith(".pem")) continue;
    try {
      const full = join(dir, fname);
      const pem = readFileSync(full, "utf8");
      const cert = parsePem(pem);
      registry.register(cert);
      loaded++;
    } catch {
      failed++;
    }
  }
  return { loaded, failed };
}

// ---------------------------------------------------------------------------
// CA 自签发工具（dev 启动时初始化 CA 根证书）
// ---------------------------------------------------------------------------

export interface CASelfSignedOptions {
  validityDays?: number;
  outputDir?: string;
}

/**
 * dev 启动时如果 data/device_certs/.arf-ca.json 不存在，则生成自签 CA。
 * 生产应替换为真实 SM2 CA 链；本实现仅满足本地 demo / CI 闭环。
 */
export function ensureSelfSignedCA(opts: CASelfSignedOptions = {}): {
  cert: DeviceCertificate;
  privateKeyHex: string;
  pem: string;
  path: string;
} {
  const dir = opts.outputDir ?? join(process.cwd(), "data", "device_certs");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const caPath = join(dir, "arf-ca.pem");
  if (existsSync(caPath)) {
    const pem = readFileSync(caPath, "utf8");
    const cert = parsePem(pem);
    return {
      cert,
      // 私钥不回填（启动期 rehydrate）；dev 仍可用新 CA 重签
      privateKeyHex: "",
      pem,
      path: caPath,
    };
  }
  // 生成自签 CA
  const sk = secp256r1.utils.randomSecretKey();
  const pk = secp256r1.getPublicKey(sk, true);
  const issuerPrivHex = Buffer.from(sk).toString("hex");
  const issuerPubHex = Buffer.from(pk).toString("hex");

  const now = new Date();
  const notAfter = new Date(
    now.getTime() + (opts.validityDays ?? DEFAULT_VALIDITY_DAYS * 5) * 24 * 3600 * 1000
  );

  const draft = {
    version: "arf-device-cert-v1" as const,
    cert_id: randomUUID(),
    hospital_id: "ARF-CENTER-CA",
    subject_pubkey_fp: `sm3:${sm3(Buffer.from(issuerPubHex, "utf8"))}`,
    issuer: DEFAULT_ISSUER,
    issued_at: now.toISOString(),
    not_before: now.toISOString(),
    not_after: notAfter.toISOString(),
    public_key_hex: issuerPubHex,
    state: "active" as const,
  };
  const sigDigest = sm3(JSON.stringify(draft));
  const sig = secp256r1.sign(Buffer.from(sigDigest, "hex"), issuerPrivHex);
  const sigHex = Buffer.from(sig.toBytes()).toString("hex");
  const cert: DeviceCertificate = {
    ...draft,
    signature: `secp256r1sm3:${sigHex}`,
  };
  const pem = serializePem(cert);
  writeFileSync(caPath, pem, "utf8");
  // 同时落盘私钥（dev only；生产应替换为 HSM / 加密 keystore）
  writeFileSync(join(dir, "arf-ca.key"), issuerPrivHex + "\n", { encoding: "utf8" });
  // 显式设置 mode（writeFileSync mode 在某些 Node 版本上不生效）
  try {
    const { chmodSync } = require("node:fs") as typeof import("node:fs");
    chmodSync(join(dir, "arf-ca.key"), 0o600);
  } catch {
    // 忽略（Windows 等）
  }
  return { cert, privateKeyHex: issuerPrivHex, pem, path: caPath };
}

// ---------------------------------------------------------------------------
// 辅助：SM3 指纹
// ---------------------------------------------------------------------------

/**
 * 计算任意字符串的 SM3 指纹（带 sm3: 前缀）。
 */
export function sm3Fingerprint(input: string | Buffer): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return `sm3:${sm3(buf)}`;
}

// ---------------------------------------------------------------------------
// 单元测试入口（仅在直接执行时跑）
// ---------------------------------------------------------------------------

if (require.main === module) {
  // 自检：签发一张 + 解析回来 + 验证字段一致
  const issued = issueDeviceCert("H001", undefined, { persist: false });
  const parsed = parsePem(issued.pem);
  console.log(JSON.stringify({ cert_id: parsed.cert_id, fp: parsed.subject_pubkey_fp }, null, 2));
}