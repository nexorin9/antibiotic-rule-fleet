/**
 * antibiotic-rule-fleet · WORM (Write-Once-Read-Many) 锚定后端
 *
 * 设计要点：
 *  - "WORM 后端" = 模拟「一次写入不可更改 + 校验和保护」的存档层
 *    在真实生产中通常对接 S3 Object Lock / 阿里云 OSS WORM / 不可变块存储；
 *    本实现用本地文件 + SHA-256 校验和 + 不可变文件名（时间戳 + audit_root 前缀）来满足契约。
 *  - 每个 anchor 落地为单独文件 + 同目录 SHA256SUMS 索引；
 *    文件名包含 seq / audit_root 前 16 hex，便于审计回放快速定位。
 *  - 提供 verifyWormAnchor() 让审计员二次校验：重新计算 SHA-256，与索引对比。
 *  - 不可变约束通过「拒绝覆盖已存在 anchor_id」实现；写入失败时不留下半截文件。
 *  - 异常：
 *      - 文件已存在 → AnchorExistsError
 *      - 校验和不匹配 → ChecksumMismatchError
 *      - 目录不可写 → WormIoError
 *
 * 与锚定管线契约：
 *  - AnchorRegistry 通过 backend="worm" 调用 writeOnce()
 *  - 生成 WormAnchorReceipt（path + sha256 + seq + audit_root + ts）
 *  - 后续审计回放可调 readWormAnchor(path) → 还原 payload
 */

import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class AnchorExistsError extends Error {
  public readonly anchorId: string;
  public readonly path: string;
  constructor(anchorId: string, p: string) {
    super(`worm anchor already exists: ${anchorId} at ${p}`);
    this.name = "AnchorExistsError";
    this.anchorId = anchorId;
    this.path = p;
  }
}

export class ChecksumMismatchError extends Error {
  public readonly expected: string;
  public readonly actual: string;
  constructor(expected: string, actual: string) {
    super(`worm anchor checksum mismatch: expected ${expected}, got ${actual}`);
    this.name = "ChecksumMismatchError";
    this.expected = expected;
    this.actual = actual;
  }
}

export class WormIoError extends Error {
  public readonly op: string;
  public readonly p: string;
  constructor(op: string, p: string, cause?: unknown) {
    super(`worm backend io error during ${op} on ${p}: ${(cause as Error)?.message ?? String(cause)}`);
    this.name = "WormIoError";
    this.op = op;
    this.p = p;
  }
}

// ---------------------------------------------------------------------------
// 数据结构
// ---------------------------------------------------------------------------

/** WORM 写入参数 */
export interface WormWriteInput {
  /** 三链合并的 audit_root（64 hex） */
  audit_root: string;
  /** 原始 payload（JSON-LD 字符串或字节） */
  payload: string | Uint8Array;
  /** 可选锚定 ID；缺省自动生成 UUID v4 */
  anchor_id?: string;
  /** 可选写入时间戳（ISO8601）；缺省取 Date.now() */
  timestamp?: string;
  /** 可选来源说明（pkg_id / hospital_id 等） */
  source?: string;
}

/** WORM 写入回执 */
export interface WormAnchorReceipt {
  anchor_id: string;
  audit_root: string;
  sha256: string;
  /** 落地路径（相对 wormDir） */
  rel_path: string;
  /** 绝对路径 */
  abs_path: string;
  size_bytes: number;
  timestamp: string;
  backend: "worm";
  source: string | null;
  seq: number;
}

/** WORM 读取返回 */
export interface WormAnchorRecord {
  receipt: WormAnchorReceipt;
  payload: string;
}

// ---------------------------------------------------------------------------
// 校验工具
// ---------------------------------------------------------------------------

const HEX64 = /^[0-9a-fA-F]{64}$/;

export function assertAuditRoot(s: string): void {
  if (!HEX64.test(s)) {
    throw new Error(`invalid audit_root: expected 64 hex chars, got "${s}"`);
  }
}

export function sha256Hex(input: string | Uint8Array): string {
  const h = createHash("sha256");
  if (typeof input === "string") {
    h.update(input, "utf-8");
  } else {
    h.update(Buffer.from(input));
  }
  return h.digest("hex");
}

// ---------------------------------------------------------------------------
// 写入
// ---------------------------------------------------------------------------

