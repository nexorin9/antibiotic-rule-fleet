/**
 * antibiotic-rule-fleet · Adapter 字段映射版本兼容矩阵（Task #23 · M3）
 *
 * 中心在分发 RulePackage 时，需要校验每家成员医院 agent 的 Adapter 字段映射
 * 版本与 pkg.field_map_version 的兼容性，规则如下：
 *
 * - major 差距（pkg.major > agent.major）   → severity='block'  → 拒绝安装 + 工单
 * - minor 落后（pkg.minor > agent.minor）   → severity='warn'   → 告警但不阻塞
 * - patch 落后或相等 / agent 已具备新字段  → severity='ok'     → 通过
 *
 * 同时维护一个 ``MemberAdapterVersionTable``：每家成员医院 × 每个 Adapter 记录
 * 当前已部署的字段映射版本，用于在分发前查找兼容性。
 *
 * 与 agent 端 ``field-map-version.py`` 对齐语义：双方都按 SemVer (major/minor/patch)
 * 解析，比较结果用同一 compareSemVer 返回 -1/0/1。
 */

import type { MemberHospital } from "./distribution.js";

// ---------------------------------------------------------------------------
// 数据契约
// ---------------------------------------------------------------------------

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
}

export interface AdapterFieldMapVersion extends SemVer {
  raw: string;
}

export type CompatibilitySeverity = "ok" | "warn" | "block";

export interface CompatibilityResult {
  /** Adapter 类型（与 hospital.adapter_type 对应） */
  adapter_type: string;
  hospital_id: string;
  pkg_version: AdapterFieldMapVersion | null;
  agent_version: AdapterFieldMapVersion | null;
  /** 兼容性结论（block 即拒绝安装） */
  severity: CompatibilitySeverity;
  /** 自然语言解释（用于告警 / 工单） */
  reason: string;
  /** 触发的兼容性规则名 */
  rule: string;
}

export interface CheckCompatibilityInput {
  /** 中心下发的规则包字段映射版本（来自 RulePackage.metadata.field_map_version） */
  pkg_version: string | null | undefined;
  /** agent 端当前字段映射版本（来自 AgentFieldMapRegistry.get_field_map_version） */
  agent_version: string | null | undefined;
  /** Adapter 类型（用于工单 / 告警 payload 区分） */
  adapter_type: string;
  /** 医院 ID（用于定位责任成员） */
  hospital_id: string;
}

// ---------------------------------------------------------------------------
// SemVer 工具
// ---------------------------------------------------------------------------

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

export class SemVerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SemVerError";
  }
}

/** 解析 SemVer 字符串（"1.2.3" 或 "v1.2.3"），返回 ``AdapterFieldMapVersion``。 */
export function parseSemVer(raw: string | null | undefined): AdapterFieldMapVersion | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().replace(/^v/i, "");
  const m = SEMVER_RE.exec(s);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    raw: s,
  };
}

