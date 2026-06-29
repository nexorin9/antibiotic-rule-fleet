/**
 * antibiotic-rule-fleet · merkle + 三链审计 + 飞检报告 测试（M5）
 *
 * ≥5 tests covering:
 *  1. happy: SM3 of empty Sm3Stream matches SM3("")
 *  2. happy: buildMerkleTree single-leaf → root == leaf
 *  3. happy: 3-leaf Merkle + odd-last RFC 6962 行为
 *  4. happy: 5-leaf tree + merkleProof + verifyMerkleProof roundtrip
 *  5. happy: 3-chain audit root + chain append + chain verify
 *  6. happy: tampering one chain event → verifyChain ok=false
 *  7. happy: generateInspectionPack 三件套完整、JSON-LD schema 完整、ZIP 自校验
 *  8. 异常: EmptyMerkleInputError on empty leaves
 *  9. 异常: InvalidLeafHashError on bad hex
 *  10. happy: ≥500 events end-to-end (jsonld/pdf/zip) without crash
 *  11. happy: parseZip roundtrip — 解析 ZIP 后文件 CRC 匹配 SHA256SUMS
 */

import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";

import {
  Sm3Stream,
  sm3Hex,
  buildMerkleTree,
  merkleProof,
  verifyMerkleProof,
  computeAuditRoot,
  EmptyMerkleInputError,
  InvalidLeafHashError,
} from "../src/domain/merkle.ts";
import {
  AuditStore,
  buildChainMerkle,
  ChainIntegrityError,
  type RuleChangeEvent,
  type ExecutionEvent,
  type RectificationEvent,
} from "../src/domain/audit.ts";
import {
  generateInspectionPack,
  parseZip,
  crc32,
  buildZip,
  type InspectionPackInput,
} from "../src/domain/inspection-pack.ts";

const fixturePkg = {
  pkg_id: "11111111-1111-4111-8111-111111111111",
  rule_package: {
    rule_package_id: "11111111-1111-4111-8111-111111111111",
    version: "v2026.27",
    ddd_table_version: "v2026.10",
    effective_at: "2026-07-01T00:00:00+08:00",
    source_template_ref: "guo-wei-ban-yi-fa-2017-10",
    package_hash_sm3: "deadbeef".repeat(8),
  },
  signer_certs: [
    {
      role: "pharmacy_director",
      signer_id: "PD001",
      display_name: "药学主任A",
      cert_fingerprint: "a".repeat(64),
      algorithm: "sm2",
      signed_at: "2026-06-29T10:00:00.000Z",
    },
    {
      role: "medical_director",
      signer_id: "MD001",
      display_name: "医务主任A",
      cert_fingerprint: "b".repeat(64),
      algorithm: "sm2",
      signed_at: "2026-06-29T10:05:00.000Z",
    },
  ],
  store: new AuditStore(),
  generated_at: "2026-06-29T12:00:00.000Z",
} satisfies InspectionPackInput;

function populateStore(store: AuditStore, pkgId: string, n: { rc?: number; exec?: number; rect?: number }): void {
  const rc = n.rc ?? 3;
  for (let i = 0; i < rc; i++) {
    const ev: RuleChangeEvent = {
      pkg_id: pkgId,
      from_state: i === 0 ? null : "draft",
      to_state: "pharmacy_signed",
      signer_fingerprint: "f".repeat(64),
      actor: "pharmacy_director",
      timestamp: `2026-06-29T${String(10 + i).padStart(2, "0")}:00:00.000Z`,
    };
    store.appendRuleChange(pkgId, ev);
  }
  const ex = n.exec ?? 5;
  for (let i = 0; i < ex; i++) {
    const ev: ExecutionEvent = {
      order_pseudo_id: `<PSEUDO_ORDER_${i}>`,
      decision: i % 3 === 0 ? "block" : "pass",
      severity: i % 3 === 0 ? "high" : "low",
      hospital_id: "<EXAMPLE_HOSPITAL_ID>",
      agent_id: "agent-01",
      atc5: "J01CA04",
      prescriber_qual: "resident",
      decision_ts: `2026-06-29T${String(10 + i).padStart(2, "0")}:30:00.000Z`,
    };
    store.appendExecution(pkgId, ev);
  }
  const rt = n.rect ?? 2;
  for (let i = 0; i < rt; i++) {
    const ev: RectificationEvent = {
      ticket_id: `<PSEUDO_TICKET_${i}>`,
      event_type: i === 0 ? "created" : "resolved",
      actor: "pharmacy_director",
      ts: `2026-06-29T${String(11 + i).padStart(2, "0")}:00:00.000Z`,
      hospital_id: "<EXAMPLE_HOSPITAL_ID>",
      responsible_dept: "药剂科",
    };
    store.appendRectification(pkgId, ev);
  }
}

