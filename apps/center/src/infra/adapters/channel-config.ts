/**
 * antibiotic-rule-fleet · 通道优先级配置（Task #17 · M2）
 *
 * 设计目标：
 *  - 从 member_hospitals.json 解析每家成员医院的 channel_priority 字段
 *  - 用轻量 schema 校验（不引入 zod 依赖；仅做类型守卫 + 范围校验）
 *  - 支持全局默认通道优先级（DEFAULT_CHANNEL_PRIORITY）；成员未显式声明时回退
 *  - 校验失败抛 ChannelConfigError，错误包含字段定位（hospitalId / field）
 *
 * 集成：
 *  - 路由 / 调度器在启动时调用 parseChannelConfig(json) → 拿到
 *    { [hospitalId]: string[] }，传给 channel-scheduler
 *  - health-monitor 启动时也读取同一份配置（用于"哪些通道属于"判断）
 *  - 与 .env 中的 CHANNEL_PRIORITY_DEFAULT 兼容（后者仅在配置缺失时生效）
 */

import type { MemberHospital } from "../../domain/distribution.js";

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 内置支持的通道名称（与 ChannelAdapter.name 对齐） */
export const SUPPORTED_CHANNELS = [
  "mqtt",
  "https",
  "satellite_mock",
  "offline_usb",
] as const;

export type SupportedChannel = (typeof SUPPORTED_CHANNELS)[number];

/** 全局默认通道优先级（按"实时性 + 带宽"由强到弱） */
export const DEFAULT_CHANNEL_PRIORITY: SupportedChannel[] = [
  "mqtt",
  "https",
  "satellite_mock",
  "offline_usb",
];

/** 环境变量名：可覆盖默认通道优先级（逗号分隔） */
export const ENV_DEFAULT_PRIORITY = "CHANNEL_PRIORITY_DEFAULT";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class ChannelConfigError extends Error {
  public readonly code: string;
  public readonly location?: string;
  constructor(message: string, code = "CHANNEL_CONFIG_INVALID", location?: string) {
    super(`[${code}${location ? ` @ ${location}` : ""}] ${message}`);
    this.name = "ChannelConfigError";
    this.code = code;
    this.location = location;
  }
}

// ---------------------------------------------------------------------------
// 解析结果
// ---------------------------------------------------------------------------

export interface ParsedChannelConfig {
  /** 全局默认优先级（成员未显式声明时回退） */
  defaultPriority: SupportedChannel[];
  /** 每家成员医院的通道优先级（hospitalId → 通道列表） */
  byHospital: Record<string, SupportedChannel[]>;
  /** schema 版本号（与 member_hospitals.json 的 schema_version 字段一致；不存在则 "unknown"） */
  schemaVersion: string;
  /** 解析过程中产生的告警（不致命；如未知 channel 名称被忽略） */
  warnings: string[];
}

// ---------------------------------------------------------------------------
// 工具：判断是否为支持的 channel
// ---------------------------------------------------------------------------

function isSupportedChannel(name: string): name is SupportedChannel {
  return (SUPPORTED_CHANNELS as readonly string[]).includes(name);
}

