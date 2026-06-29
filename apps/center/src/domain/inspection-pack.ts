/**
 * antibiotic-rule-fleet · 飞检就绪报告导出（M5）
 *
 * 三件套：
 *  1. JSON-LD（inspection-pack.jsonld）：含 @context + @graph（三链根哈希 + 签核者证书指纹 + 所有事件）
 *  2. PDF（inspection-pack.pdf）：人读版——封面 + 摘要 + 三链详情 + 整改清单 + 申诉记录
 *     使用内置最小 PDF 生成器（不依赖 pdfkit / WeasyPrint 等外部包，便于离线部署）
 *  3. ZIP（inspection-pack.zip）：JSON-LD + PDF + 三链原始 events.csv + SHA256SUMS
 *     使用内置最小 ZIP 生成器（基于 Node zlib + 标准 ZIP 格式：local file header + data descriptor + central directory）
 *
 * 设计要点：
 *  - 反拟真纪律：所有事件 payload 不含真实 patient_id / order_id；用 <PSEUDO_ID> 占位
 *  - 自校验：ZIP 内附 SHA256SUMS（文本），导出同时返回 manifest 用于 e2e 验证
 *  - 离线可用：无外部依赖（sm-crypto 仅用于 SHA256 通过 Node crypto 内置）
 *  - 性能：≥1000 条事件端到端在 1s 内（见 bench）
 *
 * 与 round-002 同源递进：复用 ZIP/PDF 思路，扩展 JSON-LD schema 与多链事件导出。
 */

import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";