/**
 * WORM 写入：把 payload 落地为不可变文件 + 追加 SHA256SUMS。
 *  - 文件名：seq-{seq:06d}-{audit_root 前 16hex}-{anchor_id 前 8hex}.jsonld
 *  - 同时落地一个 .meta.json 描述（WormAnchorReceipt 序列化），便于审计员解析
 *  - 写入采用临时文件 + rename 原子提交，避免半截文件残留
 *  - 若 anchor_id 已存在 → AnchorExistsError
 *  - seq 自增通过同目录的 .seq 计数器文件维护
 */
export async function writeOnce(wormDir: string, input: WormWriteInput): Promise<WormAnchorReceipt> {
  assertAuditRoot(input.audit_root);

  const anchorId = input.anchor_id ?? randomUUID();
  const ts = input.timestamp ?? new Date().toISOString();
  const source = input.source ?? null;

  await fs.mkdir(wormDir, { recursive: true });

  // 不可变约束：先扫描目录中是否已有同 anchor_id 的 meta.json
  const existingAnchor = await findReceiptByAnchorId(wormDir, anchorId);
  if (existingAnchor) {
    throw new AnchorExistsError(anchorId, existingAnchor.abs_path);
  }

  // seq 自增
  const seq = await nextSeq(wormDir);

  const auditPrefix = input.audit_root.slice(0, 16).toLowerCase();
  const idPrefix = anchorId.slice(0, 8);
  const baseName = `seq-${String(seq).padStart(6, "0")}-${auditPrefix}-${idPrefix}`;
  const payloadRel = `${baseName}.jsonld`;
  const metaRel = `${baseName}.meta.json`;
  const payloadAbs = path.join(wormDir, payloadRel);
  const metaAbs = path.join(wormDir, metaRel);

  // 不可变约束：拒绝覆盖（atomic rename 已避免半截文件；
  // 此处保留 fs.access 检查以防御极少数外部进程绕过 seq 自增直接写文件名的情形）
  try {
    await fs.access(payloadAbs);
    throw new AnchorExistsError(anchorId, payloadAbs);
  } catch (e) {
    if (e instanceof AnchorExistsError) throw e;
    // ENOENT = 不存在 → 继续
  }

  const payloadStr = typeof input.payload === "string" ? input.payload : Buffer.from(input.payload).toString("utf-8");
  const checksum = sha256Hex(payloadStr);
  const sizeBytes = Buffer.byteLength(payloadStr, "utf-8");

  const receipt: WormAnchorReceipt = {
    anchor_id: anchorId,
    audit_root: input.audit_root.toLowerCase(),
    sha256: checksum,
    rel_path: payloadRel,
    abs_path: payloadAbs,
    size_bytes: sizeBytes,
    timestamp: ts,
    backend: "worm",
    source,
    seq,
  };

  // 原子写入 payload
  const tmpPayload = `${payloadAbs}.tmp-${randomUUID()}`;
  try {
    await fs.writeFile(tmpPayload, payloadStr, "utf-8");
    await fs.rename(tmpPayload, payloadAbs);
  } catch (e) {
    await safeUnlink(tmpPayload);
    throw new WormIoError("write-payload", payloadAbs, e);
  }

  // 原子写入 meta
  const tmpMeta = `${metaAbs}.tmp-${randomUUID()}`;
  try {
    await fs.writeFile(tmpMeta, JSON.stringify(receipt, null, 2), "utf-8");
    await fs.rename(tmpMeta, metaAbs);
  } catch (e) {
    await safeUnlink(tmpMeta);
    throw new WormIoError("write-meta", metaAbs, e);
  }

  // 追加 SHA256SUMS（一次性索引；后续 audit replay 用）
  await appendChecksumIndex(wormDir, payloadRel, checksum);

  return receipt;
}

// ---------------------------------------------------------------------------
// 读取与验证
// ---------------------------------------------------------------------------

/**
 * 读回 anchor 记录：meta.json + payload + 校验 SHA256。
 *  校验失败 → ChecksumMismatchError。
 */
export async function readWormAnchor(wormDir: string, anchorIdOrSeq: string | number): Promise<WormAnchorRecord> {
  const meta = await findMetaByAnchorIdOrSeq(wormDir, anchorIdOrSeq);

  let payload: string;
  try {
    payload = await fs.readFile(meta.abs_path.replace(/\.meta\.json$/, ".jsonld"), "utf-8");
  } catch (e) {
    throw new WormIoError("read-payload", meta.abs_path, e);
  }

  const actual = sha256Hex(payload);
  if (actual.toLowerCase() !== meta.sha256.toLowerCase()) {
    throw new ChecksumMismatchError(meta.sha256, actual);
  }

  return { receipt: meta, payload };
}

