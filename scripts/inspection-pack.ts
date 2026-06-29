/**
 * antibiotic-rule-fleet · 飞检就绪报告 CLI 导出（M5 · Task #32）
 *
 * 用法：
 *   tsx scripts/inspection-pack.ts \
 *     --pkg-id 22222222-2222-4222-8222-222222222222 \
 *     --version v2026.27 \
 *     --out-dir reports/inspection-sample/v2026.27 \
 *     [--n-exec 500] [--n-rule 50] [--n-rect 50] [--include-csv]
 *
 * 行为：
 *  1. 构造内存 AuditStore，写入 mock 三链事件（数量可调）
 *  2. 调用 generateInspectionPack 生成三件套
 *  3. 写盘：inspection-pack.jsonld / inspection-pack.pdf / inspection-pack.zip + manifest.json
 *  4. ZIP 内自带 SHA256SUMS（e2e 自校验）
 *
 * 退出码：
 *   0  成功
 *   2  参数错误 / 写盘失败
 *
 * 反拟真纪律：所有 patient/order/ticket ID 用 <PSEUDO_…> 占位；禁止写真实住院号 / 批号。
 */

import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { argv, exit } from "node:process";

import { generateInspectionPack, type InspectionPackManifest } from "../apps/center/src/domain/inspection-pack.ts";
import { AuditStore, type ExecutionEvent, type RuleChangeEvent, type RectificationEvent } from "../apps/center/src/domain/audit.ts";

// ---------------------------------------------------------------------------
// CLI 参数解析（手写，避免引入 commander / yargs）
// ---------------------------------------------------------------------------

interface CliArgs {
  pkg_id: string;
  version: string;
  out_dir: string;
  n_exec: number;
  n_rule: number;
  n_rect: number;
  include_csv: boolean;
  ddd_table_version: string;
  effective_at: string;
  source_template_ref: string;
}

function parseArgs(args: string[]): CliArgs {
  const out: CliArgs = {
    pkg_id: "",
    version: "v2026.27",
    out_dir: "reports/inspection-sample/v2026.27",
    n_exec: 500,
    n_rule: 50,
    n_rect: 50,
    include_csv: true,
    ddd_table_version: "v2026.10",
    effective_at: new Date().toISOString(),
    source_template_ref: "guo-wei-ban-yi-fa-2017-10",
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    switch (a) {
      case "--pkg-id":
        out.pkg_id = args[++i] ?? "";
        break;
      case "--version":
        out.version = args[++i] ?? out.version;
        break;
      case "--out-dir":
        out.out_dir = args[++i] ?? out.out_dir;
        break;
      case "--n-exec":
        out.n_exec = Number(args[++i] ?? out.n_exec);
        break;
      case "--n-rule":
        out.n_rule = Number(args[++i] ?? out.n_rule);
        break;
      case "--n-rect":
        out.n_rect = Number(args[++i] ?? out.n_rect);
        break;
      case "--no-csv":
        out.include_csv = false;
        break;
      case "--include-csv":
        out.include_csv = true;
        break;
      case "--ddd-version":
        out.ddd_table_version = args[++i] ?? out.ddd_table_version;
        break;
      case "--effective-at":
        out.effective_at = args[++i] ?? out.effective_at;
        break;
      case "--source-template":
        out.source_template_ref = args[++i] ?? out.source_template_ref;
        break;
      case "--help":
      case "-h":
        printHelp();
        exit(0);
        break;
      default:
        // 静默忽略未知 flag（允许 npx 调用加额外参数）
        break;
    }
  }
  if (!out.pkg_id) {
    // 提供一个稳定 demo 默认值，方便 CI 直接调用
    out.pkg_id = "22222222-2222-4222-8222-222222222222";
    process.stderr.write("[cli] --pkg-id 未指定，使用 demo 默认值\n");
  }
  return out;
}

