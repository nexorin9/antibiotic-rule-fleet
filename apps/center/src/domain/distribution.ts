/**
 * antibiotic-rule-fleet · 规则包分发调度器 + 安装回执聚合（Task #4 · M2）
 *
 * 设计要点：
 *  - ChannelAdapter 抽象：publish() 单成员医院推送
 *    后续 Task #5 / Task #17 将扩充为 MQTT/HTTPS/satellite_mock/offline U 盘 四通道实现
 *  - scheduleDistribution：并发向所有 member 推送，调度过程中持续从 repo 拉取
 *    acks 表，回执到位则提前结束该成员的等待；ackTimeoutMs 到期仍未到则记为 timeout
 *  - ackSummary：基于已落库 acks 表聚合，得到 { total, acked, ratio, threshold_passed }
 *    ratio = ok_count / total_member_count（failed/timeout 不计入分子）
 *    threshold_passed = ratio >= threshold（默认 0.95）
 *  - distribution.status 在调度完成后根据 ok_count 自动判定：
 *      ok_count == 0                     → failed
 *      0 < ok_count / total < threshold   → partial
 *      ok_count / total >= threshold      → completed
 *  - 测试与生产共用同一接口；测试通过 mock ChannelAdapter 在 publish 之后由
 *    recordAck() 直接写入 acks 表来模拟 agent 安装回执
 *  - Task #6 集成 DLQ：channel.publish 全部 retry 用尽 → enqueueDlq(PUBLISH_FAILED)；
 *    ack 超时 → enqueueDlq(ACK_TIMEOUT)；channel.onAck 收到 status=failed
 *    → enqueueDlq(SIGNATURE_INVALID 或 INTERNAL_ERROR)。DLQ 入队不阻塞
 *    调度主流程（fire-and-forget；失败仅记录 console.warn）。
 */

import { randomUUID } from "node:crypto";
import type { Repo, AckRow, DistributionRow } from "../infra/db.js";
import type { SealedRulePackage } from "./signer.js";
import { enqueueDlq } from "./dlq.js";
import {
  batchCheckCompatibility,
  type MemberAdapterVersionTable,
} from "./adapter-compat.js";

// ---------------------------------------------------------------------------
// ChannelAdapter 抽象（Task #5 / #17 会给出多通道实现）
// ---------------------------------------------------------------------------

export interface MemberHospital {
  hospital_id: string;
  name: string;
  adapter_type: string;     // hl7_v2 / fhir_r4 / sql_view / mock_his —— 仅记录
  channel_priority: string[]; // ["mqtt", "https", "satellite_mock", "offline_usb"]
  /** Task #23 · agent 端当前部署的字段映射版本（SemVer 字符串） */
  agent_field_map_version?: string | null;
}

export interface PublishContext {
  pkg: SealedRulePackage;
  member: MemberHospital;
  attempt: number;
  /** 当前分发任务 id；mock 通道可据此直接写入 acks 表 */
  distributionId: string;
}

export interface ChannelAdapter {
  /** 通道名称（用于日志与告警） */
  readonly name: string;
  /** 推送到单一成员医院；resolved 表示 publish 本身成功（ack 后续异步到达） */
  publish(ctx: PublishContext): Promise<{ delivered: boolean; reason?: string }>;
  /**
   * 注册 ack 监听器（Task #6）。
   * 当通道收到 agent 端签名校验失败等失败回执时，调用方可通过 listener 触发 DLQ 入队。
   * 默认实现为 no-op（兼容旧版最小 ChannelAdapter）。
   */
  onAck?(listener: (event: ChannelAckEvent) => void | Promise<void>): () => void;
}

/** Task #6 · ack 事件类型（与 infra/adapters/channel.ts 的 OnAckEvent 解耦，避免循环依赖） */
export interface ChannelAckEvent {
  pkg_id: string;
  hospital_id: string;
  status: "ok" | "failed" | "timeout";
  error_code?: string;
  error_message?: string;
  latency_ms?: number;
  received_at: string;
  channel: string;
}

// ---------------------------------------------------------------------------
// 调度选项 / 聚合类型
// ---------------------------------------------------------------------------

