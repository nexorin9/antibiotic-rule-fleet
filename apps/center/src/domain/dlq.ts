/**
 * antibiotic-rule-fleet · 分发死信队列（Task #6 · M2）
 *
 * 设计要点：
 *  - 当成员医院连续 N 次 publish 失败 / ack 超时 / 签名校验失败时进入 DLQ
 *  - 指数退避重试：1m / 5m / 30m（基于 retry_count 计算 next_retry_at）
 *  - DLQ 满阈值告警（pending 条数 >= threshold 时 publish 告警事件）
 *  - 支持人工 replay：replayDlq() 通过指定 channel 重新推送，成功后状态切到 replayed
 *  - 标准库实现：不引入新依赖；时间调度 sleep / publish 告警事件走 EventEmitter 模式
 *    （后续 Task #17 的 channel-scheduler / alert topic 会消费该事件）
 *
 * 与 distribution.ts 的集成（见 distribution.ts 的 hookDlqOnAck）：
 *  - channel.onAck 收到 status=failed → 入 DLQ
 *  - publish 阶段连续失败 retryAttempts+1 次 → 入 DLQ
 *  - ack 超时 → 入 DLQ
 */

import { randomUUID } from "node:crypto";
import type { Repo, DlqEntryRow, DlqReason, DlqStatus } from "../infra/db.js";
import type { MemberHospital, PublishContext } from "./distribution.js";
import type { SealedRulePackage } from "./signer.js";

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

export interface DlqEnqueueInput {
  pkg: SealedRulePackage;
  member: MemberHospital;
  distributionId: string | null;
  reason: DlqReason;
  errorCode?: string | null;
  errorMessage?: string | null;
  /** 已重试次数；默认 1（首次失败即入队） */
  retryCount?: number;
  /** 最大重试次数；达到后 status 切到 abandoned */
  maxRetries?: number;
  /** 最后一次 publish 使用的通道名称，便于审计 */
  channelName?: string;
}

export interface DlqReplayResult {
  entry: DlqEntryRow;
  delivered: boolean;
  reason?: string;
}

export interface DlqAlertEvent {
  type: "dlq_threshold_exceeded" | "dlq_max_retries" | "dlq_replay_failed";
  dlq_id: string;
  pkg_id: string;
  hospital_id: string;
  reason: string;
  pending_count?: number;
  retry_count?: number;
  occurred_at: string;
}

export type DlqAlertListener = (event: DlqAlertEvent) => void | Promise<void>;

// ---------------------------------------------------------------------------
// 默认值 / 阈值
// ---------------------------------------------------------------------------

/** 指数退避基数（毫秒）：retry_count=1 → 1 分钟；=2 → 5 分钟；=3 → 30 分钟 */
export const DEFAULT_RETRY_BACKOFF_MS = [60_000, 300_000, 1_800_000];

/** 默认最大重试次数（达到后 status 切到 abandoned，不再自动重试） */
export const DEFAULT_MAX_RETRIES = 3;