function printHelp(): void {
  process.stdout.write(
    [
      "antibiotic-rule-fleet 飞检就绪报告 CLI（M5）",
      "",
      "用法：",
      "  tsx scripts/inspection-pack.ts [options]",
      "",
      "选项：",
      "  --pkg-id <uuid>           Rule Package 标识（必填；缺省走 demo 默认）",
      "  --version <semver>        Rule Package 版本（默认 v2026.27）",
      "  --out-dir <path>          输出目录（默认 reports/inspection-sample/v2026.27）",
      "  --n-exec <n>              mock 执行链事件数（默认 500）",
      "  --n-rule <n>              mock 规则变更链事件数（默认 50）",
      "  --n-rect <n>              mock 整改链事件数（默认 50）",
      "  --include-csv | --no-csv  是否包含 events.csv（默认 include）",
      "  --ddd-version <v>         DDD 表版本（默认 v2026.10）",
      "  --effective-at <iso>      生效时间（默认 now）",
      "  --source-template <ref>   模板来源（默认 guo-wei-ban-yi-fa-2017-10）",
      "  -h, --help                显示帮助",
      "",
    ].join("\n"),
  );
}

// ---------------------------------------------------------------------------
// Mock 三链事件生成
// ---------------------------------------------------------------------------

function pad(n: number, w: number): string {
  return String(n).padStart(w, "0");
}