export interface AckEnvelope {
  pkg_id: string;
  hospital_id: string;
  status: "ok" | "failed" | "timeout";
  error_code?: string;
  error_message?: string;
  latency_ms?: number;
  received_at?: string;
}

export interface ScheduleDistributionOptions {
  /** 等待全部 ack 的超时；超时未回的成员记为 timeout */
  ackTimeoutMs?: number;
  /** 单成员最大重试次数（含首次）；0 表示不重试 */
  retryAttempts?: number;
  /** 重试退避基数（指数）；默认 200ms */
  retryBackoffMs?: number;
  /** 并发推送上限；默认 8 */
  concurrency?: number;
  /** 轮询 repo 间隔；默认 50ms */
  pollIntervalMs?: number;
  /**
   * Task #23 · 成员医院字段映射版本表（用于分发前兼容性预检）。
   * 不提供则跳过兼容性检查，行为与旧版一致（向下兼容）。
   */
  memberAdapterVersions?: MemberAdapterVersionTable;
  /**
   * Task #23 · 自定义字段映射版本号（覆盖 pkg 上的 metadata.field_map_version）。
   * 默认从 pkg.metadata.field_map_version 读取。
   */
  pkgFieldMapVersion?: string | null;
  /**
   * Task #23 · 兼容性检查回调（用于把 warn / block 写入工单、告警主题等）。
   * 默认 no-op。
   */
  onCompatibilityIssue?: (event: CompatibilityIssueEvent) => void | Promise<void>;
}

/** Task #23 · 兼容性检查问题事件 */
export interface CompatibilityIssueEvent {
  pkg_id: string;
  pkg_version: string | null;
  adapter_type: string;
  hospital_id: string;
  severity: "warn" | "block";
  rule: string;
  reason: string;
}

export interface AckSummary {
  distribution_id: string;
  pkg_id: string;
  total: number;
  acked: number;
  failed: number;
  timed_out: number;
  ratio: number;
  threshold: number;
  threshold_passed: boolean;
  member_statuses: Array<{
    hospital_id: string;
    status: AckRow["status"];
    error_code: string | null;
    latency_ms: number | null;
    received_at: string;
  }>;
}

// ---------------------------------------------------------------------------
// 默认值
// ---------------------------------------------------------------------------

export const DEFAULT_ACK_TIMEOUT_MS = 5000;
export const DEFAULT_RETRY_ATTEMPTS = 1;
export const DEFAULT_RETRY_BACKOFF_MS = 200;
export const DEFAULT_CONCURRENCY = 8;
export const DEFAULT_POLL_INTERVAL_MS = 50;
export const DEFAULT_THRESHOLD = 0.95;

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class DistributionError extends Error {
  public readonly code: string;
  constructor(message: string, code = "DISTRIBUTION_FAILED") {
    super(message);
    this.name = "DistributionError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// 并发控制（轻量信号量）
// ---------------------------------------------------------------------------

class Semaphore {
  private permits: number;
  private readonly queue: Array<() => void> = [];
  constructor(permits: number) {
    this.permits = Math.max(1, permits);
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.permits <= 0) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.permits--;
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.permits++;
    }
  }
}

// ---------------------------------------------------------------------------
// scheduleDistribution
// ---------------------------------------------------------------------------

