/**
 * antibiotic-rule-fleet · 规则模板加载器（M1 · Task #16）
 *
 * 设计要点：
 *  - 牵头医院药学委员会在配置台编辑 `seed/rule_templates.json` 作为分级目录母板
 *  - 母板支持 `_include` 嵌套：基础目录（国卫办医发〔2017〕10 号占位）+ 院内增删
 *  - 模板来源覆盖：seed/ 目录下任意 *.json（按文件名排序，相同 atc5 后写覆盖前写）
 *  - 失败兜底：返回 `MINIMAL_TIER_TEMPLATE`（1 条 J01CA00 非限制级）+ warning，
 *    不阻塞 buildRulePackage 流程；UI 上显示黄色告警条
 *  - 反拟真纪律：内置 minimal_tier_template 的所有通用名 / 编码均为 <PLACEHOLDER_*> 占位
 *
 * 与 round-002 rx-policy-station 同源递进；本版本增加 include 嵌套解析与
 * DDD 映射占位字段（与 Task #34 ddd.ts 对齐）。
 */

import { readFile, readdir } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { existsSync } from "node:fs";

import {
  ANTIBIOTIC_TIERS,
  PRESCRIBER_QUAL_CODES,
  type AntibioticTier,
  type PrescriberQual,
} from "./rule-dsl.js";

// ---------------------------------------------------------------------------
// 模板数据契约
// ---------------------------------------------------------------------------

/**
 * 模板元数据：每条规则条目 + 来源追溯字段。
 *  - `source_file`:  来源 JSON 相对路径（如 `rule_templates.json` / `hospital_pediatric_overrides.json`）
 *  - `include_depth`: include 嵌套深度（0 = 顶层），用于防递归与 debug
 *  - `ddd_value`:    占位 DDD 值（与 seed/atc_ddd_map.json 对齐；后续 Task #34 替换为正式映射）
 */
export interface RuleTemplate {
  atc5: string;
  generic_name: string;
  tier: AntibioticTier;
  allowed_quals: PrescriberQual[];
  notes?: string;
  source_file: string;
  include_depth: number;
  ddd_value?: number;
  ddd_table_version?: string;
}

export interface TierMeta {
  tier: AntibioticTier;
  label_zh: string;
  description: string;
  min_qual_required: PrescriberQual;
  min_qual_label_zh: string;
}

/**
 * 模板集合（含元数据 + 三层目录定义）。
 * 与 `seed/rule_templates.json` 顶层形状一致；include 解析后会聚合为单条集合。
 */
export interface RuleTemplateSet {
  template_ref: string;
  schema_version: string;
  tiers: TierMeta[];
  templates: RuleTemplate[];
  sources: string[];
  loaded_at: string;
}

export interface LoadTemplatesResult {
  set: RuleTemplateSet;
  warnings: TemplateWarning[];
}

export interface TemplateWarning {
  code: string;
  message: string;
  source_file?: string;
}

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

export class TemplateLoadError extends Error {
  public readonly code: string;
  public readonly source_file?: string;
  constructor(message: string, code = "TEMPLATE_LOAD_FAILED", source_file?: string) {
    super(message);
    this.name = "TemplateLoadError";
    this.code = code;
    this.source_file = source_file;
  }
}

// ---------------------------------------------------------------------------
// 兜底模板（无 seed 目录或 JSON 损坏时使用）
// ---------------------------------------------------------------------------

/**
 * 内置 minimal tier template：1 条非限制级占位条目。
 * 反拟真：所有占位符禁止替换为真实药品名 / 批号。
 */