/** DLQ 满阈值：pending 条数 >= 该值时 publish 告警事件 */
export const DEFAULT_DLQ_THRESHOLD = 50;

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class DlqError extends Error {
  public readonly code: string;
  constructor(message: string, code = "DLQ_ERROR") {
    super(message);
    this.name = "DlqError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// 告警事件总线（轻量 EventEmitter）
// ---------------------------------------------------------------------------

const _alertListeners: DlqAlertListener[] = [];

export function onDlqAlert(listener: DlqAlertListener): () => void {
  _alertListeners.push(listener);
  return () => {
    const idx = _alertListeners.indexOf(listener);
    if (idx >= 0) _alertListeners.splice(idx, 1);
  };
}

export function clearDlqListeners(): void {
  _alertListeners.length = 0;
}

export async function emitDlqAlert(event: DlqAlertEvent): Promise<void> {
  // 串行触发；任一 listener throw 不影响其他
  for (const listener of _alertListeners.slice()) {
    try {
      await listener(event);
    } catch {
      // 静默；告警通道自身的失败不应阻塞主流程
    }
  }
}

// ---------------------------------------------------------------------------
// 工具：指数退避 next_retry_at 计算
// ---------------------------------------------------------------------------

export function computeNextRetryAt(retryCount: number, now: Date = new Date()): string {
  const idx = Math.min(Math.max(retryCount - 1, 0), DEFAULT_RETRY_BACKOFF_MS.length - 1);
  const offsetMs = DEFAULT_RETRY_BACKOFF_MS[idx];
  return new Date(now.getTime() + offsetMs).toISOString();
}

// ---------------------------------------------------------------------------
// 入队 / 列表 / 重放
// ---------------------------------------------------------------------------

/**
 * 入队一条 DLQ 记录。
 *  - 幂等：同 (pkg_id, hospital_id, reason) 的 pending 记录会被更新而非重复创建
 *  - 触发 DLQ 满阈值告警：入队后 pending 计数 >= threshold
 */
export async function enqueueDlq(
  input: DlqEnqueueInput,
  repo: Repo,
): Promise<DlqEntryRow> {
  const now = new Date().toISOString();
  const retryCount = input.retryCount ?? 1;
  const maxRetries = input.maxRetries ?? DEFAULT_MAX_RETRIES;

  const entry = await repo.saveDlqEntry({
    id: randomUUID(),
    pkg_id: input.pkg.rule_package_id,
    hospital_id: input.member.hospital_id,
    distribution_id: input.distributionId,
    reason: input.reason,
    error_code: input.errorCode ?? null,
    error_message: input.errorMessage ?? null,
    retry_count: retryCount,
    max_retries: maxRetries,
    next_retry_at: computeNextRetryAt(retryCount, new Date(now)),
    status: "pending",
    replayed_at: null,
    last_attempt_at: now,
    payload: {
      pkg_version: input.pkg.version,
      pkg_state: input.pkg.state,
      member_name: input.member.name,
      adapter_type: input.member.adapter_type,
      channel_priority: input.member.channel_priority,
      channel_used: input.channelName ?? null,
    },
  });

  // 满阈值告警
  const counts = await repo.countDlqByStatus();
  if (counts.pending >= DEFAULT_DLQ_THRESHOLD) {
    await emitDlqAlert({
      type: "dlq_threshold_exceeded",
      dlq_id: entry.id,
      pkg_id: entry.pkg_id,
      hospital_id: entry.hospital_id,
      reason: entry.reason,
      pending_count: counts.pending,
      occurred_at: now,
    });
  }

  return entry;
}

/** 列表查询；支持 status / hospital_id / pkg_id / distribution_id 过滤 */
export async function listDlq(
  filter: {
    status?: DlqStatus;
    hospital_id?: string;
    pkg_id?: string;
    distribution_id?: string;
    limit?: number;
  },
  repo: Repo,
): Promise<DlqEntryRow[]> {
  return repo.listDlqEntries(filter);
}

/** 单条详情；找不到抛 DlqError */
export async function getDlq(id: string, repo: Repo): Promise<DlqEntryRow> {
  const entry = await repo.getDlqEntry(id);
  if (!entry) throw new DlqError(`dlq entry ${id} not found`, "NOT_FOUND");
  return entry;
}

/**
 * 手动 replay 一条 DLQ 记录。
 *  - 仅 pending / replaying / abandoned 状态可重放（replayed 不允许重复）
 *  - 推过 channel；若 channel.publish 失败 → 状态回滚到 pending 并 emit dlq_replay_failed
 *  - 成功 → 状态切到 replayed 并记录 replayed_at
 */
export interface ReplayDlqOptions {
  /** 重放时使用的 channel（默认从 member.channel_priority[0] 解析，调用方负责） */
  channel: {
    name: string;
    publish(ctx: PublishContext): Promise<{ delivered: boolean; reason?: string }>;
  };
  /** 重放时使用的成员医院（需要 hospital_id / name / adapter_type / channel_priority） */
  member: MemberHospital;
  /** 重放时使用的 pkg 快照 */
  pkg: SealedRulePackage;
}

export async function replayDlq(
  id: string,
  opts: ReplayDlqOptions,
  repo: Repo,
): Promise<DlqReplayResult> {
  const entry = await getDlq(id, repo);
  if (entry.status === "replayed") {
    throw new DlqError(`dlq entry ${id} already replayed at ${entry.replayed_at}`, "ALREADY_REPLAYED");
  }

  // 标记 replaying
  await repo.updateDlqEntry(id, { status: "replaying", last_attempt_at: new Date().toISOString() });

  try {
    const res = await opts.channel.publish({
      pkg: opts.pkg,
      member: opts.member,
      attempt: entry.retry_count + 1,
      distributionId: entry.distribution_id ?? "",
    });

    if (!res.delivered) {
      // 回滚 pending 并 emit 失败告警
      await repo.updateDlqEntry(id, {
        status: "pending",
        retry_count: entry.retry_count + 1,
        error_message: res.reason ?? "publish returned delivered=false",
        next_retry_at: computeNextRetryAt(entry.retry_count + 1),
      });
      await emitDlqAlert({
        type: "dlq_replay_failed",
        dlq_id: id,
        pkg_id: entry.pkg_id,
        hospital_id: entry.hospital_id,
        reason: res.reason ?? "publish returned delivered=false",
        retry_count: entry.retry_count + 1,
        occurred_at: new Date().toISOString(),
      });
      return { entry, delivered: false, reason: res.reason ?? "delivered=false" };
    }

    // 成功 → replayed
    const updated = await repo.updateDlqEntry(id, {
      status: "replayed",
      replayed_at: new Date().toISOString(),
      retry_count: entry.retry_count + 1,
    });
    return { entry: updated, delivered: true };
  } catch (e) {
    // 异常 → 回滚 pending
    await repo.updateDlqEntry(id, {
      status: "pending",
      retry_count: entry.retry_count + 1,
      error_message: e instanceof Error ? e.message : String(e),
      next_retry_at: computeNextRetryAt(entry.retry_count + 1),
    });
    await emitDlqAlert({
      type: "dlq_replay_failed",
      dlq_id: id,
      pkg_id: entry.pkg_id,
      hospital_id: entry.hospital_id,
      reason: e instanceof Error ? e.message : String(e),
      retry_count: entry.retry_count + 1,
      occurred_at: new Date().toISOString(),
    });
    return {
      entry,
      delivered: false,
      reason: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * 推进器：扫描 pending 条目，判断是否到达 next_retry_at；
 * 达到 max_retries 的 pending → 切到 abandoned 并 emit 告警。
 * 该函数由调用方（Task #17 scheduler 或 cron）周期性触发；
 * 当前 Task #6 仅暴露函数本身，不强制运行。
 */
export interface DlqSweepResult {
  scanned: number;
  abandoned: number;
  due_for_replay: number;
}

export async function sweepDlq(repo: Repo): Promise<DlqSweepResult> {
  const now = new Date().toISOString();
  const all = await repo.listDlqEntries({ status: "pending", limit: 1000 });
  let abandoned = 0;
  let dueForReplay = 0;

  for (const entry of all) {
    if (entry.retry_count >= entry.max_retries) {
      await repo.updateDlqEntry(entry.id, { status: "abandoned" });
      await emitDlqAlert({
        type: "dlq_max_retries",
        dlq_id: entry.id,
        pkg_id: entry.pkg_id,
        hospital_id: entry.hospital_id,
        reason: entry.reason,
        retry_count: entry.retry_count,
        occurred_at: now,
      });
      abandoned++;
      continue;
    }
    if (entry.next_retry_at && entry.next_retry_at <= now) {
      dueForReplay++;
    }
  }

  return { scanned: all.length, abandoned, due_for_replay: dueForReplay };
}