export async function scheduleDistribution(
  pkg: SealedRulePackage,
  members: MemberHospital[],
  channel: ChannelAdapter,
  repo: Repo,
  options: ScheduleDistributionOptions = {},
): Promise<{
  distribution_id: string;
  distribution: DistributionRow;
  statuses: AckRow[];
  /** Task #23 · 兼容性预检结果（block 成员未参与推送，已写入 ack=failed） */
  compatibility?: {
    passed: string[];
    warned: string[];
    blocked: string[];
  };
}> {
  if (members.length === 0) {
    throw new DistributionError("member list is empty", "EMPTY_MEMBERS");
  }
  if (pkg.state !== "sealed") {
    // 允许 sealed / distributing（重分发）；其他状态拒绝
    throw new DistributionError(
      `package state ${pkg.state} cannot be distributed (expected sealed or distributing)`,
      "INVALID_STATE",
    );
  }

  const ackTimeoutMs = options.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
  const retryAttempts = options.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS;
  const retryBackoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const threshold = DEFAULT_THRESHOLD;

  // 1) 创建 distribution row
  const distribution = await repo.saveDistribution({
    id: randomUUID(),
    pkg_id: pkg.rule_package_id,
    member_count: members.length,
    threshold,
    status: "pending",
  });

  // 1.4) Task #23 · Adapter 字段映射兼容性预检
  //   - block → 跳过该成员的 publish，直接写入 ack=failed + 入 DLQ
  //   - warn  → 仍正常 publish，但触发 onCompatibilityIssue 回调
  //   - ok    → 正常 publish
  // 仅当调用方显式提供 memberAdapterVersions 时启用该预检；否则行为与旧版一致。
  let effectiveMembers: MemberHospital[] = members;
  let compatSummary:
    | { passed: string[]; warned: string[]; blocked: string[] }
    | undefined;
  if (options.memberAdapterVersions) {
    const table = options.memberAdapterVersions;
    const pkgVersion =
      options.pkgFieldMapVersion ?? readPkgFieldMapVersion(pkg);
    const batch = batchCheckCompatibility({
      pkg_version: pkgVersion,
      members,
      table,
    });
    compatSummary = {
      passed: batch.passed,
      warned: batch.warned,
      blocked: batch.blocked,
    };

    // 1.4a) 触发告警 / 工单回调（warn + block）
    for (const detail of batch.details) {
      if (detail.severity === "ok") continue;
      // 触发回调；失败仅 warn，不阻塞
      Promise.resolve(
        options.onCompatibilityIssue?.({
          pkg_id: pkg.rule_package_id,
          pkg_version: detail.pkg_version?.raw ?? null,
          adapter_type: detail.adapter_type,
          hospital_id: detail.hospital_id,
          severity: detail.severity as "warn" | "block",
          rule: detail.rule,
          reason: detail.reason,
        }),
      ).catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.warn(
          `[compat] onCompatibilityIssue failed for ${detail.hospital_id}: ${(e as Error).message}`,
        );
      });
    }

    // 1.4b) block 成员 → 直接写 ack=failed + 入 DLQ（不推送）
    if (batch.blocked.length > 0) {
      const blockedSet = new Set(batch.blocked);
      for (const member of members) {
        if (!blockedSet.has(member.hospital_id)) continue;
        const detail = batch.details.find(
          (d) => d.hospital_id === member.hospital_id,
        );
        await repo.saveAck({
          distribution_id: distribution.id,
          pkg_id: pkg.rule_package_id,
          hospital_id: member.hospital_id,
          status: "failed",
          error_code: "ADAPTER_INCOMPATIBLE",
          error_message:
            detail?.reason ?? "Adapter 字段映射版本与规则包不兼容（major）",
          latency_ms: 0,
        });
        void enqueueDlq(
          {
            pkg,
            member,
            distributionId: distribution.id,
            reason: "ADAPTER_INCOMPATIBLE",
            errorCode: "ADAPTER_INCOMPATIBLE",
            errorMessage: detail?.reason ?? "Adapter major 不兼容",
            retryCount: 0,
            maxRetries: 3,
            channelName: channel.name,
          },
          repo,
        ).catch((e: unknown) => {
          // eslint-disable-next-line no-console
          console.warn(
            `[dlq] enqueue from compat-block failed: ${(e as Error).message}`,
          );
        });
      }
      effectiveMembers = members.filter((m) => !blockedSet.has(m.hospital_id));
    }
  }

  // 1.5) Task #6 · 注册 channel.onAck 监听器：把签名校验失败等 ack 失败入 DLQ
  // 仅在第一次出现失败回执时入队（同一个 distributionId+hospitalId 不重复入队）
  const dlqAckSeen = new Set<string>();
  const ackUnsub = channel.onAck?.((event: ChannelAckEvent) => {
    if (event.status !== "failed") return;
    const key = `${event.pkg_id}::${event.hospital_id}::${event.channel}`;
    if (dlqAckSeen.has(key)) return;
    dlqAckSeen.add(key);

    // 异步入队；失败仅 warn（不阻塞主流程）
    const member = members.find((m) => m.hospital_id === event.hospital_id);
    if (!member) return;
    void enqueueDlq(
      {
        pkg,
        member,
        distributionId: distribution.id,
        reason:
          event.error_code === "SIGNATURE_INVALID"
            ? "SIGNATURE_INVALID"
            : event.error_code === "CHANNEL_UNAVAILABLE"
              ? "CHANNEL_UNAVAILABLE"
              : "INTERNAL_ERROR",
        errorCode: event.error_code ?? null,
        errorMessage: event.error_message ?? null,
        retryCount: retryAttempts + 1,
        maxRetries: 3,
        channelName: event.channel,
      },
      repo,
    ).catch((e: unknown) => {
      // eslint-disable-next-line no-console
      console.warn(`[dlq] enqueue from onAck failed: ${(e as Error).message}`);
    });
  });

  // 2) 每个 member 启动一个并发任务
  const sem = new Semaphore(concurrency);

  const memberTasks = effectiveMembers.map((member) =>
    sem.run(async (): Promise<AckRow> => {
      const startedAt = Date.now();

      // publish loop：retryAttempts+1 次（首次 + retryAttempts 次重试）
      let lastError: { code?: string; message?: string } = {};
      let publishOk = false;
      for (let attempt = 1; attempt <= retryAttempts + 1; attempt++) {
        try {
          const pubRes = await channel.publish({
            pkg,
            member,
            attempt,
            distributionId: distribution.id,
          });
          if (pubRes.delivered) {
            publishOk = true;
            break;
          }
          lastError = { code: "PUBLISH_REJECTED", message: pubRes.reason ?? "unknown" };
        } catch (e) {
          lastError = {
            code: "PUBLISH_EXCEPTION",
            message: e instanceof Error ? e.message : String(e),
          };
        }
        if (attempt <= retryAttempts) {
          await sleep(retryBackoffMs * Math.pow(2, attempt - 1));
        }
      }

      if (!publishOk) {
        // 全部重试用尽 → 写入 failed + 入 DLQ（Task #6）
        const reason: "PUBLISH_FAILED" = "PUBLISH_FAILED";
        // 异步入队；失败不阻塞主流程
        void enqueueDlq(
          {
            pkg,
            member,
            distributionId: distribution.id,
            reason,
            errorCode: lastError.code ?? null,
            errorMessage: lastError.message ?? null,
            retryCount: retryAttempts + 1,
            maxRetries: 3,
            channelName: channel.name,
          },
          repo,
        ).catch((e: unknown) => {
          // eslint-disable-next-line no-console
          console.warn(`[dlq] enqueue from publish-failed failed: ${(e as Error).message}`);
        });
        return repo.saveAck({
          distribution_id: distribution.id,
          pkg_id: pkg.rule_package_id,
          hospital_id: member.hospital_id,
          status: "failed",
          error_code: lastError.code ?? null,
          error_message: lastError.message ?? null,
          latency_ms: Date.now() - startedAt,
        });
      }

      // 等待该成员 ack 入库
      const ack = await waitForAckInRepo(
        repo,
        distribution.id,
        member.hospital_id,
        ackTimeoutMs,
        pollIntervalMs,
      );

      if (ack) {
        return ack;
      }

      // 超时 → 入 DLQ（Task #6）
      void enqueueDlq(
        {
          pkg,
          member,
          distributionId: distribution.id,
          reason: "ACK_TIMEOUT",
          errorCode: "ACK_TIMEOUT",
          errorMessage: `no ack within ${ackTimeoutMs}ms`,
          retryCount: retryAttempts + 1,
          maxRetries: 3,
          channelName: channel.name,
        },
        repo,
      ).catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.warn(`[dlq] enqueue from ack-timeout failed: ${(e as Error).message}`);
      });

      // 超时
      return repo.saveAck({
        distribution_id: distribution.id,
        pkg_id: pkg.rule_package_id,
        hospital_id: member.hospital_id,
        status: "timeout",
        error_code: "ACK_TIMEOUT",
        error_message: `no ack within ${ackTimeoutMs}ms`,
        latency_ms: Date.now() - startedAt,
      });
    }),
  );

  const statuses = await Promise.all(memberTasks);

  // 3) 关闭 distribution row
  // Task #23 · ratio 仅基于实际推送成员数（已剔除 block 成员），分母仍使用原始 member 数
  // 便于 ackSummary 与外部监控保持稳定语义。
  const okCount = statuses.filter((s) => s.status === "ok").length;
  const ratio = members.length > 0 ? okCount / members.length : 0;
  const finalStatus: DistributionRow["status"] =
    okCount === 0
      ? "failed"
      : ratio >= threshold
        ? "completed"
        : "partial";

  await repo.updateDistributionStatus(distribution.id, finalStatus);

  // 3.5) Task #6 · 清理 onAck 监听器
  ackUnsub?.();

  const finalDistribution = (await repo.getDistribution(distribution.id))!;

  // 4) 包状态推进：sealed → distributing（如果尚未推进）
  // 这里由调用方（路由 / buildRulePackage flow）负责；本函数不修改 pkg.state

  return {
    distribution_id: distribution.id,
    distribution: finalDistribution,
    statuses,
    compatibility: compatSummary,
  };
}