export const MINIMAL_TIER_TEMPLATE: RuleTemplateSet = {
  template_ref: "minimal_fallback",
  schema_version: "v1",
  tiers: [
    {
      tier: "non_restricted",
      label_zh: "非限制使用",
      description: "兜底：seed 加载失败时使用。",
      min_qual_required: "resident",
      min_qual_label_zh: "住院医师及以上",
    },
    {
      tier: "restricted",
      label_zh: "限制使用",
      description: "兜底：seed 加载失败时使用。",
      min_qual_required: "attending",
      min_qual_label_zh: "主治医师及以上",
    },
    {
      tier: "special",
      label_zh: "特殊使用",
      description: "兜底：seed 加载失败时使用。",
      min_qual_required: "infection_md",
      min_qual_label_zh: "感染科专科医师",
    },
  ],
  templates: [
    {
      atc5: "J01CA00",
      generic_name: "<PLACEHOLDER_GENERIC_NAME_MINIMAL>",
      tier: "non_restricted",
      allowed_quals: [...PRESCRIBER_QUAL_CODES],
      notes: "minimal fallback entry",
      source_file: "<MINIMAL_TIER_TEMPLATE>",
      include_depth: 0,
    },
  ],
  sources: ["<MINIMAL_TIER_TEMPLATE>"],
  loaded_at: new Date(0).toISOString(),
};

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

const ATC5_RE = /^[A-Z]\d{2}[A-Z]{2}\d{2}$/;
const MAX_INCLUDE_DEPTH = 3;

function isTier(v: unknown): v is AntibioticTier {
  return typeof v === "string" && (ANTIBIOTIC_TIERS as readonly string[]).includes(v);
}

function isQual(v: unknown): v is PrescriberQual {
  return typeof v === "string" && (PRESCRIBER_QUAL_CODES as readonly string[]).includes(v);
}

function isTierMeta(v: unknown): v is TierMeta {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    isTier(o.tier) &&
    typeof o.label_zh === "string" &&
    typeof o.description === "string" &&
    isQual(o.min_qual_required) &&
    typeof o.min_qual_label_zh === "string"
  );
}

function isRuleTemplateEntry(v: unknown): v is Omit<RuleTemplate, "source_file" | "include_depth"> {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  if (typeof o.atc5 !== "string" || !ATC5_RE.test(o.atc5)) return false;
  if (typeof o.generic_name !== "string" || o.generic_name.length === 0) return false;
  if (!isTier(o.tier)) return false;
  if (!Array.isArray(o.allowed_quals) || o.allowed_quals.length === 0) return false;
  if (!o.allowed_quals.every(isQual)) return false;
  if (o.notes !== undefined && typeof o.notes !== "string") return false;
  if (o.ddd_value !== undefined && typeof o.ddd_value !== "number") return false;
  if (o.ddd_table_version !== undefined && typeof o.ddd_table_version !== "string") return false;
  return true;
}

interface RawTemplateFile {
  _doc?: string;
  _include?: string[];
  template_ref?: string;
  schema_version?: string;
  tiers?: unknown[];
  sample_entries?: unknown[];
  /** 也兼容 entries 字段名（某些院内配置可能用此名） */
  entries?: unknown[];
}

// ---------------------------------------------------------------------------
// 核心：loadTemplates
// ---------------------------------------------------------------------------

/**
 * 从 seedDir 加载规则模板。
 *  - 入口：seedDir/rule_templates.json（按字母序首文件）
 *  - 支持 _include 嵌套（同目录内其他 .json 文件名）；最大深度 3
 *  - 失败兜底：返回 MINIMAL_TIER_TEMPLATE + 至少 1 条 warning
 *
 * @param seedDir seed 目录绝对路径
 * @param opts.rootFile 入口文件名（默认 rule_templates.json）
 * @param opts.now 时间戳（测试可注入；默认 new Date()）
 */