function populateStore(
  store: AuditStore,
  pkgId: string,
  n: { rule: number; exec: number; rect: number },
): void {
  for (let i = 0; i < n.rule; i++) {
    const ev: RuleChangeEvent = {
      pkg_id: pkgId,
      from_state: i === 0 ? null : "draft",
      to_state: i % 3 === 0 ? "pharmacy_signed" : i % 3 === 1 ? "sealed" : "distributing",
      signer_fingerprint: "f".repeat(64),
      actor: i % 2 === 0 ? "pharmacy_director" : "medical_director",
      timestamp: `2026-06-29T${pad(i % 24, 2)}:${pad(i % 60, 2)}:00.000Z`,
    };
    store.appendRuleChange(pkgId, ev);
  }
  for (let i = 0; i < n.exec; i++) {
    const decision: ExecutionEvent["decision"] =
      i % 5 === 0 ? "block" : i % 11 === 0 ? "escalate" : "pass";
    const severity: ExecutionEvent["severity"] =
      i % 5 === 0 ? "high" : i % 11 === 0 ? "med" : "low";
    const ev: ExecutionEvent = {
      order_pseudo_id: `<PSEUDO_ORDER_${i}>`,
      decision,
      severity,
      hospital_id: `<EXAMPLE_HOSPITAL_${i % 6}>`,
      agent_id: `agent-${pad(i % 12, 2)}`,
      atc5: "J01CA04",
      prescriber_qual: "resident",
      decision_ts: `2026-06-29T${pad(i % 24, 2)}:${pad(i % 60, 2)}:${pad(i % 60, 2)}.000Z`,
    };
    store.appendExecution(pkgId, ev);
  }
  for (let i = 0; i < n.rect; i++) {
    const ev: RectificationEvent = {
      ticket_id: `<PSEUDO_TICKET_${i}>`,
      event_type:
        i % 4 === 0
          ? "created"
          : i % 4 === 1
            ? "assigned"
            : i % 4 === 2
              ? "appealed"
              : "resolved",
      actor: "pharmacy_director",
      ts: `2026-06-29T${pad(i % 24, 2)}:${pad(i % 60, 2)}:00.000Z`,
      hospital_id: `<EXAMPLE_HOSPITAL_${i % 6}>`,
      responsible_dept: i % 2 === 0 ? "药剂科" : "医务科",
    };
    store.appendRectification(pkgId, ev);
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function main(): void {
  const args = parseArgs(argv.slice(2));
  process.stdout.write(`[cli] pkg_id = ${args.pkg_id}\n`);
  process.stdout.write(`[cli] version = ${args.version}\n`);
  process.stdout.write(
    `[cli] events = rule:${args.n_rule} exec:${args.n_exec} rect:${args.n_rect}\n`,
  );

  // 1) 构造 AuditStore
  const store = new AuditStore();
  populateStore(store, args.pkg_id, {
    rule: args.n_rule,
    exec: args.n_exec,
    rect: args.n_rect,
  });

  // 2) 生成 pack（CLI 用 audit_root 作为 package_hash_sm3 占位首次生成后回填）
  const t0 = Date.now();
  // 占位 package_hash_sm3：CLI 无真实签名包，用 64 个 0 作 placeholder
  const placeholderHash = "0".repeat(64);
  const firstPass = generateInspectionPack({
    pkg_id: args.pkg_id,
    rule_package: {
      rule_package_id: args.pkg_id,
      version: args.version,
      ddd_table_version: args.ddd_table_version,
      effective_at: args.effective_at,
      source_template_ref: args.source_template_ref,
      package_hash_sm3: placeholderHash,
    },
    signer_certs: [
      {
        role: "pharmacy_director",
        signer_id: "PD001",
        display_name: "药学主任A",
        cert_fingerprint: "c".repeat(64),
        algorithm: "sm2",
        signed_at: args.effective_at,
      },
      {
        role: "medical_director",
        signer_id: "MD001",
        display_name: "医务主任A",
        cert_fingerprint: "d".repeat(64),
        algorithm: "sm2",
        signed_at: args.effective_at,
      },
    ],
    store,
    include_events_csv: args.include_csv,
  });
  // 用真实 audit_root 回填 package_hash_sm3 后再次生成（保证 JSON-LD 与 PDF 封面一致）
  const finalPack = generateInspectionPack({
    pkg_id: args.pkg_id,
    rule_package: {
      rule_package_id: args.pkg_id,
      version: args.version,
      ddd_table_version: args.ddd_table_version,
      effective_at: args.effective_at,
      source_template_ref: args.source_template_ref,
      package_hash_sm3: firstPass.manifest.audit_root,
    },
    signer_certs: [
      {
        role: "pharmacy_director",
        signer_id: "PD001",
        display_name: "药学主任A",
        cert_fingerprint: "c".repeat(64),
        algorithm: "sm2",
        signed_at: args.effective_at,
      },
      {
        role: "medical_director",
        signer_id: "MD001",
        display_name: "医务主任A",
        cert_fingerprint: "d".repeat(64),
        algorithm: "sm2",
        signed_at: args.effective_at,
      },
    ],
    store,
    include_events_csv: args.include_csv,
  });
  const elapsedMs = Date.now() - t0;
  // 引用 firstPass 防止无 console 告警
  void firstPass;

  // 3) 写盘
  const outDirAbs = resolve(args.out_dir);
  if (!existsSync(outDirAbs)) mkdirSync(outDirAbs, { recursive: true });

  const jsonldPath = resolve(outDirAbs, "inspection-pack.jsonld");
  const pdfPath = resolve(outDirAbs, "inspection-pack.pdf");
  const zipPath = resolve(outDirAbs, "inspection-pack.zip");
  const manifestPath = resolve(outDirAbs, "manifest.json");

  // 确保中间目录都建立
  for (const p of [jsonldPath, pdfPath, zipPath, manifestPath]) {
    if (!existsSync(dirname(p))) mkdirSync(dirname(p), { recursive: true });
  }

  writeFileSync(jsonldPath, finalPack.jsonld, "utf-8");
  writeFileSync(pdfPath, finalPack.pdf);
  writeFileSync(zipPath, finalPack.zip);
  writeFileSync(
    manifestPath,
    JSON.stringify(
      { manifest: finalPack.manifest, generated_by: "scripts/inspection-pack.ts" },
      null,
      2,
    ),
    "utf-8",
  );

  // 4) 打印摘要
  const m: InspectionPackManifest = finalPack.manifest;
  process.stdout.write(`[cli] generated in ${elapsedMs}ms\n`);
  process.stdout.write(`[cli] audit_root         = ${m.audit_root}\n`);
  process.stdout.write(`[cli] three_chain_roots  = ${JSON.stringify(m.three_chain_roots)}\n`);
  process.stdout.write(`[cli] chain_lengths      = ${JSON.stringify(m.chain_lengths)}\n`);
  process.stdout.write(`[cli] signer_fingerprints = ${m.signer_fingerprints.length}\n`);
  process.stdout.write(`[cli] files:\n`);
  process.stdout.write(`  - ${jsonldPath}  (${m.jsonld_size} bytes)\n`);
  process.stdout.write(`  - ${pdfPath}  (${m.pdf_size} bytes)\n`);
  process.stdout.write(`  - ${zipPath}  (${m.zip_size} bytes)\n`);
  process.stdout.write(`  - ${manifestPath}\n`);
  process.stdout.write(`[cli] OK\n`);

  exit(0);
}

// 仅在作为主入口运行时执行（vitest import 不触发）
if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (e) {
    process.stderr.write(`[cli] FAIL: ${(e as Error).message}\n`);
    exit(2);
  }
}

export { main, parseArgs, populateStore };