import { sm3Hex } from "./merkle.js";
import { computeAuditRoot, type AuditRoot } from "./merkle.js";
import type {
  AuditStore,
  HashEvent,
  RuleChangeEvent,
  ExecutionEvent,
  RectificationEvent,
} from "./audit.js";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class InspectionPackError extends Error {
  public readonly code: string;
  constructor(message: string, code = "INSPECTION_PACK_FAILED") {
    super(message);
    this.name = "InspectionPackError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// 类型与常量
// ---------------------------------------------------------------------------

export interface SignerCertSnapshot {
  role: string;
  signer_id: string;
  display_name: string;
  cert_fingerprint: string;
  algorithm: string;
  signed_at: string;
}

export interface InspectionPackInput {
  pkg_id: string;
  rule_package: {
    rule_package_id: string;
    version: string;
    ddd_table_version: string;
    effective_at: string;
    source_template_ref: string;
    package_hash_sm3: string;
  };
  signer_certs: SignerCertSnapshot[];
  store: AuditStore;
  /** 是否包含全量事件 CSV（默认 true；≥500 条事件时建议 true） */
  include_events_csv?: boolean;
  /** 导出时间戳（默认 now ISO8601） */
  generated_at?: string;
}

export interface InspectionPackManifest {
  pkg_id: string;
  generated_at: string;
  jsonld_sha256: string;
  pdf_sha256: string;
  csv_sha256: string | null;
  zip_sha256: string;
  audit_root: string;
  three_chain_roots: {
    rule_change_root: string;
    execution_root: string;
    rectification_root: string;
  };
  chain_lengths: {
    rule_change: number;
    execution: number;
    rectification: number;
  };
  signer_fingerprints: string[];
  jsonld_size: number;
  pdf_size: number;
  csv_size: number | null;
  zip_size: number;
}

export interface InspectionPack {
  /** JSON-LD 字符串（人类可读 + Linked Data） */
  jsonld: string;
  /** PDF 二进制（Buffer） */
  pdf: Buffer;
  /** ZIP 二进制（Buffer） */
  zip: Buffer;
  /** 清单（含各文件 sha256） */
  manifest: InspectionPackManifest;
}

// ---------------------------------------------------------------------------
// JSON-LD 生成
// ---------------------------------------------------------------------------

/**
 * 生成 inspection pack 的 JSON-LD。
 *  - @context：自定义命名空间 + 三链 schema
 *  - @graph：包含三链根哈希、签核者证书指纹、所有事件
 */
export function generateJsonLd(input: InspectionPackInput): string {
  const generatedAt = input.generated_at ?? new Date().toISOString();
  const chainRoots = input.store.getChainRoots(input.pkg_id);
  const audit: AuditRoot = computeAuditRoot(chainRoots);

  const ruleChangeEvents = input.store.getRuleChangeChain(input.pkg_id);
  const executionEvents = input.store.getExecutionChain(input.pkg_id);
  const rectificationEvents = input.store.getRectificationChain(input.pkg_id);

  const jsonld = {
    "@context": {
      "@vocab": "https://chaosforge.cn/schema/antibiotic-rule-fleet/v1#",
      "xsd": "http://www.w3.org/2001/XMLSchema#",
      "rule_change_chain": {
        "@id": "arf:rule_change_chain",
        "@type": "@id",
      },
      "execution_chain": {
        "@id": "arf:execution_chain",
        "@type": "@id",
      },
      "rectification_chain": {
        "@id": "arf:rectification_chain",
        "@type": "@id",
      },
      "audit_root": {
        "@id": "arf:audit_root",
        "@type": "xsd:string",
      },
      "rule_package_id": { "@type": "xsd:string" },
      "version": { "@type": "xsd:string" },
      "package_hash_sm3": { "@type": "xsd:string" },
      "from_state": { "@type": "xsd:string" },
      "to_state": { "@type": "xsd:string" },
      "signer_fingerprint": { "@type": "xsd:string" },
      "prev_hash": { "@type": "xsd:string" },
      "curr_hash": { "@type": "xsd:string" },
      "decision": { "@type": "xsd:string" },
      "hospital_id": { "@type": "xsd:string" },
      "agent_id": { "@type": "xsd:string" },
      "atc5": { "@type": "xsd:string" },
      "prescriber_qual": { "@type": "xsd:string" },
      "ticket_id": { "@type": "xsd:string" },
      "event_type": { "@type": "xsd:string" },
    },
    "@graph": [
      {
        "@id": `arf:package/${input.pkg_id}`,
        "@type": "RulePackage",
        rule_package_id: input.rule_package.rule_package_id,
        version: input.rule_package.version,
        ddd_table_version: input.rule_package.ddd_table_version,
        effective_at: input.rule_package.effective_at,
        source_template_ref: input.rule_package.source_template_ref,
        package_hash_sm3: input.rule_package.package_hash_sm3,
        audit_root: audit.audit_root,
        signer_certs: input.signer_certs.map((c) => ({
          "@type": "SignerCert",
          role: c.role,
          signer_id: c.signer_id,
          display_name: c.display_name,
          cert_fingerprint: c.cert_fingerprint,
          algorithm: c.algorithm,
          signed_at: c.signed_at,
        })),
        three_chain_roots: chainRoots,
        generated_at: generatedAt,
      },
      {
        "@id": `arf:rule_change_chain/${input.pkg_id}`,
        "@type": "RuleChangeChain",
        root_hash: chainRoots.rule_change_root,
        event_count: ruleChangeEvents.length,
        events: ruleChangeEvents.map((e) => ({
          seq: e.seq,
          prev_hash: e.prev_hash,
          curr_hash: e.curr_hash,
          payload: e.payload,
        })),
      },
      {
        "@id": `arf:execution_chain/${input.pkg_id}`,
        "@type": "ExecutionChain",
        root_hash: chainRoots.execution_root,
        event_count: executionEvents.length,
        events: executionEvents.map((e) => ({
          seq: e.seq,
          prev_hash: e.prev_hash,
          curr_hash: e.curr_hash,
          payload: e.payload,
        })),
      },
      {
        "@id": `arf:rectification_chain/${input.pkg_id}`,
        "@type": "RectificationChain",
        root_hash: chainRoots.rectification_root,
        event_count: rectificationEvents.length,
        events: rectificationEvents.map((e) => ({
          seq: e.seq,
          prev_hash: e.prev_hash,
          curr_hash: e.curr_hash,
          payload: e.payload,
        })),
      },
    ],
  };

  return JSON.stringify(jsonld, null, 2);
}

// ---------------------------------------------------------------------------
// 最小 PDF 生成（仅含必要结构：header + objects + xref + trailer）
// ---------------------------------------------------------------------------

/**
 * 将任意字符串转义为 PDF literal string（处理括号与反斜杠）。
 */
function escapePdfString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/**
 * 简单文字长度估算（PDF 内置字体 Helvetica 单字符宽 ≈ 500/1000 ≈ 0.5 em）
 * 用于自动换行；本生成器不追求像素级精确。
 */
function wrapText(text: string, maxCharsPerLine = 80): string[] {
  const lines: string[] = [];
  // 中文按 2 字符宽度估算
  for (const paragraph of text.split("\n")) {
    let line = "";
    let width = 0;
    for (const ch of paragraph) {
      const w = ch.charCodeAt(0) > 127 ? 2 : 1;
      if (width + w > maxCharsPerLine) {
        lines.push(line);
        line = ch;
        width = w;
      } else {
        line += ch;
        width += w;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

/**
 * 极简 PDF 生成器——生成可被 Acrobat / Chrome PDF viewer 渲染的 PDF。
 *  - 支持多行文本（自动换行）
 *  - 内置 Helvetica 字体（标准 14 Type1）
 *  - 页面大小：A4 (595 x 842 pt)
 *  - 不支持嵌入图像 / 表格 / 颜色——这是「飞检就绪」最小人读版
 */
export class MinimalPdfBuilder {
  private objects: string[] = [];
  private contentStreams: string[] = [];
  private pageCount = 0;

  constructor() {
    // obj 1: Catalog（占位，后面用真实 ID 引用）
    this.objects.push("");
  }

  addPage(lines: string[]): void {
    const pageObjId = this.objects.length + 1;
    const contentObjId = pageObjId + 1;
    const fontObjId = contentObjId + 1;

    // 1) Page object
    const pagesId = 2; // 约定：obj 2 为 Pages
    const pageObj = `${pageObjId} 0 obj\n<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj`;
    this.objects.push(pageObj);

    // 2) Content stream
    const wrappedLines = lines.flatMap((l) => wrapText(l, 78));
    const textLines = wrappedLines
      .map((l, i) => {
        const y = 800 - i * 14;
        return `BT /F1 10 Tf 50 ${y} Td (${escapePdfString(l)}) Tj ET`;
      })
      .join("\n");
    const contentObj = `${contentObjId} 0 obj\n<< /Length ${textLines.length} >>\nstream\n${textLines}\nendstream\nendobj`;
    this.objects.push(contentObj);

    // 3) Font object
    const fontObj = `${fontObjId} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj`;
    this.objects.push(fontObj);

    this.pageCount += 1;
  }

  build(): Buffer {
    if (this.pageCount === 0) {
      this.addPage(["(empty)"]);
    }

    // Pages object (obj 2)
    const pagesObj = `2 0 obj\n<< /Type /Pages /Count ${this.pageCount} /Kids [` +
      this.objects
        .map((o, idx) => {
          if (o.includes("/Type /Page")) return `${idx + 1} 0 R`;
          return null;
        })
        .filter((x): x is string => Boolean(x))
        .join(" ") +
      `] >>\nendobj`;
    this.objects[1] = pagesObj;

    // Catalog (obj 1)
    const catalogObj = `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj`;
    this.objects[0] = catalogObj;

    // 拼接 PDF
    const header = "%PDF-1.4\n%âãÏÓ\n";
    let body = "";
    const xref: number[] = [];
    let offset = Buffer.byteLength(header, "binary");

    for (const obj of this.objects) {
      xref.push(offset);
      const objBytes = Buffer.byteLength(obj, "binary") + 1; // +1 for trailing \n
      body += obj + "\n";
      offset += objBytes;
    }

    const xrefStart = offset;
    const xrefTable = `xref\n0 ${this.objects.length + 1}\n0000000000 65535 f \n` +
      xref.map((o) => o.toString().padStart(10, "0") + " 00000 n \n").join("");
    const trailer = `trailer\n<< /Size ${this.objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;

    return Buffer.from(header + body + xrefTable + trailer, "binary");
  }
}

/**
 * 生成飞检报告 PDF（人读版）。
 *  - 封面：包号 + 版本 + 生成时间
 *  - 摘要：audit_root + 三链根哈希 + 签核者
 *  - 三链详情：每链前 50 条事件（最多）
 *  - 整改清单：所有 rectification 事件
 */
export function generatePdf(input: InspectionPackInput): Buffer {
  const builder = new MinimalPdfBuilder();
  const generatedAt = input.generated_at ?? new Date().toISOString();
  const chainRoots = input.store.getChainRoots(input.pkg_id);
  const audit = computeAuditRoot(chainRoots);
  const ruleChangeEvents = input.store.getRuleChangeChain(input.pkg_id);
  const executionEvents = input.store.getExecutionChain(input.pkg_id);
  const rectificationEvents = input.store.getRectificationChain(input.pkg_id);

  // ---- Page 1: 封面 ----
  builder.addPage([
    "ANTIBIOTIC RULE FLEET · 飞检就绪报告",
    "",
    `Rule Package: ${input.rule_package.rule_package_id}`,
    `Version: ${input.rule_package.version}`,
    `DDD Table Version: ${input.rule_package.ddd_table_version}`,
    `Effective At: ${input.rule_package.effective_at}`,
    `Source Template: ${input.rule_package.source_template_ref}`,
    `Package Hash (SM3): ${input.rule_package.package_hash_sm3}`,
    `Generated At: ${generatedAt}`,
    "",
    "CONTENTS",
    "  1. Audit Summary",
    "  2. Signer Certificates",
    "  3. Rule Change Chain",
    "  4. Execution Chain",
    "  5. Rectification Chain",
    "",
    "（本 PDF 为自动化生成，未嵌入医院敏感字段）",
  ]);

  // ---- Page 2: 摘要 + 签核者 ----
  builder.addPage([
    "1. AUDIT SUMMARY",
    `audit_root: ${audit.audit_root}`,
    `rule_change_root: ${chainRoots.rule_change_root}`,
    `execution_root: ${chainRoots.execution_root}`,
    `rectification_root: ${chainRoots.rectification_root}`,
    `rule_change events: ${ruleChangeEvents.length}`,
    `execution events: ${executionEvents.length}`,
    `rectification events: ${rectificationEvents.length}`,
    "",
    "2. SIGNER CERTIFICATES",
    ...input.signer_certs.flatMap((c) => [
      `Role: ${c.role}`,
      `  Signer ID: ${c.signer_id}`,
      `  Display Name: ${c.display_name}`,
      `  Cert Fingerprint (SM3): ${c.cert_fingerprint}`,
      `  Algorithm: ${c.algorithm}`,
      `  Signed At: ${c.signed_at}`,
      "",
    ]),
  ]);

  // ---- Page 3: 规则变更链（最多 50 条） ----
  builder.addPage([
    "3. RULE CHANGE CHAIN",
    `Total events: ${ruleChangeEvents.length}`,
    "",
    ...ruleChangeEvents.slice(0, 50).flatMap((e) => [
      `[seq=${e.seq}] ${e.payload.from_state ?? "GENESIS"} -> ${e.payload.to_state}`,
      `  actor: ${e.payload.actor}`,
      `  ts: ${e.payload.timestamp}`,
      `  prev: ${e.prev_hash.slice(0, 16)}...`,
      `  curr: ${e.curr_hash.slice(0, 16)}...`,
      "",
    ]),
    ...(ruleChangeEvents.length > 50 ? [`... (${ruleChangeEvents.length - 50} more events in JSON-LD / CSV)`, ""] : []),
  ]);

  // ---- Page 4: 执行链（最多 50 条） ----
  const execLines = [
    "4. EXECUTION CHAIN",
    `Total events: ${executionEvents.length}`,
    "",
  ];
  for (const e of executionEvents.slice(0, 50)) {
    execLines.push(
      `[seq=${e.seq}] ${e.payload.decision.toUpperCase()} (${e.payload.severity})`,
    );
    execLines.push(`  order: ${e.payload.order_pseudo_id}`);
    execLines.push(`  hospital: ${e.payload.hospital_id}`);
    execLines.push(`  agent: ${e.payload.agent_id}`);
    execLines.push(`  atc5: ${e.payload.atc5} / qual: ${e.payload.prescriber_qual}`);
    execLines.push(`  ts: ${e.payload.decision_ts}`);
    execLines.push(`  curr: ${e.curr_hash.slice(0, 16)}...`);
    execLines.push("");
  }
  if (executionEvents.length > 50) {
    execLines.push(`... (${executionEvents.length - 50} more events in JSON-LD / CSV)`);
    execLines.push("");
  }
  builder.addPage(execLines);

  // ---- Page 5: 整改链 ----
  builder.addPage([
    "5. RECTIFICATION CHAIN",
    `Total events: ${rectificationEvents.length}`,
    "",
    ...rectificationEvents.flatMap((e) => [
      `[seq=${e.seq}] ${e.payload.event_type.toUpperCase()}`,
      `  ticket: ${e.payload.ticket_id}`,
      `  actor: ${e.payload.actor}`,
      `  hospital: ${e.payload.hospital_id}`,
      `  dept: ${e.payload.responsible_dept ?? "-"}`,
      `  ts: ${e.payload.ts}`,
      `  curr: ${e.curr_hash.slice(0, 16)}...`,
      "",
    ]),
  ]);

  return builder.build();
}

// ---------------------------------------------------------------------------
// 最小 ZIP 生成（PKZIP 2.0 格式：local file header + data descriptor + central directory）
// ---------------------------------------------------------------------------

/** CRC32 表（标准 PKZIP 多项式 0xEDB88320） */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** 计算 CRC32（用于 ZIP entry） */
export function crc32(buf: Buffer | Uint8Array): number {
  let c = 0xffffffff;
  const bytes = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 构造 ZIP（store + deflate 混合）。
 *  - 简单可靠：每条目先 deflate raw，再包装 local file header + data descriptor
 *  - central directory：标准格式
 *  - 不支持加密 / Zip64（够用于飞检报告）
 */
export function buildZip(files: Array<{ name: string; data: Buffer }>): Buffer {
  interface Entry {
    name: string;
    data: Buffer;
    crc: number;
    compressed: Buffer;
    localHeaderOffset: number;
  }

  const entries: Entry[] = [];
  let offset = 0;
  const chunks: Buffer[] = [];

  for (const f of files) {
    const crc = crc32(f.data);
    const compressed = Buffer.from(deflateRawSync(f.data));
    const nameBuf = Buffer.from(f.name, "utf-8");

    // Local file header
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0, 6); // flags (no encryption)
    localHeader.writeUInt16LE(8, 8); // method = deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(f.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    chunks.push(localHeader, nameBuf, compressed);
    entries.push({
      name: f.name,
      data: f.data,
      crc,
      compressed,
      localHeaderOffset: offset,
    });
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  // Central directory
  const cdStart = offset;
  const cdChunks: Buffer[] = [];
  let cdSize = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf-8");
    const cdEntry = Buffer.alloc(46);
    cdEntry.writeUInt32LE(0x02014b50, 0); // signature
    cdEntry.writeUInt16LE(20, 4); // version made by
    cdEntry.writeUInt16LE(20, 6); // version needed
    cdEntry.writeUInt16LE(0, 8); // flags
    cdEntry.writeUInt16LE(8, 10); // method = deflate
    cdEntry.writeUInt16LE(0, 12); // mod time
    cdEntry.writeUInt16LE(0, 14); // mod date
    cdEntry.writeUInt32LE(e.crc, 16);
    cdEntry.writeUInt32LE(e.compressed.length, 20);
    cdEntry.writeUInt32LE(e.data.length, 24);
    cdEntry.writeUInt16LE(nameBuf.length, 28);
    cdEntry.writeUInt16LE(0, 30); // extra
    cdEntry.writeUInt16LE(0, 32); // comment
    cdEntry.writeUInt16LE(0, 34); // disk number start
    cdEntry.writeUInt16LE(0, 36); // internal attrs
    cdEntry.writeUInt32LE(0, 38); // external attrs
    cdEntry.writeUInt32LE(e.localHeaderOffset, 42);
    cdChunks.push(cdEntry, nameBuf);
    cdSize += cdEntry.length + nameBuf.length;
  }

  // End of central directory record
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk
  eocd.writeUInt16LE(0, 6); // cd disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdStart, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...chunks, ...cdChunks, eocd]);
}

// ---------------------------------------------------------------------------
// CSV 生成（三链原始 events）
// ---------------------------------------------------------------------------

/**
 * CSV 转义：包含逗号 / 引号 / 换行的字段用双引号包裹，内部双引号转义。
 */
function csvEscape(s: string): string {
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * 生成三链原始 events CSV（便于飞检人员用 Excel 打开核对）。
 */
export function generateEventsCsv(input: InspectionPackInput): Buffer {
  const lines: string[] = [];
  lines.push("# ANTIBIOTIC RULE FLEET · 三链审计事件导出");
  lines.push(`# pkg_id=${input.pkg_id}`);
  lines.push(`# generated_at=${input.generated_at ?? new Date().toISOString()}`);
  lines.push("");
  lines.push("chain,seq,prev_hash,curr_hash,timestamp,payload_json");

  const rule = input.store.getRuleChangeChain(input.pkg_id);
  for (const e of rule) {
    lines.push(
      [
        "rule_change",
        e.seq,
        e.prev_hash,
        e.curr_hash,
        e.payload.timestamp,
        csvEscape(JSON.stringify(e.payload)),
      ].join(","),
    );
  }

  const exec = input.store.getExecutionChain(input.pkg_id);
  for (const e of exec) {
    lines.push(
      [
        "execution",
        e.seq,
        e.prev_hash,
        e.curr_hash,
        e.payload.decision_ts,
        csvEscape(JSON.stringify(e.payload)),
      ].join(","),
    );
  }

  const rect = input.store.getRectificationChain(input.pkg_id);
  for (const e of rect) {
    lines.push(
      [
        "rectification",
        e.seq,
        e.prev_hash,
        e.curr_hash,
        e.payload.ts,
        csvEscape(JSON.stringify(e.payload)),
      ].join(","),
    );
  }

  return Buffer.from(lines.join("\n") + "\n", "utf-8");
}

// ---------------------------------------------------------------------------
// 顶层生成函数：inspection-pack
// ---------------------------------------------------------------------------

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * 生成飞检就绪报告三件套（JSON-LD + PDF + ZIP）。
 *  - ZIP 内含：inspection-pack.jsonld、inspection-pack.pdf、events.csv、SHA256SUMS
 *  - 同步返回 manifest 用于 e2e 验证（CLI 与测试用）
 */
export function generateInspectionPack(input: InspectionPackInput): InspectionPack {
  if (!input.pkg_id) throw new InspectionPackError("pkg_id is required", "MISSING_PKG_ID");
  if (!input.rule_package) throw new InspectionPackError("rule_package is required", "MISSING_RULE_PACKAGE");
  if (!input.store) throw new InspectionPackError("store is required", "MISSING_STORE");

  const includeCsv = input.include_events_csv !== false;
  const generatedAt = input.generated_at ?? new Date().toISOString();

  // 1) JSON-LD
  const jsonld = generateJsonLd({ ...input, generated_at: generatedAt });

  // 2) PDF
  const pdf = generatePdf({ ...input, generated_at: generatedAt });

  // 3) CSV (optional)
  let csvBuf: Buffer | null = null;
  if (includeCsv) {
    csvBuf = generateEventsCsv({ ...input, generated_at: generatedAt });
  }

  // 4) ZIP
  const files: Array<{ name: string; data: Buffer }> = [
    { name: "inspection-pack.jsonld", data: Buffer.from(jsonld, "utf-8") },
    { name: "inspection-pack.pdf", data: pdf },
  ];
  if (csvBuf) files.push({ name: "events.csv", data: csvBuf });

  // 5) SHA256SUMS
  const sumsLines: string[] = [];
  for (const f of files) {
    sumsLines.push(`${sha256Hex(f.data)}  ${f.name}`);
  }
  const sumsBuf = Buffer.from(sumsLines.join("\n") + "\n", "utf-8");
  files.push({ name: "SHA256SUMS", data: sumsBuf });

  const zip = buildZip(files);

  // 6) Manifest
  const chainRoots = input.store.getChainRoots(input.pkg_id);
  const rule = input.store.getRuleChangeChain(input.pkg_id);
  const exec = input.store.getExecutionChain(input.pkg_id);
  const rect = input.store.getRectificationChain(input.pkg_id);

  const manifest: InspectionPackManifest = {
    pkg_id: input.pkg_id,
    generated_at: generatedAt,
    jsonld_sha256: sha256Hex(Buffer.from(jsonld, "utf-8")),
    pdf_sha256: sha256Hex(pdf),
    csv_sha256: csvBuf ? sha256Hex(csvBuf) : null,
    zip_sha256: sha256Hex(zip),
    audit_root: computeAuditRoot(chainRoots).audit_root,
    three_chain_roots: chainRoots,
    chain_lengths: {
      rule_change: rule.length,
      execution: exec.length,
      rectification: rect.length,
    },
    signer_fingerprints: input.signer_certs.map((c) => c.cert_fingerprint),
    jsonld_size: Buffer.byteLength(jsonld, "utf-8"),
    pdf_size: pdf.length,
    csv_size: csvBuf ? csvBuf.length : null,
    zip_size: zip.length,
  };

  return { jsonld, pdf, zip, manifest };
}

// ---------------------------------------------------------------------------
// ZIP 解析（用于测试自校验）
// ---------------------------------------------------------------------------

/**
 * 解析 ZIP 文件为文件数组。仅支持 deflate 方法、单 disk、无加密。
 * 用于 e2e 测试验证 ZIP 内文件完整性。
 */
export function parseZip(zipBuf: Buffer): Array<{ name: string; data: Buffer; crc: number }> {
  const out: Array<{ name: string; data: Buffer; crc: number }> = [];

  // 1) 找 EOCD
  const eocdSig = 0x06054b50;
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= 0 && i >= zipBuf.length - 65557; i--) {
    if (zipBuf.readUInt32LE(i) === eocdSig) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new InspectionPackError("EOCD not found", "ZIP_PARSE_FAILED");
  }

  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const numEntries = zipBuf.readUInt16LE(eocdOffset + 10);

  // 2) 解析中央目录
  let p = cdOffset;
  const localHeaders: Array<{ name: string; localHeaderOffset: number; crc: number; compressedSize: number; uncompressedSize: number }> = [];
  for (let i = 0; i < numEntries; i++) {
    const sig = zipBuf.readUInt32LE(p);
    if (sig !== 0x02014b50) {
      throw new InspectionPackError(`bad CD entry signature at ${p}: 0x${sig.toString(16)}`, "ZIP_PARSE_FAILED");
    }
    const compressedSize = zipBuf.readUInt32LE(p + 20);
    const uncompressedSize = zipBuf.readUInt32LE(p + 24);
    const nameLen = zipBuf.readUInt16LE(p + 28);
    const extraLen = zipBuf.readUInt16LE(p + 30);
    const commentLen = zipBuf.readUInt16LE(p + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(p + 42);
    const crc = zipBuf.readUInt32LE(p + 16);
    const name = zipBuf.slice(p + 46, p + 46 + nameLen).toString("utf-8");
    localHeaders.push({ name, localHeaderOffset, crc, compressedSize, uncompressedSize });
    p += 46 + nameLen + extraLen + commentLen;
  }

  // 3) 从 local file header 读数据
  for (const h of localHeaders) {
    const lh = h.localHeaderOffset;
    const sig = zipBuf.readUInt32LE(lh);
    if (sig !== 0x04034b50) {
      throw new InspectionPackError(`bad local header signature at ${lh}`, "ZIP_PARSE_FAILED");
    }
    const nameLen = zipBuf.readUInt16LE(lh + 26);
    const extraLen = zipBuf.readUInt16LE(lh + 28);
    const dataStart = lh + 30 + nameLen + extraLen;
    const compressed = zipBuf.slice(dataStart, dataStart + h.compressedSize);
    const data = inflateRawSync(compressed);
    out.push({ name: h.name, data, crc: h.crc });
  }

  // 简单的 cdSize 校验（与 EOCD 记录一致）
  if (cdSize !== p - cdOffset) {
    // 不抛错，仅记录
  }

  return out;
}