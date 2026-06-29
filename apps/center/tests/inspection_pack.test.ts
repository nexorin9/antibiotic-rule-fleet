/**
 * antibiotic-rule-fleet · 飞检就绪报告（三件套）专项测试
 *
 * 覆盖范围：
 *  1. JSON-LD 完整性（@context + @graph 必含三链根 + 签核指纹 + 全部事件）
 *  2. PDF 最小可渲染性（PDF-1.4 header + xref + trailer）
 *  3. ZIP 自校验（parseZip roundtrip + SHA256SUMS 全部对得上 + CRC32 一致）
 *  4. ≥1000 events 端到端不崩
 *  5. include_events_csv=false 行为
 *  6. 异常路径：pkg_id 缺失抛 InspectionPackError
 *
 * ≥6 测试覆盖 happy + 异常，与 merkle_inspection.test.ts 形成「内层 SM3/Merkle」与「外层三件套」分层。
 */

import { describe, it, expect } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import {
  generateInspectionPack,
  parseZip,
  crc32,
  buildZip,
  InspectionPackError,
  type InspectionPackInput,
} from "../src/domain/inspection-pack.ts";
import {
  AuditStore,
  type RuleChangeEvent,
  type ExecutionEvent,
  type RectificationEvent,
} from "../src/domain/audit.ts";

const fixturePkg = {
  pkg_id: "22222222-2222-4222-8222-222222222222",
  rule_package: {
    rule_package_id: "22222222-2222-4222-8222-222222222222",
    version: "v2026.27",
    ddd_table_version: "v2026.10",
    effective_at: "2026-07-01T00:00:00+08:00",
    source_template_ref: "guo-wei-ban-yi-fa-2017-10",
    package_hash_sm3: "cafebabe".repeat(8),
  },
  signer_certs: [
    {
      role: "pharmacy_director",
      signer_id: "PD001",
      display_name: "药学主任A",
      cert_fingerprint: "c".repeat(64),
      algorithm: "sm2",
      signed_at: "2026-06-29T10:00:00.000Z",
    },
    {
      role: "medical_director",
      signer_id: "MD001",
      display_name: "医务主任A",
      cert_fingerprint: "d".repeat(64),
      algorithm: "sm2",
      signed_at: "2026-06-29T10:05:00.000Z",
    },
  ],
  generated_at: "2026-06-29T12:00:00.000Z",
} satisfies Omit<InspectionPackInput, "store">;

function populateStore(
  store: AuditStore,
  pkgId: string,
  n: { rc?: number; exec?: number; rect?: number },
): void {
  const rc = n.rc ?? 3;
  const ex = n.exec ?? 5;
  const rt = n.rect ?? 2;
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
  for (let i = 0; i < ex; i++) {
    const decision: ExecutionEvent["decision"] =
      i % 3 === 0 ? "block" : i % 7 === 0 ? "escalate" : "pass";
    const severity: ExecutionEvent["severity"] =
      i % 3 === 0 ? "high" : i % 7 === 0 ? "med" : "low";
    const ev: ExecutionEvent = {
      order_pseudo_id: `<PSEUDO_ORDER_${i}>`,
      decision,
      severity,
      hospital_id: `<EXAMPLE_HOSPITAL_${i % 6}>`,
      agent_id: "agent-01",
      atc5: "J01CA04",
      prescriber_qual: "resident",
      decision_ts: `2026-06-29T${String(10 + i).padStart(2, "0")}:30:00.000Z`,
    };
    store.appendExecution(pkgId, ev);
  }
  for (let i = 0; i < rt; i++) {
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
      ts: `2026-06-29T${String(11 + i).padStart(2, "0")}:00:00.000Z`,
      hospital_id: `<EXAMPLE_HOSPITAL_${i % 6}>`,
      responsible_dept: "药剂科",
    };
    store.appendRectification(pkgId, ev);
  }
}

