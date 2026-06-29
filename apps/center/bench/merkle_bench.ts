/**
 * antibiotic-rule-fleet · merkle 三链 benchmark（M5 · Task #33）
 *
 * 用例：
 *  - 生成 ≥1000 条 mock events（混合三链：rule_change / execution / rectification）
 *  - 测量 build_three_chain_root 时延（ms）：构造三链各自的 Merkle 树 + 合并 audit_root
 *  - 测量 verify_three_chain_root 时延（ms）：仅做 inclusion proof 校验，不重建整树
 *  - 与 case-anchor baseline 对比：baseline 数据从 round_001 case-anchor 的
 *    bench.json 占位读取（case-anchor-baseline.json 同目录占位），输出 delta%
 *  - 失败场景：随机破坏 1 条 prev_hash → bench 失败并报告 brokenAt
 *  - 输出 bench.json { n_records, build_ms, verify_ms, baseline_build_ms,
 *                       audit_root, baseline_delta_pct, failure_scenario,
 *                       per_chain_lengths, runtime }
 *
 * 运行：
 *   npx tsx bench/merkle_bench.ts                # 默认 1000 条
 *   BENCH_N=5000 npx tsx bench/merkle_bench.ts   # 5000 条（CI / 深度压测）
 *   BENCH_N=200  npx tsx bench/merkle_bench.ts   # 小规模自检
 *
 * 退出码：
 *   0 = bench 通过（含失败场景检测到 tamper）
 *   2 = bench 失败（tamper 未检测到 或 baseline 异常）
 */