export async function loadTemplates(
  seedDir: string,
  opts: { rootFile?: string; now?: Date; logger?: TemplateLogger } = {},
): Promise<LoadTemplatesResult> {
  const rootFile = opts.rootFile ?? "rule_templates.json";
  const now = (opts.now ?? new Date()).toISOString();
  const logger = opts.logger ?? defaultLogger();
  const warnings: TemplateWarning[] = [];

  // 1) seedDir 存在性
  if (!existsSync(seedDir)) {
    warnings.push({
      code: "SEED_DIR_MISSING",
      message: `seed directory not found: ${seedDir}; using minimal fallback template`,
    });
    logger.warn("template-loader: seed dir missing", { seedDir });
    return {
      set: { ...MINIMAL_TIER_TEMPLATE, loaded_at: now },
      warnings,
    };
  }

  const rootPath = join(seedDir, rootFile);
  if (!existsSync(rootPath)) {
    warnings.push({
      code: "ROOT_TEMPLATE_MISSING",
      message: `root template file not found: ${rootPath}; using minimal fallback template`,
      source_file: rootFile,
    });
    logger.warn("template-loader: root template missing", { rootPath });
    return {
      set: { ...MINIMAL_TIER_TEMPLATE, loaded_at: now },
      warnings,
    };
  }

  // 2) 递归加载（_include 嵌套）
  const aggregatedTemplates: RuleTemplate[] = [];
  const aggregatedTiers: TierMeta[] = [];
  const sources: string[] = [];
  let templateRef = "unknown";
  let schemaVersion = "unknown";

  try {
    const visit = async (
      filePath: string,
      currentDepth: number,
      visited: Set<string>,
    ): Promise<void> => {
      if (currentDepth > MAX_INCLUDE_DEPTH) {
        warnings.push({
          code: "INCLUDE_DEPTH_EXCEEDED",
          message: `include depth exceeds ${MAX_INCLUDE_DEPTH} at ${filePath}; skipping`,
          source_file: filePath,
        });
        return;
      }
      const realPath = existsSync(filePath) ? filePath : join(seedDir, basename(filePath));
      if (!existsSync(realPath)) {
        warnings.push({
          code: "INCLUDE_FILE_MISSING",
          message: `included file not found: ${filePath}; skipping`,
          source_file: filePath,
        });
        return;
      }
      // 防 include 循环（用绝对路径）
      if (visited.has(realPath)) {
        const dupName = basename(realPath);
        warnings.push({
          code: "INCLUDE_CYCLE",
          message: `include cycle detected at ${dupName}; skipping`,
          source_file: dupName,
        });
        return;
      }
      visited.add(realPath);
      const normalized = basename(realPath);

      let raw: string;
      try {
        raw = await readFile(realPath, "utf8");
      } catch (e) {
        warnings.push({
          code: "READ_FAILED",
          message: `read failed: ${(e as Error).message}`,
          source_file: normalized,
        });
        return;
      }

      let parsed: RawTemplateFile;
      try {
        parsed = JSON.parse(raw) as RawTemplateFile;
      } catch (e) {
        warnings.push({
          code: "JSON_PARSE_FAILED",
          message: `JSON parse failed: ${(e as Error).message}`,
          source_file: normalized,
        });
        return;
      }

      if (typeof parsed.template_ref === "string" && currentDepth === 0) {
        templateRef = parsed.template_ref;
      }
      if (typeof parsed.schema_version === "string" && currentDepth === 0) {
        schemaVersion = parsed.schema_version;
      }

      // tiers 聚合（顶层 3 个固定；include 不应再覆盖）
      if (currentDepth === 0 && Array.isArray(parsed.tiers)) {
        for (const t of parsed.tiers) {
          if (isTierMeta(t)) aggregatedTiers.push(t);
          else
            warnings.push({
              code: "INVALID_TIER_META",
              message: `tier meta invalid: ${JSON.stringify(t).slice(0, 80)}`,
              source_file: normalized,
            });
        }
      }

      // sample_entries / entries 聚合
      const rawEntries = [
        ...(Array.isArray(parsed.sample_entries) ? parsed.sample_entries : []),
        ...(Array.isArray(parsed.entries) ? parsed.entries : []),
      ];
      for (const e of rawEntries) {
        if (isRuleTemplateEntry(e)) {
          aggregatedTemplates.push({
            ...e,
            source_file: normalized,
            include_depth: currentDepth,
          });
        } else {
          warnings.push({
            code: "INVALID_ENTRY",
            message: `entry invalid: ${JSON.stringify(e).slice(0, 80)}`,
            source_file: normalized,
          });
        }
      }

      sources.push(normalized);

      // 递归 include
      if (Array.isArray(parsed._include)) {
        for (const inc of parsed._include) {
          if (typeof inc !== "string") {
            warnings.push({
              code: "INCLUDE_NOT_STRING",
              message: `_include entry must be string; got ${typeof inc}`,
              source_file: normalized,
            });
            continue;
          }
          const incPath = inc.startsWith("/") || inc.includes("/")
            ? inc
            : join(dirname(realPath), inc);
          await visit(incPath, currentDepth + 1, new Set(visited));
        }
      }
    };

    await visit(rootPath, 0, new Set());

    // 3) 校验：聚合后必须非空 + 至少 1 条 entry
    if (aggregatedTemplates.length === 0) {
      warnings.push({
        code: "EMPTY_ENTRIES",
        message: `no valid entries aggregated from ${sources.join(", ")}; using minimal fallback`,
      });
      return {
        set: { ...MINIMAL_TIER_TEMPLATE, loaded_at: now },
        warnings,
      };
    }

    // 4) 校验：tiers 缺省时使用内置三档
    if (aggregatedTiers.length === 0) {
      aggregatedTiers.push(...MINIMAL_TIER_TEMPLATE.tiers);
      warnings.push({
        code: "TIERS_MISSING",
        message: "tiers section missing; using built-in three-tier default",
      });
    }

    return {
      set: {
        template_ref: templateRef,
        schema_version: schemaVersion,
        tiers: aggregatedTiers,
        templates: aggregatedTemplates,
        sources,
        loaded_at: now,
      },
      warnings,
    };
  } catch (e) {
    warnings.push({
      code: "UNEXPECTED_LOAD_ERROR",
      message: `unexpected: ${(e as Error).message}`,
    });
    logger.error("template-loader: unexpected", { err: (e as Error).message });
    return {
      set: { ...MINIMAL_TIER_TEMPLATE, loaded_at: now },
      warnings,
    };
  }
}

