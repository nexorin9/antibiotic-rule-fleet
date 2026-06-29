/**
 * antibiotic-rule-fleet · 规则 DSL（V1）
 *
 * 设计要点：
 *  - RulePackage 是核心制品，承载一次签核 / 分发的不可变快照
 *  - 三级目录互斥：non-restricted / restricted / special，同一 ATC 只能落在一层
 *  - 处方医师资格码枚举：resident / attending / associate_chief / chief / infection_md
 *  - 解析失败抛 DSLParseError（含 line / column），便于前端定位
 *  - 语义校验独立于语法（zod）——三层互斥、ATC5 合法性等需要全局检查
 *
 * 与 round-002 rx-policy-station 同源递进；本版本增加了 diff 四态归类与回滚链。
 */

import { z } from "zod";

// ---------------------------------------------------------------------------
// 类型与 Zod Schema
// ---------------------------------------------------------------------------

/**
 * 国卫办医发〔2017〕10 号《抗菌药物临床应用分级管理目录》三级分类。
 *  - non-restricted: 非限制使用
 *  - restricted:     限制使用
 *  - special:        特殊使用（须会诊 / 越级使用）
 */
export const ANTIBIOTIC_TIERS = ["non_restricted", "restricted", "special"] as const;
export type AntibioticTier = (typeof ANTIBIOTIC_TIERS)[number];

/**
 * 处方医师资格码（与院内 HIS 处方权系统对齐）。
 *  - resident:         住院医师
 *  - attending:        主治医师
 *  - associate_chief:  副主任医师
 *  - chief:            主任医师
 *  - infection_md:     感染科专科医师（最高权限，可签 special 级）
 */
export const PRESCRIBER_QUAL_CODES = [
  "resident",
  "attending",
  "associate_chief",
  "chief",
  "infection_md",
] as const;
export type PrescriberQual = (typeof PRESCRIBER_QUAL_CODES)[number];

/**
 * 单条抗菌药规则条目。
 * tier_to_qual 描述：该抗菌药等级允许的开方资格码集合。
 * 例：tier=special + allowed_quals=[infection_md] 表示特殊级仅感染科可开。
 */
export const AntibioticRuleEntrySchema = z.object({
  atc5: z
    .string()
    .regex(/^[A-Z]\d{2}[A-Z]{2}\d{2}$/, "ATC5 must match /^[A-Z]\\d{2}[A-Z]{2}\\d{2}$/"),
  generic_name: z.string().min(1).max(120),
  tier: z.enum(ANTIBIOTIC_TIERS),
  allowed_quals: z
    .array(z.enum(PRESCRIBER_QUAL_CODES))
    .min(1, "allowed_quals must not be empty"),
  notes: z.string().max(500).optional(),
});
export type AntibioticRuleEntry = z.infer<typeof AntibioticRuleEntrySchema>;

export const RulePackageSchema = z.object({
  rule_package_id: z.string().uuid({ message: "rule_package_id must be UUID v4" }),
  version: z.string().regex(/^v\d{4}\.\d{1,3}$/, "version must look like v2026.27"),
  ddd_table_version: z.string().regex(/^v\d{4}\.\d{1,3}$/),
  effective_at: z.string().datetime({ offset: true }),
  source_template_ref: z.string().min(1),
  entries: z.array(AntibioticRuleEntrySchema).min(1),
  // 审计元数据（由 build 阶段填充，解析可空）
  prev_version_ref: z.string().uuid().nullable().default(null),
  rollback_of: z.string().uuid().nullable().default(null),
});
export type RulePackage = z.infer<typeof RulePackageSchema>;

// ---------------------------------------------------------------------------
// DSL 解析（JSON / YAML 占位）
// ---------------------------------------------------------------------------

/** DSL 解析 / 校验错误类型，携带行号便于排障。 */
export class DSLParseError extends Error {
  public readonly line?: number;
  public readonly column?: number;
  public readonly source: "syntax" | "schema" | "semantics";

  constructor(
    message: string,
    opts: { line?: number; column?: number; source?: "syntax" | "schema" | "semantics" } = {},
  ) {
    super(message);
    this.name = "DSLParseError";
    this.line = opts.line;
    this.column = opts.column;
    this.source = opts.source ?? "schema";
  }
}