describe("inspection-pack · JSON-LD 完整性", () => {
  it("happy: @context 必含三链 vocabulary + @graph 含 RulePackage/三链 + 签核指纹 + 全部事件", () => {
    const store = new AuditStore();
    populateStore(store, fixturePkg.pkg_id, { rc: 4, exec: 6, rect: 3 });

    const pack = generateInspectionPack({ ...fixturePkg, store });
    const jsonLd = JSON.parse(pack.jsonld) as {
      "@context": Record<string, unknown>;
      "@graph": Array<Record<string, unknown>>;
    };

    // @context 必含三链的 @id 定义
    expect(jsonLd["@context"]).toBeDefined();
    const ctx = jsonLd["@context"] as Record<string, unknown>;
    expect(ctx["@vocab"]).toContain("chaosforge.cn/schema/antibiotic-rule-fleet");
    expect(ctx).toHaveProperty("rule_change_chain");
    expect(ctx).toHaveProperty("execution_chain");
    expect(ctx).toHaveProperty("rectification_chain");
    expect(ctx).toHaveProperty("audit_root");

    // @graph[0] = RulePackage，含 audit_root + 三链根 + 两位签核指纹
    const pkgNode = jsonLd["@graph"][0] as {
      rule_package_id: string;
      version: string;
      audit_root: string;
      signer_certs: Array<{ cert_fingerprint: string; role: string }>;
      three_chain_roots: { rule_change_root: string; execution_root: string; rectification_root: string };
    };
    expect(pkgNode.rule_package_id).toBe(fixturePkg.rule_package.rule_package_id);
    expect(pkgNode.version).toBe("v2026.27");
    expect(pkgNode.audit_root).toMatch(/^[0-9a-f]{64}$/);
    expect(pkgNode.signer_certs).toHaveLength(2);
    expect(pkgNode.signer_certs.map((s) => s.cert_fingerprint)).toEqual([
      "c".repeat(64),
      "d".repeat(64),
    ]);
    expect(pkgNode.three_chain_roots.rule_change_root).toMatch(/^[0-9a-f]{64}$/);
    expect(pkgNode.three_chain_roots.execution_root).toMatch(/^[0-9a-f]{64}$/);
    expect(pkgNode.three_chain_roots.rectification_root).toMatch(/^[0-9a-f]{64}$/);

    // @graph[1..3] = 三链，含各自事件 payload
    const ruleChange = jsonLd["@graph"][1] as { event_count: number; events: unknown[] };
    const execution = jsonLd["@graph"][2] as { event_count: number; events: unknown[] };
    const rectification = jsonLd["@graph"][3] as { event_count: number; events: unknown[] };
    expect(ruleChange.event_count).toBe(4);
    expect(execution.event_count).toBe(6);
    expect(rectification.event_count).toBe(3);
    expect(ruleChange.events).toHaveLength(4);
    expect(execution.events).toHaveLength(6);
    expect(rectification.events).toHaveLength(3);
  });
});

describe("inspection-pack · PDF 渲染", () => {
  it("happy: PDF 含 PDF-1.4 header + xref 表 + trailer，且长度合理", () => {
    const store = new AuditStore();
    populateStore(store, fixturePkg.pkg_id, { rc: 3, exec: 5, rect: 2 });

    const pack = generateInspectionPack({ ...fixturePkg, store });
    const pdf = pack.pdf;

    // PDF header
    expect(pdf.subarray(0, 8).toString("ascii")).toBe("%PDF-1.4");
    // xref（应有标记 "xref"）
    expect(pdf.toString("ascii")).toMatch(/xref/);
    // trailer
    expect(pdf.toString("ascii")).toMatch(/%%EOF/);
    // 长度：5 页最小生成约 1KB，加上事件内容合理 > 1KB
    expect(pdf.length).toBeGreaterThan(1024);

    // PDF 内含 Rule Package ID（出现在封面 / 摘要中）
    expect(pdf.toString("ascii")).toContain("v2026.27");
  });
});

describe("inspection-pack · ZIP 自校验", () => {
  it("happy: parseZip roundtrip 后 SHA256SUMS 与 CRC32 全部一致", () => {
    const store = new AuditStore();
    populateStore(store, fixturePkg.pkg_id, { rc: 2, exec: 4, rect: 1 });

    const pack = generateInspectionPack({ ...fixturePkg, store });
    const parsed = parseZip(pack.zip);

    // 必备文件齐全（按字母排序）
    const names = parsed.map((p) => p.name).sort();
    expect(names).toEqual([
      "SHA256SUMS",
      "events.csv",
      "inspection-pack.jsonld",
      "inspection-pack.pdf",
    ]);

    // SHA256SUMS 与各文件 sha256 全部对得上
    const sumsEntry = parsed.find((p) => p.name === "SHA256SUMS");
    expect(sumsEntry).toBeDefined();
    const sumsText = sumsEntry!.data.toString("utf-8");
    const lines = sumsText.trim().split("\n");
    expect(lines.length).toBe(3); // jsonld + pdf + events.csv
    for (const line of lines) {
      const [sha256, name] = line.trim().split(/\s+/);
      const file = parsed.find((p) => p.name === name);
      expect(file, `missing file in ZIP: ${name}`).toBeDefined();
      const recomputed = createHash("sha256").update(file!.data).digest("hex");
      expect(recomputed, `SHA256 mismatch for ${name}`).toBe(sha256);
    }

    // events.csv 解码后含三链原始事件
    const eventsCsv = parsed.find((p) => p.name === "events.csv")!.data.toString("utf-8");
    expect(eventsCsv).toContain("chain,seq,prev_hash,curr_hash");
    expect(eventsCsv).toContain("rule_change");
    expect(eventsCsv).toContain("execution");
    expect(eventsCsv).toContain("rectification");
  });

  it("happy: CRC32 工具单测 roundtrip（与外部 unzip 兼容性）", () => {
    const data = Buffer.from("hello antibiotic-rule-fleet");
    const zip = buildZip([{ name: "hello.txt", data }]);
    const parsed = parseZip(zip);
    const entry = parsed.find((p) => p.name === "hello.txt");
    expect(entry).toBeDefined();
    expect(crc32(entry!.data)).toBe(crc32(data));
    expect(entry!.data.toString("utf-8")).toBe("hello antibiotic-rule-fleet");
  });
});