// ---------------------------------------------------------------------------
// getTemplate
// ---------------------------------------------------------------------------

/**
 * 按 ATC5 查找模板条目。
 *  - 同一 atc5 多次出现 → 后写覆盖前写（include 顺序：基础目录先于院内增删）
 *  - 找不到 → 返回 undefined（不抛错，调用方决定降级策略）
 */
export function getTemplate(
  set: RuleTemplateSet,
  atc5: string,
): RuleTemplate | undefined {
  // 顺序倒序遍历：后写优先；同 ATC5 多次出现时取最后一条
  for (let i = set.templates.length - 1; i >= 0; i--) {
    if (set.templates[i].atc5 === atc5) return set.templates[i];
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 便捷：从 RuleTemplateSet 派生可写入 RulePackage 的 entries
// ---------------------------------------------------------------------------

/**
 * 把模板集转换为 RulePackage.entries 形状（不含 package_id / version 等元数据）。
 * 上层（routes/rule-packages.ts）在 buildRulePackage 前调用本函数即可。
 */
export function templatesToEntries(
  set: RuleTemplateSet,
): Array<{
  atc5: string;
  generic_name: string;
  tier: AntibioticTier;
  allowed_quals: PrescriberQual[];
  notes?: string;
}> {
  return set.templates.map((t) => {
    const out: {
      atc5: string;
      generic_name: string;
      tier: AntibioticTier;
      allowed_quals: PrescriberQual[];
      notes?: string;
    } = {
      atc5: t.atc5,
      generic_name: t.generic_name,
      tier: t.tier,
      allowed_quals: [...t.allowed_quals],
    };
    if (t.notes !== undefined) out.notes = t.notes;
    return out;
  });
}

// ---------------------------------------------------------------------------
// Logger 抽象（避免直接依赖 console，便于测试注入）
// ---------------------------------------------------------------------------

export interface TemplateLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

function defaultLogger(): TemplateLogger {
  return {
    warn: (msg, meta) => {
      // eslint-disable-next-line no-console
      console.warn(`[template-loader] ${msg}`, meta ?? "");
    },
    error: (msg, meta) => {
      // eslint-disable-next-line no-console
      console.error(`[template-loader] ${msg}`, meta ?? "");
    },
  };
}

// ---------------------------------------------------------------------------
// 列目录工具：列出 seed 目录内所有候选 .json 模板（仅诊断用，路由不依赖）
// ---------------------------------------------------------------------------

export async function listSeedTemplateFiles(seedDir: string): Promise<string[]> {
  if (!existsSync(seedDir)) return [];
  const entries = await readdir(seedDir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".json") && e.name !== "atc_ddd_map.json")
    .map((e) => e.name)
    .sort();
}