/**
 * 解析 DSL 字符串或对象为 RulePackage。
 *  - 输入 string：先尝试 JSON.parse；若失败抛 DSLParseError（source=syntax，带 line）
 *  - 输入 object：直接 schema 校验（source=schema）
 *
 * 校验失败抛 DSLParseError，错误信息含原因与路径。
 */
export function parseRuleDSL(input: string | object): RulePackage {
  let raw: unknown;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // 尝试解析 V8 风格 "at position N" 给出粗略行号（仅供 UX 提示）
      const m = /at position (\d+)/.exec(msg);
      const line = m ? 1 : undefined;
      const column = m ? Number(m[1]) : undefined;
      throw new DSLParseError(`invalid JSON: ${msg}`, { line, column, source: "syntax" });
    }
  } else {
    raw = input;
  }

  const result = RulePackageSchema.safeParse(raw);
  if (!result.success) {
    const first = result.error.issues[0];
    const path = first.path.join(".") || "<root>";
    throw new DSLParseError(
      `schema validation failed at ${path}: ${first.message}`,
      { source: "schema" },
    );
  }
  return result.data;
}

// ---------------------------------------------------------------------------
// 语义校验（三层互斥 / 资格码合法等全局检查）
// ---------------------------------------------------------------------------

export interface ValidationReport {
  ok: boolean;
  errors: Array<{ code: string; message: string; atc5?: string }>;
  warnings: Array<{ code: string; message: string; atc5?: string }>;
}

/**
 * 业务语义校验：
 *  - ATC5 在 entries 中唯一（重复即三层互斥破裂）
 *  - 每条 entry 的 allowed_quals 与 tier 满足「等级保底」：
 *      non_restricted: 任何 5 个资格码都可
 *      restricted:     至少包含 attending 以上
 *      special:        至少包含 infection_md，否则无法开方
 *
 * 返回报告而不抛错——上层（路由 / UI）可一份输入多种反馈。
 */
export function validateSemantics(pkg: RulePackage): ValidationReport {
  const report: ValidationReport = { ok: true, errors: [], warnings: [] };

  // 1) ATC5 唯一性
  const seen = new Set<string>();
  for (const e of pkg.entries) {
    if (seen.has(e.atc5)) {
      report.errors.push({
        code: "ATC_DUPLICATE",
        message: `ATC5 ${e.atc5} appears in multiple entries; one per tier`,
        atc5: e.atc5,
      });
    }
    seen.add(e.atc5);
  }

  // 2) 三层互斥（schema 已校验只能是三选一，重复 ATC 触线即三层破裂）
  //    —— 已在 ATC_DUPLICATE 中覆盖。

  // 3) 资格码等级保底
  for (const e of pkg.entries) {
    if (e.tier === "restricted") {
      const okSet: PrescriberQual[] = ["attending", "associate_chief", "chief", "infection_md"];
      const hasMinimum = e.allowed_quals.some((q) => okSet.includes(q));
      if (!hasMinimum) {
        report.errors.push({
          code: "RESTRICTED_QUAL_INSUFFICIENT",
          message: `restricted tier requires attending+; got ${e.allowed_quals.join(",")}`,
          atc5: e.atc5,
        });
      }
    }
    if (e.tier === "special") {
      if (!e.allowed_quals.includes("infection_md")) {
        report.errors.push({
          code: "SPECIAL_REQUIRES_INFECTION_MD",
          message: "special tier must include infection_md in allowed_quals",
          atc5: e.atc5,
        });
      }
    }
  }

  // 4) 软告警：non_restricted 给了过窄的资格码（医师池过小）
  for (const e of pkg.entries) {
    if (e.tier === "non_restricted" && e.allowed_quals.length < 3) {
      report.warnings.push({
        code: "NON_RESTRICTED_NARROW_QUAL",
        message: `non_restricted tier with only ${e.allowed_quals.length} qual codes may bottleneck`,
        atc5: e.atc5,
      });
    }
  }

  report.ok = report.errors.length === 0;
  return report;
}

// ---------------------------------------------------------------------------
// Diff 四态归类
// ---------------------------------------------------------------------------

