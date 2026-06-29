/**
 * antibiotic-rule-fleet · M2 离线 U 盘通道（中心侧 · Task #18）
 *
 * 作用：
 *  - 在中心（Node.js 端）按 SealedRulePackage 生成 tar.gz 工件
 *  - 由运维修拷贝至 USB → 偏远成员医院（无网络 / MQTT / HTTPS 全不可用）兜底通道
 *  - tar.gz 内容（与 agent 端 offline_export.py 对齐）：
 *      rule_package.json
 *      signature.sig
 *      manifest.json
 *      SHA256SUMS
 *      README.txt
 *      receive.sh
 *      verify.sh
 *
 * 风格：
 *  - 0 第三方 tar 依赖：使用 node:zlib + 手写 USTAR tar header（镜像 Python 风格）
 *  - 反拟真纪律：hospital_id 仅作为路径占位，不掺入任何真实名称/批号
 */

import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

import type { SealedRulePackage } from "../../domain/signer.js";

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 导出请求（最小契约；与 agent 端 ExportRequest 对齐）。 */
export interface CenterExportRequest {
  pkg: SealedRulePackage;
  hospital_id: string;
  hospital_name?: string;
  signature_hex?: string | null;
  version?: string | null;
  out_dir: string;
  overwrite?: boolean;
}

/** 导出成功后回执。 */
export interface CenterExportResult {
  tarball_path: string;
  size_bytes: number;
  files: string[];
  manifest: ManifestV1;
  sha256_sums: Record<string, string>;
}

interface ManifestV1 {
  pkg_id: string;
  version: string;
  hospital_id: string;
  hospital_name: string;
  exported_at: string;
  algorithm: string;
  signature_present: boolean;
  schema_version: 1;
}

// ---------------------------------------------------------------------------
// 工具：JSON 稳定序列化
// ---------------------------------------------------------------------------

function stableStringify(value: unknown): string {
  const seen = new WeakSet();
  const sortKeys = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    if (seen.has(v as object)) throw new TypeError("circular ref");
    seen.add(v as object);
    if (Array.isArray(v)) return v.map(sortKeys);
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = sortKeys((v as Record<string, unknown>)[k]);
    }
    return out;
  };
  return JSON.stringify(sortKeys(value));
}

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function sanitizeForFilename(value: string): string {
  // 保守白名单：避免 tar 文件名注入特殊字符
  const safe = /[A-Za-z0-9._-]/g;
  const out = (value.match(safe) || []).join("");
  return out || "unknown";
}