describe("sm3 / merkle primitives", () => {
  it("happy: empty Sm3Stream.digest matches sm3('') ", () => {
    expect(new Sm3Stream().digest()).toBe(sm3Hex(""));
  });

  it("happy: single-leaf Merkle tree → root == leaf", () => {
    const leaf = sm3Hex("only-event");
    const tree = buildMerkleTree([leaf]);
    expect(tree.root).toBe(leaf);
    expect(tree.height).toBe(1);
    expect(tree.leaves).toEqual([leaf]);
  });

  it("happy: 3-leaf Merkle handles odd-last duplication (RFC 6962 style)", () => {
    const a = sm3Hex("a");
    const b = sm3Hex("b");
    const c = sm3Hex("c");
    const tree = buildMerkleTree([a, b, c]);
    // 第二层: [SM3(a+b), SM3(c+c)], 根: SM3(SM3(a+b) + SM3(c+c))
    const expected = sm3Hex(sm3Hex(a + b) + sm3Hex(c + c));
    expect(tree.root).toBe(expected);
    expect(tree.height).toBe(3);
  });

  it("happy: 5-leaf tree + merkleProof + verifyMerkleProof roundtrip", () => {
    const leaves = ["a", "b", "c", "d", "e"].map((s) => sm3Hex(s));
    const tree = buildMerkleTree(leaves);
    for (let i = 0; i < leaves.length; i++) {
      const proof = merkleProof(tree, i);
      expect(proof).not.toBeNull();
      expect(verifyMerkleProof(leaves[i], proof!, tree.root)).toBe(true);
    }
  });

  it("异常: EmptyMerkleInputError on empty leaves", () => {
    expect(() => buildMerkleTree([])).toThrowError(EmptyMerkleInputError);
  });

  it("异常: InvalidLeafHashError on bad hex", () => {
    expect(() => buildMerkleTree(["not-hex"])).toThrowError(InvalidLeafHashError);
    expect(() => buildMerkleTree(["a".repeat(63)])).toThrowError(InvalidLeafHashError);
  });
});

describe("three-chain audit store", () => {
  it("happy: append events + chain integrity verify + audit_root 三链合并", () => {
    const store = new AuditStore();
    const pkgId = fixturePkg.pkg_id;
    populateStore(store, pkgId, { rc: 3, exec: 5, rect: 2 });

    expect(store.verifyChain("rule_change", pkgId).ok).toBe(true);
    expect(store.verifyChain("execution", pkgId).ok).toBe(true);
    expect(store.verifyChain("rectification", pkgId).ok).toBe(true);

    const roots = store.getChainRoots(pkgId);
    expect(roots.rule_change_root).toMatch(/^[0-9a-f]{64}$/);
    expect(roots.execution_root).toMatch(/^[0-9a-f]{64}$/);
    expect(roots.rectification_root).toMatch(/^[0-9a-f]{64}$/);

    const audit = store.computeAuditRootFor(pkgId);
    expect(audit.audit_root).toMatch(/^[0-9a-f]{64}$/);
    // 3 leaves: [a,b,c] → layer2 [sm3(a+b), sm3(c+c)] → root sm3(...) = 3 levels
    expect(audit.three_chain_merkle_tree.height).toBe(3);

    // 全链 Merkle 构建
    const rcMerkle = buildChainMerkle(store.getRuleChangeChain(pkgId));
    expect(rcMerkle.height).toBeGreaterThan(1);
    expect(rcMerkle.leaves).toHaveLength(3);
  });

  it("happy: tampering one chain event → verifyChain ok=false at correct seq", () => {
    const store = new AuditStore();
    const pkgId = fixturePkg.pkg_id;
    populateStore(store, pkgId, { rc: 3, exec: 5, rect: 2 });

    // 直接篡改 hash（绕过 append）
    const arr = (store as unknown as {
      chains: Map<string, Map<string, unknown[]>>;
    }).chains.get("rule_change")!.get(pkgId)! as Array<{
      seq: number;
      prev_hash: string;
      curr_hash: string;
      payload: unknown;
    }>;
    arr[1].curr_hash = "f".repeat(64);
    const verify = store.verifyChain("rule_change", pkgId);
    expect(verify.ok).toBe(false);
    expect(verify.brokenAt).toBe(1);
  });

  it("happy: chain integrity 包含 prev_hash 与前一条 curr_hash 校验", () => {
    const store = new AuditStore();
    const pkgId = fixturePkg.pkg_id;
    populateStore(store, pkgId, { rc: 3, exec: 5, rect: 2 });

    // 直接破坏 prev_hash 链
    const arr = (store as unknown as {
      chains: Map<string, Map<string, unknown[]>>;
    }).chains.get("execution")!.get(pkgId)! as Array<{
      seq: number;
      prev_hash: string;
      curr_hash: string;
      payload: unknown;
    }>;
    arr[2].prev_hash = "0".repeat(64);
    const verify = store.verifyChain("execution", pkgId);
    expect(verify.ok).toBe(false);
    expect(verify.brokenAt).toBe(2);
  });
});