/** 仅校验：重新计算 + 与索引对比；用于批量审计回放 */
export async function verifyWormAnchor(wormDir: string, anchorIdOrSeq: string | number): Promise<boolean> {
  try {
    await readWormAnchor(wormDir, anchorIdOrSeq);
    return true;
  } catch (e) {
    if (e instanceof ChecksumMismatchError) return false;
    throw e;
  }
}

/** 列出目录中所有 anchor 记录（按 seq 升序） */
export async function listWormAnchors(wormDir: string): Promise<WormAnchorReceipt[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(wormDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new WormIoError("readdir", wormDir, e);
  }

  const metas = entries.filter((f) => f.endsWith(".meta.json"));
  const receipts: WormAnchorReceipt[] = [];
  for (const m of metas) {
    try {
      const raw = await fs.readFile(path.join(wormDir, m), "utf-8");
      const parsed = JSON.parse(raw) as WormAnchorReceipt;
      receipts.push(parsed);
    } catch {
      // 跳过损坏的 meta，但继续
    }
  }
  receipts.sort((a, b) => a.seq - b.seq);
  return receipts;
}

// ---------------------------------------------------------------------------
// 内部：seq 计数器
// ---------------------------------------------------------------------------

async function nextSeq(wormDir: string): Promise<number> {
  const seqFile = path.join(wormDir, ".seq");
  let current = 0;
  try {
    const raw = await fs.readFile(seqFile, "utf-8");
    current = parseInt(raw.trim(), 10);
    if (!Number.isFinite(current) || current < 0) current = 0;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new WormIoError("read-seq", seqFile, e);
    }
  }
  const next = current + 1;
  const tmp = `${seqFile}.tmp-${randomUUID()}`;
  try {
    await fs.writeFile(tmp, String(next), "utf-8");
    await fs.rename(tmp, seqFile);
  } catch (e) {
    await safeUnlink(tmp);
    throw new WormIoError("write-seq", seqFile, e);
  }
  return next;
}

async function appendChecksumIndex(wormDir: string, relPath: string, sha256: string): Promise<void> {
  const indexFile = path.join(wormDir, "SHA256SUMS");
  const line = `${sha256}  ${relPath}\n`;
  try {
    await fs.appendFile(indexFile, line, "utf-8");
  } catch (e) {
    throw new WormIoError("append-index", indexFile, e);
  }
}

async function findMetaByAnchorIdOrSeq(wormDir: string, key: string | number): Promise<WormAnchorReceipt> {
  const entries = await fs.readdir(wormDir);
  const metas = entries.filter((f) => f.endsWith(".meta.json"));
  for (const m of metas) {
    try {
      const raw = await fs.readFile(path.join(wormDir, m), "utf-8");
      const parsed = JSON.parse(raw) as WormAnchorReceipt;
      if (typeof key === "number") {
        if (parsed.seq === key) return parsed;
      } else if (parsed.anchor_id === key) {
        return parsed;
      } else if (parsed.rel_path.startsWith(`seq-${String(key).padStart(6, "0")}-`)) {
        return parsed;
      }
    } catch {
      // 跳过损坏项
    }
  }
  throw new WormIoError("lookup", `${key}`, new Error(`anchor not found: ${key}`));
}

/** 仅查 anchor_id，返回第一个匹配或 null（不抛错） */
async function findReceiptByAnchorId(wormDir: string, anchorId: string): Promise<WormAnchorReceipt | null> {
  let entries: string[];
  try {
    entries = await fs.readdir(wormDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new WormIoError("readdir", wormDir, e);
  }
  for (const f of entries) {
    if (!f.endsWith(".meta.json")) continue;
    try {
      const raw = await fs.readFile(path.join(wormDir, f), "utf-8");
      const parsed = JSON.parse(raw) as WormAnchorReceipt;
      if (parsed.anchor_id === anchorId) return parsed;
    } catch {
      // 跳过损坏项
    }
  }
  return null;
}

async function safeUnlink(p: string): Promise<void> {
  try {
    await fs.unlink(p);
  } catch {
    /* 静默 */
  }
}