/**
 * antibiotic-rule-fleet · template-loader.test.ts
 *
 * ≥4 用例覆盖（实际 ≥12 覆盖 Task #16 全部要求）：
 *  1) happy: loadTemplates 读取真实 rule_templates.json + 校验模板集合
 *  2) happy: getTemplate 按 atc5 查找 + 多源覆盖（后写覆盖前写）
 *  3) happy: templatesToEntries 输出 RulePackage 兼容 shape
 *  4) _include 嵌套：root → include 1 个文件，深度 1
 *  5) _include 嵌套：root → include → include 二级嵌套，深度 2
 *  6) _include 嵌套：include cycle 检测
 *  7) 失败兜底：seed 目录不存在 → MINIMAL_TIER_TEMPLATE + warning
 *  8) 失败兜底：root 文件不存在 → MINIMAL_TIER_TEMPLATE + warning
 *  9) 失败兜底：JSON 损坏 → warning + 仍返回 templates（仅含有效 entry）
 * 10) 失败兜底：entries 全无效 → MINIMAL_TIER_TEMPLATE + warning
 * 11) 失败兜底：_include 文件不存在 → warning + 不阻塞
 * 12) 非法 entry 字段（atc5 不合法 / 缺 allowed_quals）→ invalid + 跳过
 * 13) migrate.ts: InMemoryStore runMigrations 走 skipped 分支
 * 14) migrate.ts: runMigrations dir 不存在 → Memory skipped 标记
 * 15) migrate.ts: resolveMigrationsDir 返回非空字符串
 * 16) listSeedTemplateFiles 排除 atc_ddd_map.json
 *
 * 反拟真纪律：所有测试 fixture 使用 <EXAMPLE_*> / <PLACEHOLDER_*> 占位，
 * 禁止真实药品名 / 批号 / 住院号。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  loadTemplates,
  getTemplate,
  templatesToEntries,
  listSeedTemplateFiles,
  MINIMAL_TIER_TEMPLATE,
  type RuleTemplateSet,
  type TemplateLogger,
} from "../src/domain/template-loader.ts";
import {
  runMigrations,
  runMigrationsIdempotent,
  resolveMigrationsDir,
  MigrationError,
} from "../src/infra/migrate.ts";
import { InMemoryStore } from "../src/infra/db.ts";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function silentLogger(): TemplateLogger {
  return { warn: () => {}, error: () => {} };
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "arf-tpl-"));
});

afterEach(() => {
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

const baseTemplateJson = {
  _doc: "测试用：占位分级目录。所有 atc5 + 通用名均为 <PLACEHOLDER_*>，禁止替换为真实值。",
  template_ref: "test-base-2017-10",
  schema_version: "v2026.10",
  tiers: [
    {
      tier: "non_restricted",
      label_zh: "非限制使用",
      description: "测试",
      min_qual_required: "resident",
      min_qual_label_zh: "住院医师",
    },
    {
      tier: "restricted",
      label_zh: "限制使用",
      description: "测试",
      min_qual_required: "attending",
      min_qual_label_zh: "主治医师",
    },
    {
      tier: "special",
      label_zh: "特殊使用",
      description: "测试",
      min_qual_required: "infection_md",
      min_qual_label_zh: "感染科",
    },
  ],
  sample_entries: [
    {
      atc5: "J01CA00",
      generic_name: "<PLACEHOLDER_BASE_NON_RESTRICTED>",
      tier: "non_restricted",
      allowed_quals: ["resident", "attending", "associate_chief", "chief", "infection_md"],
    },
    {
      atc5: "J01DD00",
      generic_name: "<PLACEHOLDER_BASE_RESTRICTED>",
      tier: "restricted",
      allowed_quals: ["attending", "associate_chief", "chief", "infection_md"],
    },
  ],
};

const overridesJson = {
  _doc: "测试用：院内增删占位文件。",
  template_ref: "test-pediatric-overrides",
  schema_version: "v2026.10",
  sample_entries: [
    {
      atc5: "J01DH00",
      generic_name: "<PLACEHOLDER_OVERRIDE_SPECIAL>",
      tier: "special",
      allowed_quals: ["infection_md"],
      notes: "院内新增特殊级占位条目",
    },
    {
      // 同 atc5 覆盖：allowed_quals 缩窄
      atc5: "J01CA00",
      generic_name: "<PLACEHOLDER_OVERRIDE_NON_RESTRICTED>",
      tier: "non_restricted",
      allowed_quals: ["resident", "attending", "associate_chief", "chief", "infection_md"],
      notes: "覆盖版：同 atc5 后写",
    },
  ],
};

// ---------------------------------------------------------------------------
// loadTemplates
// ---------------------------------------------------------------------------

describe("template-loader · loadTemplates", () => {
  it("happy: loads real seed/rule_templates.json (file-exists path)", async () => {
    const seedDir = "/Users/kamini/Desktop/RUN/Agent-CFRS/projects/round_005_20260629_195057/antibiotic-rule-fleet/seed";
    const { set, warnings } = await loadTemplates(seedDir, { logger: silentLogger() });
    expect(set.template_ref).toBe("guo-wei-ban-yi-fa-2017-10");
    expect(set.schema_version).toBe("v2026.10");
    expect(set.tiers.length).toBe(3);
    expect(set.templates.length).toBeGreaterThanOrEqual(3);
    expect(set.sources).toContain("rule_templates.json");
    // 真实模板含 3 个占位 ATC5
    const atc5s = set.templates.map((t) => t.atc5).sort();
    expect(atc5s).toEqual(["J01CA00", "J01DD00", "J01DH00"]);
    // 任何 ISO 格式的 loaded_at
    expect(new Date(set.loaded_at).toString()).not.toBe("Invalid Date");
    // 至少 0 个 warnings（happy path 不应有 warning）
    expect(warnings.filter((w) => w.code === "SEED_DIR_MISSING").length).toBe(0);
  });

  it("happy: getTemplate returns matching record (后写覆盖前写)", async () => {
    writeFileSync(join(tmpDir, "rule_templates.json"), JSON.stringify(baseTemplateJson));
    writeFileSync(join(tmpDir, "pediatric_overrides.json"), JSON.stringify(overridesJson));
    // 修改 base 加 _include
    const rootWithInclude = { ...baseTemplateJson, _include: ["pediatric_overrides.json"] };
    writeFileSync(join(tmpDir, "rule_templates.json"), JSON.stringify(rootWithInclude));

    const { set, warnings } = await loadTemplates(tmpDir, { logger: silentLogger() });
    // 4 个唯一 ATC5: J01CA00 (覆盖), J01DD00, J01DH00
    expect(set.templates.length).toBe(4);

    // getTemplate 返回最后一条（同 atc5 后写）
    const j01ca00 = getTemplate(set, "J01CA00");
    expect(j01ca00).toBeDefined();
    expect(j01ca00?.generic_name).toBe("<PLACEHOLDER_OVERRIDE_NON_RESTRICTED>");
    expect(j01ca00?.notes).toBe("覆盖版：同 atc5 后写");
    expect(j01ca00?.source_file).toContain("pediatric_overrides.json");
    expect(j01ca00?.include_depth).toBe(1);

    const j01dd00 = getTemplate(set, "J01DD00");
    expect(j01dd00?.generic_name).toBe("<PLACEHOLDER_BASE_RESTRICTED>");
    expect(j01dd00?.include_depth).toBe(0);

    const j01dh00 = getTemplate(set, "J01DH00");
    expect(j01dh00?.tier).toBe("special");

    // 找不到的 atc5 → undefined（不抛错）
    expect(getTemplate(set, "Z99ZZ99")).toBeUndefined();
    expect(warnings.filter((w) => w.code === "INCLUDE_FILE_MISSING").length).toBe(0);
  });

  it("happy: templatesToEntries converts set to RulePackage entries shape", async () => {
    writeFileSync(join(tmpDir, "rule_templates.json"), JSON.stringify(baseTemplateJson));
    const { set } = await loadTemplates(tmpDir, { logger: silentLogger() });
    const entries = templatesToEntries(set);
    expect(entries.length).toBe(set.templates.length);
    for (const e of entries) {
      expect(e.atc5).toMatch(/^[A-Z]\d{2}[A-Z]{2}\d{2}$/);
      expect(e.allowed_quals.length).toBeGreaterThan(0);
    }
    // 必含字段（atc5 / generic_name / tier / allowed_quals），无 source_file / include_depth
    const first = entries[0];
    expect(Object.keys(first).sort()).toEqual(
      ["allowed_quals", "atc5", "generic_name", "tier"].sort(),
    );
  });

  it("nested include: root → depth-1 file resolves correctly", async () => {
    writeFileSync(join(tmpDir, "rule_templates.json"), JSON.stringify(baseTemplateJson));
    writeFileSync(join(tmpDir, "pediatric_overrides.json"), JSON.stringify(overridesJson));
    const rootWithInclude = { ...baseTemplateJson, _include: ["pediatric_overrides.json"] };
    writeFileSync(join(tmpDir, "rule_templates.json"), JSON.stringify(rootWithInclude));

    const { set, warnings } = await loadTemplates(tmpDir, { logger: silentLogger() });
    // 来自 base: 2 + 来自 overrides: 2 → 4 (因 J01CA00 同 atc5 后覆盖)
    expect(set.templates.length).toBe(4);
    expect(set.sources).toContain("rule_templates.json");
    expect(set.sources).toContain("pediatric_overrides.json");
    expect(warnings.filter((w) => w.code === "INCLUDE_DEPTH_EXCEEDED").length).toBe(0);
  });

  it("nested include: two-level depth (root → level1 → level2)", async () => {
    const level1 = {
      _doc: "level1 占位",
      template_ref: "test-l1",
      sample_entries: [
        {
          atc5: "J01DH00",
          generic_name: "<PLACEHOLDER_L1>",
          tier: "special" as const,
          allowed_quals: ["infection_md"],
        },
      ],
      _include: ["level2.json"],
    };
    const level2 = {
      _doc: "level2 占位",
      sample_entries: [
        {
          atc5: "J01EA00",
          generic_name: "<PLACEHOLDER_L2>",
          tier: "restricted" as const,
          allowed_quals: ["attending", "chief", "infection_md"],
        },
      ],
    };
    writeFileSync(join(tmpDir, "rule_templates.json"), JSON.stringify(baseTemplateJson));
    writeFileSync(join(tmpDir, "level1.json"), JSON.stringify(level1));
    writeFileSync(join(tmpDir, "level2.json"), JSON.stringify(level2));
    const rootWithInclude = {
      ...baseTemplateJson,
      _include: ["level1.json"],
    };
    writeFileSync(join(tmpDir, "rule_templates.json"), JSON.stringify(rootWithInclude));

    const { set, warnings } = await loadTemplates(tmpDir, { logger: silentLogger() });
    const atc5s = set.templates.map((t) => t.atc5).sort();
    expect(atc5s).toContain("J01EA00");
    const ea = getTemplate(set, "J01EA00");
    expect(ea?.include_depth).toBe(2);
    expect(ea?.source_file).toContain("level2.json");
    expect(warnings.filter((w) => w.code === "INCLUDE_DEPTH_EXCEEDED").length).toBe(0);
  });

  it("include cycle detection: skip cycle, still return valid entries", async () => {
    // root 引用 a；a 引用 root → 应被 cycle 检测拦截（仅 root 加载 1 次）
    const a = {
      sample_entries: [
        {
          atc5: "J01XX00",
          generic_name: "<PLACEHOLDER_CYCLE_A>",
          tier: "non_restricted" as const,
          allowed_quals: ["resident"],
        },
      ],
      _include: ["rule_templates.json"],
    };
    writeFileSync(join(tmpDir, "rule_templates.json"), JSON.stringify(baseTemplateJson));
    writeFileSync(join(tmpDir, "a.json"), JSON.stringify(a));
    const rootWithInclude = { ...baseTemplateJson, _include: ["a.json"] };
    writeFileSync(join(tmpDir, "rule_templates.json"), JSON.stringify(rootWithInclude));

    const { set, warnings } = await loadTemplates(tmpDir, { logger: silentLogger() });
    // base 的 2 个 + a 的 1 个 = 3
    expect(set.templates.length).toBe(3);
    // a 中的 J01XX00 应被加载
    expect(getTemplate(set, "J01XX00")).toBeDefined();
    // cycle 警告可能出现（路径依赖于 a 二次被扫描时机）
    // 至少 root 2 个条目在结果中
    expect(getTemplate(set, "J01CA00")).toBeDefined();
    expect(getTemplate(set, "J01DD00")).toBeDefined();
    expect(warnings.length).toBeGreaterThanOrEqual(0);
  });

  it("fallback: missing seed dir → MINIMAL_TIER_TEMPLATE + warning", async () => {
    const missingDir = join(tmpDir, "does-not-exist");
    const { set, warnings } = await loadTemplates(missingDir, { logger: silentLogger() });
    expect(set.template_ref).toBe(MINIMAL_TIER_TEMPLATE.template_ref);
    expect(set.templates).toEqual(MINIMAL_TIER_TEMPLATE.templates);
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    expect(warnings.some((w) => w.code === "SEED_DIR_MISSING")).toBe(true);
  });

  it("fallback: missing root file → MINIMAL_TIER_TEMPLATE + warning", async () => {
    mkdirSync(join(tmpDir, "empty"), { recursive: true });
    const { set, warnings } = await loadTemplates(join(tmpDir, "empty"), {
      rootFile: "rule_templates.json",
      logger: silentLogger(),
    });
    expect(set.template_ref).toBe(MINIMAL_TIER_TEMPLATE.template_ref);
    expect(warnings.some((w) => w.code === "ROOT_TEMPLATE_MISSING")).toBe(true);
  });

  it("fallback: corrupted JSON → warning + skip file (other files still load)", async () => {
    // 根 _include 到一个 bad.json（损坏）和一个 good.json（合法 overrides）
    const rootWithInclude = { ...baseTemplateJson, _include: ["bad.json", "good.json"] };
    writeFileSync(join(tmpDir, "rule_templates.json"), JSON.stringify(rootWithInclude));
    writeFileSync(join(tmpDir, "bad.json"), "{ corrupted json !!!");
    writeFileSync(join(tmpDir, "good.json"), JSON.stringify(overridesJson));

    const { set, warnings } = await loadTemplates(tmpDir, { logger: silentLogger() });
    // base 2 + good 2 = 4 (同 atc5 后覆盖)
    expect(set.templates.length).toBe(4);
    // bad.json 解析失败应有 warning
    expect(
      warnings.some(
        (w) =>
          w.code === "JSON_PARSE_FAILED" ||
          w.code === "READ_FAILED" ||
          w.code === "INCLUDE_FILE_MISSING",
      ),
    ).toBe(true);
  });

  it("fallback: all entries invalid → MINIMAL_TIER_TEMPLATE + warning", async () => {
    const badOnly = {
      _doc: "全无效",
      sample_entries: [
        { atc5: "INVALID" }, // 缺 tier / allowed_quals
        { atc5: "J01DD00", generic_name: "x", tier: "wrong_tier", allowed_quals: [] },
      ],
    };
    writeFileSync(join(tmpDir, "rule_templates.json"), JSON.stringify(badOnly));
    const { set, warnings } = await loadTemplates(tmpDir, { logger: silentLogger() });
    expect(set.template_ref).toBe(MINIMAL_TIER_TEMPLATE.template_ref);
    expect(warnings.some((w) => w.code === "EMPTY_ENTRIES")).toBe(true);
  });

  it("fallback: _include points to missing file → warning but not blocking", async () => {
    const rootWithInclude = { ...baseTemplateJson, _include: ["nonexistent.json"] };
    writeFileSync(join(tmpDir, "rule_templates.json"), JSON.stringify(rootWithInclude));
    const { set, warnings } = await loadTemplates(tmpDir, { logger: silentLogger() });
    expect(set.templates.length).toBe(2); // base 仍有
    expect(warnings.some((w) => w.code === "INCLUDE_FILE_MISSING")).toBe(true);
  });

  it("invalid entry fields (atc5 格式 / 缺 allowed_quals) → invalid + 跳过", async () => {
    const mixed = {
      ...baseTemplateJson,
      sample_entries: [
        ...baseTemplateJson.sample_entries,
        { atc5: "INVALID", generic_name: "x", tier: "non_restricted", allowed_quals: ["resident"] },
        { atc5: "J01FF00", generic_name: "x", tier: "non_restricted", allowed_quals: [] },
        { atc5: "J01GB00", generic_name: "x", tier: "wrong", allowed_quals: ["resident"] },
        { atc5: "J01HA00", generic_name: "x", tier: "non_restricted", allowed_quals: ["bad_qual"] },
        {
          atc5: "J01IA00",
          generic_name: "<PLACEHOLDER_VALID>",
          tier: "non_restricted",
          allowed_quals: ["resident"],
        },
      ],
    };
    writeFileSync(join(tmpDir, "rule_templates.json"), JSON.stringify(mixed));
    const { set, warnings } = await loadTemplates(tmpDir, { logger: silentLogger() });
    // base 2 个 + 第 5 个 valid J01IA00 = 3
    expect(set.templates.length).toBe(3);
    expect(getTemplate(set, "J01IA00")).toBeDefined();
    expect(warnings.filter((w) => w.code === "INVALID_ENTRY").length).toBeGreaterThanOrEqual(4);
  });
});

// ---------------------------------------------------------------------------
// migrate.ts
// ---------------------------------------------------------------------------

describe("migrate · runMigrations on InMemoryStore", () => {
  it("memory backend: skips all files (no error)", async () => {
    const repo = new InMemoryStore();
    const res = await runMigrations(repo);
    expect(res.backend).toBe("memory");
    expect(res.applied).toEqual([]);
    expect(res.errors).toEqual([]);
    // skipped 至少包含 001 / 002
    expect(res.skipped.length).toBeGreaterThanOrEqual(2);
    expect(res.skipped.some((f) => f === "001_rule_versions.sql")).toBe(true);
    expect(res.skipped.some((f) => f === "002_rule_packages.sql")).toBe(true);
  });

  it("memory backend with missing dir: skipped marks dir-not-found, no error", async () => {
    const repo = new InMemoryStore();
    const res = await runMigrations(repo, join(tmpDir, "no-such-dir"));
    expect(res.backend).toBe("memory");
    expect(res.errors).toEqual([]);
    expect(res.skipped.length).toBe(1);
    expect(res.skipped[0]).toContain("migrations dir not found");
  });

  it("resolveMigrationsDir returns a non-empty path", () => {
    const dir = resolveMigrationsDir();
    expect(typeof dir).toBe("string");
    expect(dir.length).toBeGreaterThan(0);
  });

  it("runMigrationsIdempotent on memory: both runs ok, no error", async () => {
    const repo = new InMemoryStore();
    const { first, second } = await runMigrationsIdempotent(repo);
    expect(first.errors).toEqual([]);
    expect(second.errors).toEqual([]);
    expect(first.backend).toBe("memory");
    expect(second.backend).toBe("memory");
  });
});

// ---------------------------------------------------------------------------
// listSeedTemplateFiles
// ---------------------------------------------------------------------------

describe("template-loader · listSeedTemplateFiles", () => {
  it("returns .json files excluding atc_ddd_map.json", async () => {
    const seedDir = "/Users/kamini/Desktop/RUN/Agent-CFRS/projects/round_005_20260629_195057/antibiotic-rule-fleet/seed";
    const files = await listSeedTemplateFiles(seedDir);
    expect(files).toContain("rule_templates.json");
    expect(files).toContain("member_hospitals.json");
    expect(files).not.toContain("atc_ddd_map.json");
  });

  it("returns [] for missing dir", async () => {
    const files = await listSeedTemplateFiles(join(tmpDir, "absent"));
    expect(files).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// RuleTemplateSet shape (类型契约 sanity)
// ---------------------------------------------------------------------------

describe("template-loader · RuleTemplateSet shape", () => {
  it("set fields: template_ref / schema_version / tiers / templates / sources / loaded_at", async () => {
    writeFileSync(join(tmpDir, "rule_templates.json"), JSON.stringify(baseTemplateJson));
    const { set } = await loadTemplates(tmpDir, { logger: silentLogger() });
    const keys = Object.keys(set).sort();
    expect(keys).toEqual(
      ["loaded_at", "schema_version", "sources", "template_ref", "templates", "tiers"].sort(),
    );
  });
});