describe("inspection-pack generation", () => {
  it("happy: 三件套完整 + JSON-LD @context + @graph 完整 + ZIP 自校验", () => {
    const store = new AuditStore();
    populateStore(store, fixturePkg.pkg_id, { rc: 3, exec: 5, rect: 2 });

    const pack = generateInspectionPack({
      ...fixturePkg,
      store,
    });

    // JSON-LD
    expect(pack.jsonld).toContain("\"@context\"");
    expect(pack.jsonld).toContain("\"@graph\"");
    expect(pack.jsonld).toContain(fixturePkg.pkg_id);
    expect(pack.jsonld).toContain("RulePackage");
    expect(pack.jsonld).toContain("RuleChangeChain");
    expect(pack.jsonld).toContain("ExecutionChain");
    expect(pack.jsonld).toContain("RectificationChain");
    expect(pack.jsonld).toContain("audit_root");

    // PDF
    expect(pack.pdf.length).toBeGreaterThan(0);
    expect(pack.pdf.subarray(0, 5).toString("ascii")).toBe("%PDF-");

    // ZIP
    expect(pack.zip.length).toBeGreaterThan(0);
    expect(pack.zip[0]).toBe(0x50); // 'P'
    expect(pack.zip[1]).toBe(0x4b); // 'K'

    // Manifest
    expect(pack.manifest.pkg_id).toBe(fixturePkg.pkg_id);
    expect(pack.manifest.audit_root).toMatch(/^[0-9a-f]{64}$/);
    expect(pack.manifest.chain_lengths.rule_change).toBe(3);
    expect(pack.manifest.chain_lengths.execution).toBe(5);
    expect(pack.manifest.chain_lengths.rectification).toBe(2);
    expect(pack.manifest.signer_fingerprints).toEqual(["a".repeat(64), "b".repeat(64)]);

    // ZIP 解析 roundtrip
    const parsed = parseZip(pack.zip);
    const names = parsed.map((p) => p.name).sort();
    expect(names).toEqual(["SHA256SUMS", "events.csv", "inspection-pack.jsonld", "inspection-pack.pdf"]);

    // 验证 SHA256SUMS 与实际文件 CRC 一致
    const sumsEntry = parsed.find((p) => p.name === "SHA256SUMS")!;
    const sumsText = sumsEntry.data.toString("utf-8");
    const sumsLines = sumsText.trim().split("\n");
    for (const line of sumsLines) {
      const [sha256, name] = line.trim().split(/\s+/);
      const fileEntry = parsed.find((p) => p.name === name);
      expect(fileEntry).toBeDefined();
      const recomputed = createHash("sha256").update(fileEntry!.data).digest("hex");
      expect(recomputed).toBe(sha256);
    }
  });

  it("happy: ≥500 events end-to-end without crash", () => {
    const store = new AuditStore();
    populateStore(store, fixturePkg.pkg_id, { rc: 50, exec: 500, rect: 50 });

    const pack = generateInspectionPack({
      ...fixturePkg,
      store,
    });

    expect(pack.manifest.chain_lengths.rule_change).toBe(50);
    expect(pack.manifest.chain_lengths.execution).toBe(500);
    expect(pack.manifest.chain_lengths.rectification).toBe(50);

    // PDF 大小合理（≥10KB）
    expect(pack.pdf.length).toBeGreaterThan(10_000);
    // ZIP 大小合理（≥20KB）
    expect(pack.zip.length).toBeGreaterThan(20_000);
  });

  it("happy: include_events_csv=false 时 ZIP 不含 events.csv", () => {
    const store = new AuditStore();
    populateStore(store, fixturePkg.pkg_id, { rc: 2, exec: 3, rect: 1 });

    const pack = generateInspectionPack({
      ...fixturePkg,
      store,
      include_events_csv: false,
    });

    expect(pack.manifest.csv_sha256).toBeNull();
    expect(pack.manifest.csv_size).toBeNull();
    const parsed = parseZip(pack.zip);
    expect(parsed.find((p) => p.name === "events.csv")).toBeUndefined();
  });

  it("happy: ZIP CRC32 工具 roundtrip", () => {
    const data = Buffer.from("hello world");
    const zip = buildZip([{ name: "hello.txt", data }]);
    const parsed = parseZip(zip);
    const entry = parsed.find((p) => p.name === "hello.txt")!;
    expect(crc32(entry.data)).toBe(crc32(data));
    expect(entry.data.toString("utf-8")).toBe("hello world");
  });

  it("happy: computeAuditRoot 与手动 buildMerkleTree 三叶等效", () => {
    const a = "1".repeat(64);
    const b = "2".repeat(64);
    const c = "3".repeat(64);
    const audit = computeAuditRoot({
      rule_change_root: a,
      execution_root: b,
      rectification_root: c,
    });
    const tree = buildMerkleTree([a, b, c]);
    expect(audit.audit_root).toBe(tree.root);
  });
});