// ---------------------------------------------------------------------------
// readPkgFieldMapVersion：从 pkg metadata 读取字段映射版本（Task #23）
// ---------------------------------------------------------------------------

/**
 * 从 SealedRulePackage 的 metadata 中读取字段映射版本号。
 * 兼容以下位置（按优先级）：
 *  1. pkg.metadata.field_map_version
 *  2. pkg.field_map_version（直接字段，备选）
 *  3. 返回 null（外层由调用方提供 fallback）
 */
export function readPkgFieldMapVersion(
  pkg: SealedRulePackage,
): string | null {
  const meta = (pkg as unknown as { metadata?: { field_map_version?: unknown } })
    .metadata;
  if (meta && typeof meta === "object" && "field_map_version" in meta) {
    const v = meta.field_map_version;
    if (typeof v === "string" && v.length > 0) return v;
  }
  const direct = (pkg as unknown as { field_map_version?: unknown })
    .field_map_version;
  if (typeof direct === "string" && direct.length > 0) return direct;
  return null;
}

// ---------------------------------------------------------------------------
// waitForAckInRepo：轮询 acks 表，直到指定 hospitalId 出现 ack 或超时
// ---------------------------------------------------------------------------

async function waitForAckInRepo(
  repo: Repo,
  distributionId: string,
  hospitalId: string,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<AckRow | null> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    const acks = await repo.listAcksByDistribution(distributionId);
    const mine = acks.find((a) => a.hospital_id === hospitalId);
    if (mine) return mine;
    await sleep(pollIntervalMs);
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// ackSummary
// ---------------------------------------------------------------------------

export async function ackSummary(
  distributionId: string,
  repo: Repo,
): Promise<AckSummary> {
  const distribution = await repo.getDistribution(distributionId);
  if (!distribution) {
    throw new DistributionError(`distribution ${distributionId} not found`, "NOT_FOUND");
  }

  const acks = await repo.listAcksByDistribution(distributionId);
  const counts = await repo.countAcksByStatus(distributionId);

  const total = distribution.member_count;
  const acked = counts.ok;
  const failed = counts.failed;
  const timed_out = counts.timeout;
  const ratio = total > 0 ? round3(acked / total) : 0;

  return {
    distribution_id: distributionId,
    pkg_id: distribution.pkg_id,
    total,
    acked,
    failed,
    timed_out,
    ratio,
    threshold: distribution.threshold,
    threshold_passed: total > 0 && ratio >= distribution.threshold,
    member_statuses: acks.map((a) => ({
      hospital_id: a.hospital_id,
      status: a.status,
      error_code: a.error_code,
      latency_ms: a.latency_ms,
      received_at: a.received_at,
    })),
  };
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// recordAck（agent 端 ack webhook / 测试 mock 通道使用）
// ---------------------------------------------------------------------------

export async function recordAck(
  distributionId: string,
  env: AckEnvelope,
  repo: Repo,
): Promise<AckRow> {
  return repo.saveAck({
    distribution_id: distributionId,
    pkg_id: env.pkg_id,
    hospital_id: env.hospital_id,
    status: env.status,
    error_code: env.error_code ?? null,
    error_message: env.error_message ?? null,
    latency_ms: env.latency_ms ?? null,
  });
}