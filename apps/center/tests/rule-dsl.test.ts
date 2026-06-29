/**
 * antibiotic-rule-fleet · rule-dsl.test.ts
 *
 * ≥6 用例覆盖：
 *  - happy:  JSON 字符串解析 + 语义校验 ok
 *  - happy:  YAML/object 解析 + 三层目录 + 各种资格码
 *  - 异常:   JSON 语法错误  → DSLParseError source=syntax
 *  - 异常:   schema 校验失败（缺字段）→ source=schema
 *  - 异常:   语义校验 errors（重复 ATC / special 缺 infection_md）
 *  - happy:  diff 四态归类（added/removed/changed/reordered）
 *  - happy:  rollbackToVersion 继承 id + prev_version_ref + rollback_of
 *  - 异常:   rollback 找不到版本 → DSLParseError
 */

import { describe, it, expect } from "vitest";

import {
  parseRuleDSL,
  validateSemantics,
  diffRulePackages,
  rollbackToVersion,
  DSLParseError,
  type RulePackage,
} from "../src/domain/rule-dsl.ts";

const fixture = (overrides: Partial<RulePackage> = {}): RulePackage => ({
  rule_package_id: "11111111-1111-4111-8111-111111111111",
  version: "v2026.27",
  ddd_table_version: "v2026.10",
  effective_at: "2026-07-01T00:00:00+08:00",
  source_template_ref: "guo-wei-ban-yi-fa-2017-10",
  prev_version_ref: null,
  rollback_of: null,
  entries: [
    {
      atc5: "J01CA04",
      generic_name: "amoxicillin",
      tier: "non_restricted",
      allowed_quals: ["resident", "attending", "associate_chief", "chief", "infection_md"],
    },
    {
      atc5: "J01DD04",
      generic_name: "ceftriaxone",
      tier: "restricted",
      allowed_quals: ["attending", "associate_chief", "chief", "infection_md"],
    },
    {
      atc5: "J01DH02",
      generic_name: "meropenem",
      tier: "special",
      allowed_quals: ["infection_md"],
    },
  ],
  ...overrides,
});

describe("rule-dsl · parseRuleDSL", () => {
  it("happy: parses JSON string of a valid RulePackage", () => {
    const pkg = fixture();
    const re = parseRuleDSL(JSON.stringify(pkg));
    expect(re.rule_package_id).toBe(pkg.rule_package_id);
    expect(re.entries).toHaveLength(3);
  });

  it("happy: parses in-memory object and accepts three-tier directory", () => {
    const pkg = fixture();
    const re = parseRuleDSL(pkg);
    const tiers = re.entries.map((e) => e.tier).sort();
    expect(tiers).toEqual(["non_restricted", "restricted", "special"]);
  });

  it("throws DSLParseError(source=syntax) on invalid JSON", () => {
    expect(() => parseRuleDSL("{ not json")).toThrowError(DSLParseError);
    try {
      parseRuleDSL("{ not json");
    } catch (e) {
      const err = e as DSLParseError;
      expect(err.source).toBe("syntax");
    }
  });

  it("throws DSLParseError(source=schema) when entries is empty", () => {
    const pkg = fixture({ entries: [] });
    expect(() => parseRuleDSL(pkg)).toThrowError(/schema validation failed/);
  });
});