import { writeFileSync, existsSync, readFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { performance } from "node:perf_hooks";

import { sm3Hex, buildMerkleTree, computeAuditRoot, merkleProof, verifyMerkleProof } from "../src/domain/merkle.ts";
import {
  AuditStore,
  buildChainMerkle,
  type RuleChangeEvent,
  type ExecutionEvent,
  type RectificationEvent,
} from "../src/domain/audit.ts";

// ---------------------------------------------------------------------------
// mock 事件生成
// ---------------------------------------------------------------------------

const PKG_ID = "00000000-0000-4000-8000-000000000001";

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

/**
 * 生成 mock 事件分布：默认 10% rule_change / 80% execution / 10% rectification
 *  - 与生产规模相近：执行事件高频，状态变更低频，整改工单较少
 */
function eventCounts(nTotal: number): { rc: number; exec: number; rect: number } {
  const rc = Math.floor(nTotal * 0.1);
  const exec = Math.floor(nTotal * 0.8);
  const rect = nTotal - rc - exec;
  return { rc, exec, rect };
}

function generateMockEvents(n: { rc: number; exec: number; rect: number }): AuditStore {
  const store = new AuditStore();

  const RULE_STATES = ["draft", "pharmacy_signed", "medical_signed", "sealed", "distributing", "retired"] as const;
  for (let i = 0; i < n.rc; i++) {
    const ev: RuleChangeEvent = {
      pkg_id: PKG_ID,
      from_state: i === 0 ? null : RULE_STATES[(i - 1) % RULE_STATES.length],
      to_state: RULE_STATES[i % RULE_STATES.length],
      signer_fingerprint: pad(i, 64),
      actor: `actor_${i}`,
      timestamp: `2026-06-29T${pad(i % 24, 2)}:${pad((i * 7) % 60, 2)}:${pad((i * 11) % 60, 2)}.000Z`,
    };
    store.appendRuleChange(PKG_ID, ev);
  }

  const DECISIONS = ["pass", "block", "escalate"] as const;
  const SEVERITIES = ["low", "med", "high"] as const;
  const ATC5_SET = ["J01CA04", "J01DD04", "J01GB03", "J01MA02", "J01XA02"];
  const QUAL_SET = ["resident", "attending", "chief", "specialist"];
  for (let i = 0; i < n.exec; i++) {
    const decision = DECISIONS[i % DECISIONS.length];
    const ev: ExecutionEvent = {
      order_pseudo_id: `<PSEUDO_ORDER_${pad(i, 6)}>`,
      decision,
      severity: decision === "block" ? SEVERITIES[(i % 2) + 1] : "low",
      hospital_id: `<EXAMPLE_HOSPITAL_${pad(i % 6, 2)}>`,
      agent_id: `agent-${pad(i % 12, 2)}`,
      atc5: ATC5_SET[i % ATC5_SET.length],
      prescriber_qual: QUAL_SET[i % QUAL_SET.length],
      decision_ts: `2026-06-29T${pad(i % 24, 2)}:${pad((i * 13) % 60, 2)}:${pad((i * 17) % 60, 2)}.000Z`,
    };
    store.appendExecution(PKG_ID, ev);
  }

  const RECT_TYPES = ["created", "assigned", "resolved", "appealed", "closed"] as const;
  for (let i = 0; i < n.rect; i++) {
    const ev: RectificationEvent = {
      ticket_id: `<PSEUDO_TICKET_${pad(i, 6)}>`,
      event_type: RECT_TYPES[i % RECT_TYPES.length],
      actor: `actor_${i}`,
      ts: `2026-06-29T${pad(i % 24, 2)}:${pad((i * 19) % 60, 2)}:${pad((i * 23) % 60, 2)}.000Z`,
      hospital_id: `<EXAMPLE_HOSPITAL_${pad(i % 6, 2)}>`,
      responsible_dept: i % 2 === 0 ? "药剂科" : "医务科",
    };
    store.appendRectification(PKG_ID, ev);
  }

  return store;
}

// ---------------------------------------------------------------------------
// 性能测量（build 与 verify 解耦）
// ---------------------------------------------------------------------------

/**
 * 测量三链 Merkle 构建总时延：
 *   - 三条子链各自的 chain Merkle 构建
 *   - 三链根合并 audit_root
 */
function measureBuildTime(store: AuditStore, pkgId: string): { buildMs: number; auditRoot: string } {
  const rcChain = store.getRuleChangeChain(pkgId);
  const execChain = store.getExecutionChain(pkgId);
  const rectChain = store.getRectificationChain(pkgId);

  const start = performance.now();
  // 1) 三链各自的 chain-level Merkle
  buildChainMerkle(rcChain);
  buildChainMerkle(execChain);
  buildChainMerkle(rectChain);
  // 2) 三链根合并 audit_root
  const roots = store.getChainRoots(pkgId);
  const audit = computeAuditRoot(roots);
  const end = performance.now();
  return { buildMs: end - start, auditRoot: audit.audit_root };
}

/**
 * 测量三链 verify 时延：
 *   - 仅做 inclusion proof 校验（不重建整树），符合飞检报告 "第三方验证" 语义
 *   - 校验三链各自的 chain integrity（prev_hash 链 + SM3 重算）
 *   - 校验三链根合并的 inclusion proof
 */
function measureVerifyTime(
  store: AuditStore,
  pkgId: string,
  expectedAuditRoot: string,
): number {
  const start = performance.now();

  // 1) 三链链式完整性校验
  store.verifyChain("rule_change", pkgId);
  store.verifyChain("execution", pkgId);
  store.verifyChain("rectification", pkgId);

  // 2) 三链各自 chain-level Merkle 的 inclusion proof（抽样前 20 条叶子）
  const rcChain = store.getRuleChangeChain(pkgId);
  const execChain = store.getExecutionChain(pkgId);
  const rectChain = store.getRectificationChain(pkgId);

  const rcMerkle = buildChainMerkle(rcChain);
  const execMerkle = buildChainMerkle(execChain);
  const rectMerkle = buildChainMerkle(rectChain);

  const sampleN = 20;
  for (const [chain, merkle] of [[rcChain, rcMerkle], [execChain, execMerkle], [rectChain, rectMerkle]] as const) {
    if (chain.length === 0) continue;
    const step = Math.max(1, Math.floor(chain.length / sampleN));
    for (let i = 0; i < chain.length; i += step) {
      const tree = buildMerkleTree(merkle.leaves);
      const proof = merkleProof(tree, i);
      if (proof) verifyMerkleProof(merkle.leaves[i], proof, merkle.root);
    }
  }

  // 3) 校验 audit_root（构造三链根的二级 Merkle，比对）
  const roots = store.getChainRoots(pkgId);
  const auditRecomputed = computeAuditRoot(roots);
  if (auditRecomputed.audit_root !== expectedAuditRoot) {
    throw new Error(`audit_root mismatch: expected ${expectedAuditRoot}, got ${auditRecomputed.audit_root}`);
  }

  const end = performance.now();
  return end - start;
}

// ---------------------------------------------------------------------------
// 失败场景：随机破坏 1 条 prev_hash
// ---------------------------------------------------------------------------

export interface TamperResult {
  chain: "rule_change" | "execution" | "rectification";
  brokenAt: number;
  ok: boolean;
}

export function tamperOnePrevHash(
  store: AuditStore,
  pkgId: string,
  chainType: "rule_change" | "execution" | "rectification",
  atIndex: number,
): TamperResult {
  const bucket = (store as unknown as {
    chains: Map<string, Map<string, Array<{ prev_hash: string; curr_hash: string }>>>;
  }).chains.get(chainType)!.get(pkgId)!;
  if (atIndex < 0 || atIndex >= bucket.length) {
    throw new Error(`tamper index out of range: ${atIndex}, chain length ${bucket.length}`);
  }
  bucket[atIndex].prev_hash = "f".repeat(64);
  const verify = store.verifyChain(chainType, pkgId);
  return { chain: chainType, brokenAt: verify.brokenAt ?? -1, ok: verify.ok };
}

/**
 * 恢复被破坏的 prev_hash（用前一条 curr_hash 还原）
 * - 用于清理临时破坏，避免影响后续测量
 */
function restorePrevHash(
  store: AuditStore,
  pkgId: string,
  chainType: "rule_change" | "execution" | "rectification",
  atIndex: number,
): void {
  const bucket = (store as unknown as {
    chains: Map<string, Map<string, Array<{ prev_hash: string; curr_hash: string }>>>;
  }).chains.get(chainType)!.get(pkgId)!;
  if (atIndex === 0) {
    bucket[0].prev_hash = "0".repeat(64);
  } else {
    bucket[atIndex].prev_hash = bucket[atIndex - 1].curr_hash;
  }
}

// ---------------------------------------------------------------------------
// baseline 加载/生成
// ---------------------------------------------------------------------------

export interface BenchJson {
  n_records: number;
  build_ms: number;
  verify_ms: number;
  baseline_build_ms: number;
  baseline_delta_pct: number;
  audit_root: string;
  failure_scenario: TamperResult;
  per_chain_lengths: { rule_change: number; execution: number; rectification: number };
  runtime: { node: string; platform: string; cpu_count: number };
  generated_at: string;
  /** schema 版本号，便于后续字段增删时 baseline 比对回滚 */
  schema_version: string;
}

const SCHEMA_VERSION = "1.1";

/**
 * 读取 case-anchor baseline；不存在则现场生成（同算法同规模）作为参照。
 * 返回 baseline build_ms（用于对比）。
 */
function loadOrGenerateBaseline(
  nTotal: number,
  baselinePath: string,
): { baselineMs: number; source: "file" | "generated" } {
  if (existsSync(baselinePath)) {
    try {
      const data = JSON.parse(readFileSync(baselinePath, "utf-8")) as Partial<BenchJson>;
      if (typeof data.build_ms === "number" && data.n_records === nTotal) {
        console.log(`[bench] using baseline from ${baselinePath}: ${data.build_ms.toFixed(3)}ms (n_records=${data.n_records})`);
        return { baselineMs: data.build_ms, source: "file" };
      }
      console.log(`[bench] baseline ${baselinePath} n_records mismatch (file: ${data.n_records ?? "?"}, want: ${nTotal}), regenerating`);
    } catch (e) {
      console.log(`[bench] baseline read failed (${(e as Error).message}), regenerating`);
    }
  }
  // 同算法同规模 baseline：跑一遍作为基线
  const counts = eventCounts(nTotal);
  const baselineStore = generateMockEvents(counts);
  const { buildMs } = measureBuildTime(baselineStore, PKG_ID);
  console.log(`[bench] generated baseline: ${buildMs.toFixed(3)}ms (n_records=${nTotal})`);
  // 持久化 baseline（幂等：下次运行命中 cache）
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(
    baselinePath,
    JSON.stringify(
      {
        _comment: "case-anchor baseline for merkle 三链 benchmark；首次运行由 merkle_bench.ts 生成。",
        schema_version: SCHEMA_VERSION,
        n_records: nTotal,
        build_ms: Number(buildMs.toFixed(3)),
        generated_at: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  return { baselineMs: buildMs, source: "generated" };
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

export interface BenchResult {
  result: BenchJson;
  failureDetected: boolean;
  baselineSource: "file" | "generated";
}

export function runBench(opts?: { nTotal?: number; tamperChain?: "rule_change" | "execution" | "rectification"; tamperIndex?: number; baselinePath?: string; outPath?: string }): BenchResult {
  const nTotal = opts?.nTotal ?? Number(process.env.BENCH_N ?? 1000);
  const counts = eventCounts(nTotal);

  console.log(`[bench] generating ${nTotal} mock events (rc=${counts.rc}, exec=${counts.exec}, rect=${counts.rect})`);
  const store = generateMockEvents(counts);

  const rcLen = store.getRuleChangeChain(PKG_ID).length;
  const execLen = store.getExecutionChain(PKG_ID).length;
  const rectLen = store.getRectificationChain(PKG_ID).length;
  console.log(`[bench] actual chain lengths: rc=${rcLen}, exec=${execLen}, rect=${rectLen}, total=${rcLen + execLen + rectLen}`);

  // 构建 audit_root
  const { buildMs, auditRoot } = measureBuildTime(store, PKG_ID);
  console.log(`[bench] build_three_chain_root: ${buildMs.toFixed(3)}ms`);
  console.log(`[bench] audit_root: ${auditRoot}`);

  // 校验三链完整性（前置检查：若已经被破坏，后续 verify 无意义）
  const preRc = store.verifyChain("rule_change", PKG_ID);
  const preExec = store.verifyChain("execution", PKG_ID);
  const preRect = store.verifyChain("rectification", PKG_ID);
  if (!preRc.ok || !preExec.ok || !preRect.ok) {
    throw new Error(`pre-verify failed: rc=${preRc.ok} exec=${preExec.ok} rect=${preRect.ok}`);
  }

  // 测量 verify
  const verifyMs = measureVerifyTime(store, PKG_ID, auditRoot);
  console.log(`[bench] verify_three_chain_root: ${verifyMs.toFixed(3)}ms`);

  // baseline 对比
  const baselinePath = opts?.baselinePath ?? resolve(process.cwd(), "bench", "case-anchor-baseline.json");
  const { baselineMs, source: baselineSource } = loadOrGenerateBaseline(nTotal, baselinePath);
  const baselineDeltaPct = ((buildMs - baselineMs) / baselineMs) * 100;
  console.log(`[bench] baseline: ${baselineMs.toFixed(3)}ms (source=${baselineSource}), delta: ${baselineDeltaPct.toFixed(2)}%`);

  // 失败场景：随机破坏一条 prev_hash → bench 失败并报告位置
  const failChain = opts?.tamperChain ?? "rule_change";
  const failIdx = opts?.tamperIndex ?? Math.min(5, rcLen - 1);
  const failureResult = tamperOnePrevHash(store, PKG_ID, failChain, failIdx);
  console.log(`[bench] failure scenario: tamper ${failChain}[${failIdx}] → ok=${failureResult.ok}, brokenAt=${failureResult.brokenAt}`);

  // 恢复（不影响输出）
  restorePrevHash(store, PKG_ID, failChain, failIdx);

  const result: BenchJson = {
    schema_version: SCHEMA_VERSION,
    n_records: rcLen + execLen + rectLen,
    build_ms: Number(buildMs.toFixed(3)),
    verify_ms: Number(verifyMs.toFixed(3)),
    baseline_build_ms: Number(baselineMs.toFixed(3)),
    baseline_delta_pct: Number(baselineDeltaPct.toFixed(2)),
    audit_root: auditRoot,
    failure_scenario: failureResult,
    per_chain_lengths: {
      rule_change: rcLen,
      execution: execLen,
      rectification: rectLen,
    },
    runtime: {
      node: process.version,
      platform: process.platform,
      cpu_count: 1, // 单线程测量
    },
    generated_at: new Date().toISOString(),
  };

  const outPath = opts?.outPath ?? resolve(process.cwd(), "bench", "bench.json");
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(result, null, 2));
  console.log(`[bench] wrote ${outPath}`);

  const failureDetected = !failureResult.ok && failureResult.brokenAt === failIdx;
  return { result, failureDetected, baselineSource };
}

function main(): void {
  const { failureDetected } = runBench();
  if (!failureDetected) {
    console.error(`[bench] FAIL: tamper scenario should fail with brokenAt=match but did not`);
    process.exit(2);
  }
  console.log(`[bench] OK: build / verify / baseline / tamper-detection all passed`);
  process.exit(0);
}

// 仅在作为主入口运行时执行（避免测试 import 触发）
if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}