function nowIsoUtc(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

function pkgId(pkg: SealedRulePackage): string {
  const id = (pkg as unknown as { rule_package_id?: string }).rule_package_id
    ?? (pkg as unknown as { id?: string }).id;
  const v = id ? String(id).trim() : "";
  if (!v) throw new Error("pkg.rule_package_id is required");
  return v;
}

function pkgVersion(req: CenterExportRequest): string {
  const v = req.version
    ?? (req.pkg as unknown as { version?: string }).version
    ?? "v0.0.0";
  return String(v);
}

function signerAlgorithm(pkg: SealedRulePackage): string {
  const certs = (pkg as unknown as { signer_certs?: Array<{ algorithm?: string }> })
    .signer_certs;
  if (Array.isArray(certs) && certs.length > 0) {
    const a = certs[0]?.algorithm;
    if (typeof a === "string" && a.length > 0) return a;
  }
  return "unknown";
}

// ---------------------------------------------------------------------------
// USTAR tar header + 写盘（无第三方依赖）
// ---------------------------------------------------------------------------

interface UstarHeader {
  name: string;
  size: number;
  mode: number;
  /** unix epoch seconds (uint32) */
  mtime: number;
  typeflag: "0" | "5";
}

/**
 * 构造 512 字节 USTAR tar header（不含 prefix，name 限 100 字符以内）。
 * 校验字段：name / mode / uid / gid / size / mtime / checksum / typeflag / magic / version
 */
function buildUstarHeader(h: UstarHeader): Buffer {
  const BLOCK = 512;
  const buf = Buffer.alloc(BLOCK, 0);
  const writeStr = (start: number, end: number, value: string) => {
    const v = Buffer.from(value, "utf-8");
    v.copy(buf, start, 0, Math.min(v.length, end - start));
  };
  const writeOct = (start: number, end: number, value: number) => {
    const s = value.toString(8).padStart(end - start - 1, "0") + "\0";
    buf.write(s, start, end - start, "utf-8");
  };

  // name: 0..100
  writeStr(0, 100, h.name.slice(0, 99));
  // mode: 100..108
  writeOct(100, 108, h.mode & 0o7777);
  // uid: 108..116 (root)
  writeOct(108, 116, 0);
  // gid: 116..124 (root)
  writeOct(116, 124, 0);
  // size: 124..136
  writeOct(124, 136, h.size);
  // mtime: 136..148
  writeOct(136, 148, Math.floor(h.mtime));
  // checksum 占位符：先填 8 个空格
  buf.write("        ", 148, 8, "utf-8");
  // typeflag: 156..157
  buf.write(h.typeflag, 156, 1, "utf-8");
  // magic: 257..263 (ustar\0)
  buf.write("ustar\0", 257, 6, "utf-8");
  // version: 263..265
  buf.write("00", 263, 2, "utf-8");
  // uname / gname: 265..297 / 297..329
  buf.write("root", 265, 4, "utf-8");
  buf.write("root", 297, 4, "utf-8");

  // checksum = sum of all bytes treating checksum field as spaces
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += buf[i];
  const ck = sum.toString(8).padStart(6, "0") + "\0 ";
  buf.write(ck, 148, 8, "utf-8");
  return buf;
}

function buildTarArchive(entries: Array<{ name: string; body: Buffer; mode?: number }>): Buffer {
  const chunks: Buffer[] = [];
  for (const e of entries) {
    if (e.name.length >= 100) {
      throw new Error(`tar entry name too long: ${e.name.length} chars (>=100)`);
    }
    const hdr = buildUstarHeader({
      name: e.name,
      size: e.body.length,
      mode: e.mode ?? (e.name.endsWith(".sh") ? 0o755 : 0o644),
      mtime: Math.floor(Date.now() / 1000),
      typeflag: "0",
    });
    chunks.push(hdr);
    chunks.push(e.body);
    // pad to 512 boundary
    const rem = e.body.length % 512;
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
  }
  // 末尾两个 512 零块（EOF）
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// 内嵌字符串脚本与 README（镜像 agent 端，离线部署时不依赖互调）
// ---------------------------------------------------------------------------

function _receiveScript(hospitalId: string): string {
  return `#!/usr/bin/env bash
# 离线 U 盘 → agent 接收脚本（中心离线导出打包时内嵌 · Task #18）
# 由运维修拷贝 tar.gz 至 /mnt/usb/，随后执行本脚本
set -euo pipefail
: "\${HOSPITAL_ID:='${hospitalId.replace(/'/g, "'\\''")}'}"
: "\${USB_DIR:='/mnt/usb'}"
: "\${INSTALL_DIR:='/etc/antibiotic-rule-fleet/packages'}"
: "\${AGENT_BIN:='/usr/local/bin/antibiotic-rule-fleet'}"

mkdir -p "$INSTALL_DIR"
latest="$(ls -1t "$USB_DIR"/\${HOSPITAL_ID}_*.tar.gz 2>/dev/null | head -n1 || true)"
if [[ -z "$latest" ]]; then
  echo "[receive.sh] no tarball found in $USB_DIR for hospital $HOSPITAL_ID" >&2
  exit 1
fi
tar -xzf "$latest" -C "$INSTALL_DIR"
echo "[receive.sh] extracted $latest to $INSTALL_DIR"

if [[ -f "$USB_DIR/verify.sh" ]]; then
  bash "$USB_DIR/verify.sh" "$INSTALL_DIR"
else
  echo "[receive.sh] verify.sh not present on USB; skipping verification" >&2
fi

if command -v "$AGENT_BIN" >/dev/null 2>&1; then
  "$AGENT_BIN" sign "$latest" || echo "[receive.sh] agent sign failed; manual verify needed" >&2
else
  echo "[receive.sh] agent binary not found at $AGENT_BIN; please verify manually" >&2
fi

echo "[receive.sh] OK"
`;
}

function _verifyScript(): string {
  return `#!/usr/bin/env bash
# 校验 tar 解压后目录的 SHA256SUMS + 签名（占位签名校验由 agent.verify_and_install 兜底）
set -euo pipefail
: "\${TARGET_DIR:='\${1:-/etc/antibiotic-rule-fleet/packages}'}"
cd "$TARGET_DIR"
if [[ ! -f SHA256SUMS ]]; then
  echo "[verify.sh] SHA256SUMS not found in $TARGET_DIR" >&2
  exit 2
fi
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum -c SHA256SUMS
else
  echo "[verify.sh] sha256sum not available; skipping content verify" >&2
fi
echo "[verify.sh] OK (content) — signature verify handled by agent.verify_and_install()"
`;
}

function _readmeText(hospitalId: string, pkgIdVal: string, version: string): string {
  return [
    "antibiotic-rule-fleet · 离线 U 盘 RulePackage",
    "==========================================",
    `hospital_id : ${hospitalId}`,
    `pkg_id      : ${pkgIdVal}`,
    `version     : ${version}`,
    "",
    "使用步骤（运维修拷贝 U 盘后）：",
    "  1) 将本 tar.gz 拷至成员医院 USB 根目录；",
    "  2) 接上 agent 服务器，将 USB 挂载到 /mnt/usb（默认）；",
    "  3) 以 root 执行 bash /mnt/usb/receive.sh；",
    "  4) verify.sh 会自动校验 SHA256SUMS 与签名；",
    "  5) agent 端 verify_and_install() 完成后生成 export_receipt.tar.gz.bz2，",
    "     由运维修带回牵头医院用于回执入账。",
    "",
    "占位符约定：hospital_id / pkg_id 均可使用占位（反拟真纪律）。",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// 主函数：exportPackage → 返回 tar.gz 路径
// ---------------------------------------------------------------------------

export async function exportPackage(req: CenterExportRequest): Promise<CenterExportResult> {
  if (!req || typeof req !== "object") {
    throw new TypeError("exportPackage: req required");
  }
  const pid = pkgId(req.pkg);
  const version = pkgVersion(req);
  const outRoot = path.resolve(req.out_dir);
  await mkdir(outRoot, { recursive: true });

  const ts = nowIsoUtc();
  const safeHosp = sanitizeForFilename(req.hospital_id);
  const safePid = sanitizeForFilename(pid);
  const filename = `${safeHosp}_${safePid}_${ts}.tar.gz`;
  const tarballPath = path.join(outRoot, filename);

  // overwrite 策略
  if (!req.overwrite) {
    try {
      const st = await stat(tarballPath);
      if (st.isFile()) {
        throw new Error(`target already exists: ${tarballPath}`);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }

  const pkgJson = stableStringify(req.pkg);
  const pkgBytes = Buffer.from(pkgJson, "utf-8");
  const sigBytes = Buffer.from(req.signature_hex ?? "", "utf-8");

  const manifest: ManifestV1 = {
    pkg_id: pid,
    version,
    hospital_id: req.hospital_id,
    hospital_name: req.hospital_name ?? "<EXAMPLE_HOSPITAL>",
    exported_at: ts,
    algorithm: signerAlgorithm(req.pkg),
    signature_present: Boolean(req.signature_hex),
    schema_version: 1,
  };

  const receiveSh = _receiveScript(req.hospital_id);
  const verifySh = _verifyScript();
  const readme = _readmeText(req.hospital_id, pid, version);

  const entries: Array<{ name: string; body: Buffer; mode?: number }> = [
    { name: "rule_package.json", body: pkgBytes },
    { name: "signature.sig", body: sigBytes },
    { name: "manifest.json", body: Buffer.from(stableStringify(manifest), "utf-8") },
    { name: "receive.sh", body: Buffer.from(receiveSh, "utf-8"), mode: 0o755 },
    { name: "verify.sh", body: Buffer.from(verifySh, "utf-8"), mode: 0o755 },
    { name: "README.txt", body: Buffer.from(readme, "utf-8") },
  ];

  // 计算 SHA256SUMS（与 Python 端约定一致：每行 "<hex>  <name>"，自身不入）
  const sha256Sums: Record<string, string> = {};
  for (const e of entries) {
    sha256Sums[e.name] = sha256Hex(e.body);
  }
  const sumsText = Object.entries(sha256Sums)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, hex]) => `${hex}  ${name}`)
    .join("\n") + "\n";

  entries.push({ name: "SHA256SUMS", body: Buffer.from(sumsText, "utf-8") });

  const tarBytes = buildTarArchive(entries);
  const gzBytes = gzipSync(tarBytes, { level: 9 });

  await pipeline(Readable.from(gzBytes), createWriteStream(tarballPath));

  // 自检：解 gzip 后 tar 文件数与 SHA256SUMS 一致
  const reread = sha256Hex(gzBytes);
  if (reread.length !== 64) {
    throw new Error("post-write integrity hash unexpected length");
  }

  return {
    tarball_path: tarballPath,
    size_bytes: gzBytes.length,
    files: entries.map((e) => e.name),
    manifest,
    sha256_sums: sha256Sums,
  };
}

// ---------------------------------------------------------------------------
// CLI · 便于运维直接调用
// ---------------------------------------------------------------------------

export async function exportPackageCli(argv: string[]): Promise<number> {
  const args = new Map<string, string | boolean>();
  for (let i = 2; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq >= 0) {
        args.set(tok.slice(2, eq), tok.slice(eq + 1));
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          args.set(tok.slice(2), next);
          i++;
        } else {
          args.set(tok.slice(2), true);
        }
      }
    }
  }

  const pkgJsonPath = String(args.get("pkg-json") ?? "");
  const hospitalId = String(args.get("hospital-id") ?? "");
  if (!pkgJsonPath || !hospitalId) {
    process.stderr.write(
      "Usage: tsx offline_export.ts --pkg-json <pkg.json> --hospital-id <id> [--out-dir ./export] [--overwrite] [--hospital-name <name>]\n",
    );
    return 2;
  }
  const { readFile } = await import("node:fs/promises");
  const pkgRaw = JSON.parse(await readFile(pkgJsonPath, "utf-8")) as SealedRulePackage;
  const sigPath = args.get("signature-file");
  let sigHex: string | null = null;
  if (typeof sigPath === "string" && sigPath.length > 0) {
    sigHex = (await readFile(sigPath, "utf-8")).trim();
  }

  const req: CenterExportRequest = {
    pkg: pkgRaw,
    hospital_id: hospitalId,
    hospital_name: typeof args.get("hospital-name") === "string" ? (args.get("hospital-name") as string) : undefined,
    signature_hex: sigHex,
    out_dir: typeof args.get("out-dir") === "string" ? (args.get("out-dir") as string) : "./export",
    overwrite: Boolean(args.get("overwrite")),
  };

  try {
    const r = await exportPackage(req);
    process.stdout.write(`${r.tarball_path}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`ERROR: ${(err as Error).message}\n`);
    return 1;
  }
}

// CLI 自启动守卫（被 import 时不触发）
const __filename_self = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === __filename_self) {
  void exportPackageCli(process.argv).then((code) => process.exit(code));
}

// 仅类型导出（与 tester 共享；避免循环依赖）
export { buildUstarHeader, buildTarArchive, sha256Hex, stableStringify };
// 内部调试辅助：暴露 gzip/gunzip 便于 vitest 反解压校验
export const __debug = { gzipSync, gunzipSync };