describe("rule-dsl · validateSemantics", () => {
  it("flags duplicate ATC5 across entries", () => {
    const pkg = fixture({
      entries: [
        {
          atc5: "J01CA04",
          generic_name: "amoxicillin",
          tier: "non_restricted",
          allowed_quals: ["resident", "attending", "chief", "infection_md"],
        },
        {
          atc5: "J01CA04",
          generic_name: "amoxicillin_alt",
          tier: "restricted",
          allowed_quals: ["attending", "chief", "infection_md"],
        },
      ],
    });
    const report = validateSemantics(pkg);
    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.code === "ATC_DUPLICATE")).toBe(true);
  });

  it("flags special tier without infection_md", () => {
    const pkg = fixture({
      entries: [
        {
          atc5: "J01DH02",
          generic_name: "meropenem",
          tier: "special",
          allowed_quals: ["chief"], // 缺 infection_md
        },
      ],
    });
    const report = validateSemantics(pkg);
    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.code === "SPECIAL_REQUIRES_INFECTION_MD")).toBe(true);
  });

  it("flags restricted tier missing attending+ qual", () => {
    const pkg = fixture({
      entries: [
        {
          atc5: "J01DD04",
          generic_name: "ceftriaxone",
          tier: "restricted",
          allowed_quals: ["resident"], // 受限级不允许
        },
      ],
    });
    const report = validateSemantics(pkg);
    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.code === "RESTRICTED_QUAL_INSUFFICIENT")).toBe(true);
  });

  it("happy: emits warning for non_restricted with narrow qual set (but ok=true)", () => {
    const pkg = fixture({
      entries: [
        {
          atc5: "J01CA04",
          generic_name: "amoxicillin",
          tier: "non_restricted",
          allowed_quals: ["resident", "attending"],
        },
      ],
    });
    const report = validateSemantics(pkg);
    expect(report.ok).toBe(true);
    expect(report.warnings.some((w) => w.code === "NON_RESTRICTED_NARROW_QUAL")).toBe(true);
  });
});

describe("rule-dsl · diffRulePackages", () => {
  it("classifies four kinds correctly", () => {
    const prev = fixture();
    const next = fixture({
      entries: [
        {
          atc5: "J01CA04",
          generic_name: "amoxicillin",
          tier: "non_restricted",
          allowed_quals: ["resident", "attending", "associate_chief", "chief", "infection_md"],
        },
        {
          atc5: "J01DD08", // NEW
          generic_name: "cefixime",
          tier: "restricted",
          allowed_quals: ["attending", "chief", "infection_md"],
        },
        {
          // tier 改动
          atc5: "J01DH02",
          generic_name: "meropenem",
          tier: "restricted", // prev=special
          allowed_quals: ["attending", "chief", "infection_md"],
        },
        {
          atc5: "J01DD04",
          generic_name: "ceftriaxone",
          tier: "restricted",
          allowed_quals: ["attending", "associate_chief", "chief", "infection_md"],
        },
      ],
    });

    const diff = diffRulePackages(prev, next);
    const addedAtc = diff.added.map((a) => a.atc5).sort();
    const removedAtc = diff.removed.map((r) => r.atc5).sort();
    const changedAtc = diff.changed.map((c) => c.atc5).sort();
    const reorderedAtc = diff.reordered.map((r) => r.atc5).sort();

    expect(addedAtc).toEqual(["J01DD08"]);
    expect(removedAtc).toEqual([]); // 此次没删
    expect(changedAtc).toEqual(["J01DH02"]);
    expect(changedAtc.length).toBeGreaterThan(0);
    expect(diff.changed[0].changed_fields).toContain("tier");
    // reorder 检查：J01DD04 在 prev 索引 1，在 next 索引 3 → reorder
    const reorderedJ01DD04 = diff.reordered.find((r) => r.atc5 === "J01DD04");
    expect(reorderedJ01DD04).toBeDefined();
    expect(reorderedJ01DD04?.prevIndex).toBe(1);
    expect(reorderedJ01DD04?.nextIndex).toBe(3);
  });
});

describe("rule-dsl · rollbackToVersion", () => {
  it("inherits package id and links audit chain", () => {
    const current = fixture({ version: "v2026.27" });
    const target = fixture({ version: "v2026.26" });
    const history: RulePackage[] = [current, target];

    const rolled = rollbackToVersion(current, history, "v2026.26");
    expect(rolled.rule_package_id).toBe(current.rule_package_id);
    expect(rolled.version).toBe("v2026.26");
    expect(rolled.prev_version_ref).toBe("v2026.27");
    expect(rolled.rollback_of).toBe(target.rule_package_id);
  });

  it("throws DSLParseError when target version not in history", () => {
    const current = fixture();
    expect(() => rollbackToVersion(current, [current], "v2030.99")).toThrowError(DSLParseError);
  });
});