/** 校验并归一化单个 channel 列表；未知 channel 写入 warnings 并跳过 */
function normalizeChannelList(
  raw: unknown,
  hospitalId: string,
  warnings: string[],
): SupportedChannel[] {
  if (raw === undefined || raw === null) {
    return [...DEFAULT_CHANNEL_PRIORITY];
  }
  if (!Array.isArray(raw)) {
    throw new ChannelConfigError(
      `channel_priority must be an array of strings`,
      "CHANNEL_CONFIG_TYPE",
      `members[${hospitalId}].channel_priority`,
    );
  }
  if (raw.length === 0) {
    throw new ChannelConfigError(
      `channel_priority must not be empty (use default via omission)`,
      "CHANNEL_CONFIG_EMPTY",
      `members[${hospitalId}].channel_priority`,
    );
  }
  const out: SupportedChannel[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== "string") {
      throw new ChannelConfigError(
        `channel_priority[${i}] must be a string, got ${typeof item}`,
        "CHANNEL_CONFIG_TYPE",
        `members[${hospitalId}].channel_priority[${i}]`,
      );
    }
    if (!isSupportedChannel(item)) {
      warnings.push(
        `members[${hospitalId}].channel_priority[${i}] = "${item}" 不在支持列表(${SUPPORTED_CHANNELS.join(",")})，已忽略`,
      );
      continue;
    }
    if (seen.has(item)) {
      warnings.push(
        `members[${hospitalId}].channel_priority 包含重复项 "${item}"，已去重`,
      );
      continue;
    }
    seen.add(item);
    out.push(item);
  }
  if (out.length === 0) {
    throw new ChannelConfigError(
      `channel_priority 经过去重/过滤后为空`,
      "CHANNEL_CONFIG_EMPTY",
      `members[${hospitalId}].channel_priority`,
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// 主入口：parseChannelConfig
// ---------------------------------------------------------------------------

/**
 * 解析 member_hospitals.json 风格的 JSON 字符串 / 对象。
 * @throws {ChannelConfigError} 配置错误时
 */
export function parseChannelConfig(input: string | object): ParsedChannelConfig {
  const raw = typeof input === "string" ? safeJsonParse(input) : input;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ChannelConfigError(
      `config root must be a JSON object`,
      "CHANNEL_CONFIG_ROOT",
    );
  }
  const obj = raw as Record<string, unknown>;

  const warnings: string[] = [];
  const schemaVersion =
    typeof obj.schema_version === "string" ? obj.schema_version : "unknown";

  // 1) 全局默认优先级：env 覆盖 → JSON 中 "default_channel_priority" → 内置
  let defaultPriority: SupportedChannel[];
  const envDefault = process.env[ENV_DEFAULT_PRIORITY];
  if (envDefault && typeof envDefault === "string" && envDefault.trim().length > 0) {
    try {
      defaultPriority = normalizeChannelList(
        envDefault.split(",").map((s) => s.trim()).filter((s) => s.length > 0),
        "<env>",
        warnings,
      );
    } catch (e) {
      if (e instanceof ChannelConfigError) {
        throw new ChannelConfigError(
          `env ${ENV_DEFAULT_PRIORITY} 解析失败: ${e.message}`,
          "CHANNEL_CONFIG_ENV",
        );
      }
      throw e;
    }
  } else if (obj.default_channel_priority !== undefined) {
    defaultPriority = normalizeChannelList(
      obj.default_channel_priority,
      "<default_channel_priority>",
      warnings,
    );
  } else {
    defaultPriority = [...DEFAULT_CHANNEL_PRIORITY];
  }

  // 2) members 数组
  if (!Array.isArray(obj.members)) {
    throw new ChannelConfigError(
      `members must be an array`,
      "CHANNEL_CONFIG_TYPE",
      "members",
    );
  }

  const byHospital: Record<string, SupportedChannel[]> = {};

  for (let i = 0; i < obj.members.length; i++) {
    const m = obj.members[i];
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      throw new ChannelConfigError(
        `members[${i}] must be an object`,
        "CHANNEL_CONFIG_TYPE",
        `members[${i}]`,
      );
    }
    const member = m as Record<string, unknown>;
    const hospitalId = member.hospital_id;
    if (typeof hospitalId !== "string" || hospitalId.length === 0) {
      throw new ChannelConfigError(
        `members[${i}].hospital_id must be a non-empty string`,
        "CHANNEL_CONFIG_FIELD",
        `members[${i}].hospital_id`,
      );
    }
    if (byHospital[hospitalId]) {
      throw new ChannelConfigError(
        `duplicate hospital_id "${hospitalId}"`,
        "CHANNEL_CONFIG_DUPLICATE",
        `members[${i}].hospital_id`,
      );
    }
    byHospital[hospitalId] = normalizeChannelList(
      member.channel_priority,
      hospitalId,
      warnings,
    );
  }

  return {
    defaultPriority,
    byHospital,
    schemaVersion,
    warnings,
  };
}

/**
 * 给定 MemberHospital 列表 + parsed config → 按医院 ID 解析优先级
 * 找不到时回退到 defaultPriority
 */
export function resolvePriorityForHospital(
  hospitalId: string,
  parsed: ParsedChannelConfig,
): SupportedChannel[] {
  return parsed.byHospital[hospitalId] ?? parsed.defaultPriority;
}

/**
 * 便捷：直接从 member_hospitals.json 文件路径读取并解析
 * （用于 health-monitor / 路由层冷启动）
 */
export async function loadChannelConfigFromFile(
  filePath: string,
): Promise<ParsedChannelConfig> {
  const fs = await import("node:fs/promises");
  const text = await fs.readFile(filePath, "utf8");
  return parseChannelConfig(text);
}

// ---------------------------------------------------------------------------
// 工具：JSON 解析 + 错误捕获
// ---------------------------------------------------------------------------

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new ChannelConfigError(
      `JSON parse failed: ${e instanceof Error ? e.message : String(e)}`,
      "CHANNEL_CONFIG_JSON",
    );
  }
}