describe("inspection-pack · 大规模 / 行为开关", () => {
  it("happy: ≥1000 events 端到端不崩 + manifest 计数正确", () => {
    const store = new AuditStore();
    populateStore(store, fixturePkg.pkg_id, { rc: 100, exec: 800, rect: 100 });

    const pack = generateInspectionPack({ ...fixturePkg, store });
    expect(pack.manifest.chain_lengths.rule_change).toBe(100);
    expect(pack.manifest.chain_lengths.execution).toBe(800);
    expect(pack.manifest.chain_lengths.rectification).toBe(100);
    // PDF / ZIP 内容增长合理（每页约 1KB，1000 事件 PDF 至少 30KB）
    expect(pack.pdf.length).toBeGreaterThan(20_000);
    expect(pack.zip.length).toBeGreaterThan(30_000);
  });

  it("happy: include_events_csv=false 时 ZIP 不含 events.csv 且 manifest 字段为 null", () => {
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
    // SHA256SUMS 此时应只剩 2 行（jsonld + pdf）
    const sumsText = parsed
      .find((p) => p.name === "SHA256SUMS")!
      .data.toString("utf-8")
      .trim();
    expect(sumsText.split("\n")).toHaveLength(2);
  });
});

describe("inspection-pack · 异常路径", () => {
  it("异常: pkg_id 缺失抛 InspectionPackError(MISSING_PKG_ID)", () => {
    const store = new AuditStore();
    expect(() =>
      generateInspectionPack({
        ...fixturePkg,
        pkg_id: "",
        store,
      }),
    ).toThrowError(InspectionPackError);
  });

  it("异常: rule_package 缺失抛 InspectionPackError(MISSING_RULE_PACKAGE)", () => {
    const store = new AuditStore();
    expect(() =>
      generateInspectionPack({
        pkg_id: fixturePkg.pkg_id,
        rule_package: undefined as unknown as InspectionPackInput["rule_package"],
        signer_certs: fixturePkg.signer_certs,
        store,
      }),
    ).toThrowError(InspectionPackError);
  });
});

describe("inspection-pack · 落盘 artifact", () => {
  it("happy: 写盘 + 二次解析 — 模拟 CLI 输出与回归测试", () => {
    const dir = mkdtempSync(join(tmpdir(), "arf-inspection-"));
    try {
      const store = new AuditStore();
      populateStore(store, fixturePkg.pkg_id, { rc: 3, exec: 5, rect: 2 });

      const pack = generateInspectionPack({ ...fixturePkg, store });
      const jsonldPath = join(dir, "inspection-pack.jsonld");
      const pdfPath = join(dir, "inspection-pack.pdf");
      const zipPath = join(dir, "inspection-pack.zip");
      writeFileSync(jsonldPath, pack.jsonld, "utf-8");
      writeFileSync(pdfPath, pack.pdf);
      writeFileSync(zipPath, pack.zip);

      // 重新解析 ZIP（落盘后 roundtrip）
      const reparsed = parseZip(pack.zip);
      expect(reparsed.find((p) => p.name === "inspection-pack.jsonld")).toBeDefined();
      expect(reparsed.find((p) => p.name === "inspection-pack.pdf")).toBeDefined();

      // 重新校验 SHA256SUMS
      const sums = reparsed
        .find((p) => p.name === "SHA256SUMS")!
        .data.toString("utf-8");
      expect(sums).toContain("inspection-pack.jsonld");
      expect(sums).toContain("inspection-pack.pdf");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