export type DiffEntry =
  | { kind: "added"; atc5: string; next: AntibioticRuleEntry }
  | { kind: "removed"; atc5: string; prev: AntibioticRuleEntry }
  | {
      kind: "changed";
      atc5: string;
      prev: AntibioticRuleEntry;
      next: AntibioticRuleEntry;
      changed_fields: string[];
    }
  | { kind: "reordered"; atc5: string; prevIndex: number; nextIndex: number };

export interface DiffResult {
  added: Extract<DiffEntry, { kind: "added" }>[];
  removed: Extract<DiffEntry, { kind: "removed" }>[];
  changed: Extract<DiffEntry, { kind: "changed" }>[];
  reordered: Extract<DiffEntry, { kind: "reordered" }>[];
}

/**
 * 比较两份 RulePackage 得出四态 diff。
 * 语义：ATC5 为主键；
 *  - added:     next 中存在但 prev 中不存在
 *  - removed:   prev 中存在但 next 中不存在
 *  - changed:   同 ATC5 但字段发生变更（tier / allowed_quals / generic_name / notes）
 *  - reordered: 同 ATC5 且字段相同但顺序发生变化
 */
export function diffRulePackages(prev: RulePackage, next: RulePackage): DiffResult {
  const prevByAtc = new Map(prev.entries.map((e, i) => [e.atc5, { entry: e, idx: i }]));
  const nextByAtc = new Map(next.entries.map((e, i) => [e.atc5, { entry: e, idx: i }]));

  const result: DiffResult = { added: [], removed: [], changed: [], reordered: [] };

  for (const [atc5, n] of nextByAtc) {
    const p = prevByAtc.get(atc5);
    if (!p) {
      result.added.push({ kind: "added", atc5, next: n.entry });
      continue;
    }
    const prevE = p.entry;
    const nextE = n.entry;
    const changed: string[] = [];
    if (prevE.tier !== nextE.tier) changed.push("tier");
    if (prevE.generic_name !== nextE.generic_name) changed.push("generic_name");
    if (
      prevE.allowed_quals.length !== nextE.allowed_quals.length ||
      prevE.allowed_quals.some((q, i) => q !== nextE.allowed_quals[i])
    ) {
      changed.push("allowed_quals");
    }
    if ((prevE.notes ?? "") !== (nextE.notes ?? "")) changed.push("notes");

    if (changed.length > 0) {
      result.changed.push({
        kind: "changed",
        atc5,
        prev: prevE,
        next: nextE,
        changed_fields: changed,
      });
    } else if (p.idx !== n.idx) {
      result.reordered.push({ kind: "reordered", atc5, prevIndex: p.idx, nextIndex: n.idx });
    }
  }

  for (const [atc5, p] of prevByAtc) {
    if (!nextByAtc.has(atc5)) {
      result.removed.push({ kind: "removed", atc5, prev: p.entry });
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// 版本回滚
// ---------------------------------------------------------------------------

/**
 * 按版本号回滚到任意历史版本。
 * 实现：从当前包克隆出新 RulePackage，继承 id，将 version 指向 targetVersion，
 *       并用 prev_version_ref 指向当前版本（保留审计链），rollback_of 标记本次为回滚动作。
 *
 * 历史版本由外部传入（Pg 查询），本函数仅做组装与元数据连接。
 */
export function rollbackToVersion(
  currentPkg: RulePackage,
  history: RulePackage[],
  targetVersion: string,
): RulePackage {
  const target = history.find((p) => p.version === targetVersion);
  if (!target) {
    throw new DSLParseError(
      `target version ${targetVersion} not found in history`,
      { source: "semantics" },
    );
  }
  if (target.rule_package_id !== currentPkg.rule_package_id) {
    throw new DSLParseError(
      `version ${targetVersion} does not belong to package ${currentPkg.rule_package_id}`,
      { source: "semantics" },
    );
  }

  return {
    ...target,
    // 新快照：继承当前 pkg 的 id（同一包族），版本号指回 target
    rule_package_id: currentPkg.rule_package_id,
    prev_version_ref: currentPkg.version,
    rollback_of: target.rule_package_id,
    effective_at: currentPkg.effective_at,
  };
}