/** 比较 v1 与 v2：返回 -1 / 0 / 1（v1 < v2 → -1）。 */
export function compareSemVer(v1: SemVer, v2: SemVer): -1 | 0 | 1 {
  const a = v1.major * 10_000 + v1.minor * 100 + v1.patch;
  const b = v2.major * 10_000 + v2.minor * 100 + v2.patch;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isCompatible(v: SemVer): boolean {
  return Number.isInteger(v.major) && v.major >= 0
    && Number.isInteger(v.minor) && v.minor >= 0
    && Number.isInteger(v.patch) && v.patch >= 0;
}

// ---------------------------------------------------------------------------
// 兼容性判定
// ---------------------------------------------------------------------------

/**
 * 判定 pkg_version 与 agent_version 的兼容性。
 *
 * 规则：
 * - 任一版本缺失 / 非法 → severity='block'（保守拒绝，避免静默部署）
 * - pkg.major > agent.major → 'block'
 * - pkg.minor > agent.minor → 'warn'
 * - pkg.patch > agent.patch → 'ok'（patch 落后允许）
 * - 其他情况（相等 / agent 已具备新字段）→ 'ok'
 */
export function checkCompatibility(input: CheckCompatibilityInput): CompatibilityResult {
  const { pkg_version, agent_version, adapter_type, hospital_id } = input;

  const pkg = parseSemVer(pkg_version);
  const agent = parseSemVer(agent_version);

  if (!pkg || !agent) {
    const missing = !pkg ? "pkg" : "agent";
    return {
      adapter_type,
      hospital_id,
      pkg_version: pkg,
      agent_version: agent,
      severity: "block",
      reason: `字段映射版本${missing === "pkg" ? "（规则包）" : "（agent）"}缺失或非法`,
      rule: "MISSING_VERSION",
    };
  }

  if (!isCompatible(pkg) || !isCompatible(agent)) {
    return {
      adapter_type,
      hospital_id,
      pkg_version: pkg,
      agent_version: agent,
      severity: "block",
      reason: "字段映射版本号非合法 SemVer",
      rule: "INVALID_SEMVER",
    };
  }

  const cmp = compareSemVer(pkg, agent);

  // agent 整体领先（major 已超前）→ agent 已具备 pkg 所有能力，向下兼容
  if (cmp < 0 && agent.major > pkg.major) {
    return {
      adapter_type,
      hospital_id,
      pkg_version: pkg,
      agent_version: agent,
      severity: "ok",
      reason: `agent 字段映射 major ${agent.major} 已覆盖规则包 ${pkg.major}`,
      rule: "AGENT_AHEAD",
    };
  }

  if (pkg.major > agent.major) {
    return {
      adapter_type,
      hospital_id,
      pkg_version: pkg,
      agent_version: agent,
      severity: "block",
      reason: `规则包 major 版本 ${pkg.major} 高于 agent ${agent.major}，存在破坏性字段变化`,
      rule: "MAJOR_INCOMPATIBLE",
    };
  }

  if (pkg.minor > agent.minor) {
    return {
      adapter_type,
      hospital_id,
      pkg_version: pkg,
      agent_version: agent,
      severity: "warn",
      reason: `规则包 minor 版本 ${pkg.minor} 高于 agent ${agent.minor}，新增字段可能无法解析`,
      rule: "MINOR_BEHIND",
    };
  }

  if (cmp === 0) {
    return {
      adapter_type,
      hospital_id,
      pkg_version: pkg,
      agent_version: agent,
      severity: "ok",
      reason: "字段映射版本完全一致",
      rule: "EQUAL",
    };
  }

  // pkg.minor === agent.minor，但 pkg.patch < agent.patch → patch 领先仍按 ok 处理
  return {
    adapter_type,
    hospital_id,
    pkg_version: pkg,
    agent_version: agent,
    severity: "ok",
    reason: `agent 字段映射版本 ${agent.major}.${agent.minor}.${agent.patch} 已覆盖规则包 ${pkg.major}.${pkg.minor}.${pkg.patch}`,
    rule: "AGENT_AHEAD",
  };
}

// ---------------------------------------------------------------------------
// Member adapter version table（占位：中心侧持久化层）
// ---------------------------------------------------------------------------

export class MemberAdapterVersionTable {
  private readonly rows = new Map<string, Map<string, string>>(); // hospitalId → adapterType → version

  /** 注册 / 更新：医院 + Adapter 的当前部署版本 */
  set(hospitalId: string, adapterType: string, version: string | null): void {
    if (!this.rows.has(hospitalId)) {
      this.rows.set(hospitalId, new Map());
    }
    const inner = this.rows.get(hospitalId)!;
    if (version === null) {
      inner.delete(adapterType);
    } else {
      inner.set(adapterType, version);
    }
  }

  /** 读取医院 + Adapter 的部署版本（不存在返回 null） */
  get(hospitalId: string, adapterType: string): string | null {
    return this.rows.get(hospitalId)?.get(adapterType) ?? null;
  }

  /** 列出医院的所有 Adapter 版本 */
  listByHospital(hospitalId: string): Record<string, string> {
    const inner = this.rows.get(hospitalId);
    if (!inner) return {};
    return Object.fromEntries(inner.entries());
  }

  /** 列出所有医院的 Adapter 版本 */
  listAll(): Array<{ hospital_id: string; adapter_type: string; version: string }> {
    const out: Array<{ hospital_id: string; adapter_type: string; version: string }> = [];
    for (const [hospitalId, inner] of this.rows.entries()) {
      for (const [adapterType, version] of inner.entries()) {
        out.push({ hospital_id: hospitalId, adapter_type: adapterType, version });
      }
    }
    return out;
  }

  /** 返回已注册医院 ID 列表 */
  listHospitalIds(): string[] {
    return [...this.rows.keys()];
  }
}

// ---------------------------------------------------------------------------
// 批量校验
// ---------------------------------------------------------------------------

export interface BatchCheckResult {
  /** 通过 / 告警 / 阻塞的成员医院清单 */
  passed: string[];
  warned: string[];
  blocked: string[];
  /** 详细判定结果（用于审计 / 工单） */
  details: CompatibilityResult[];
}

export interface BatchCheckInput {
  pkg_version: string | null | undefined;
  members: MemberHospital[];
  table: MemberAdapterVersionTable;
}

/** 对一组成员医院批量执行兼容性检查，按 severity 分组返回。 */
export function batchCheckCompatibility(input: BatchCheckInput): BatchCheckResult {
  const { pkg_version, members, table } = input;
  const details: CompatibilityResult[] = [];
  const passed: string[] = [];
  const warned: string[] = [];
  const blocked: string[] = [];

  for (const m of members) {
    const agent_version = table.get(m.hospital_id, m.adapter_type);
    const result = checkCompatibility({
      pkg_version,
      agent_version,
      adapter_type: m.adapter_type,
      hospital_id: m.hospital_id,
    });
    details.push(result);
    if (result.severity === "block") blocked.push(m.hospital_id);
    else if (result.severity === "warn") warned.push(m.hospital_id);
    else passed.push(m.hospital_id);
  }

  return { passed, warned, blocked, details };
}

// ---------------------------------------------------------------------------
// 兼容性矩阵（用于文档 / 调试）
// ---------------------------------------------------------------------------

/**
 * 把内部 severity 映射到工单 / 告警 topic。
 * - block → 写入 ``adapter_compat_blocked`` 主题 + 自动化工单（high severity）
 * - warn  → 写入 ``adapter_compat_warning`` 主题 + 自动化工单（low severity）
 * - ok    → 不触发任何外部动作
 */
export function compatAlertTopic(severity: CompatibilitySeverity): string | null {
  if (severity === "block") return "adapter_compat_blocked";
  if (severity === "warn") return "adapter_compat_warning";
  return null;
}

export function compatTicketSeverity(severity: CompatibilitySeverity): "high" | "low" | null {
  if (severity === "block") return "high";
  if (severity === "warn") return "low";
  return null;
}