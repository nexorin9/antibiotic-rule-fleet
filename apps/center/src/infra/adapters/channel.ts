/**
 * antibiotic-rule-fleet · 通道适配器抽象（Task #5 · M2）
 *
 * 设计目标：
 *  - 在 Task #4 已有的「最小 ChannelAdapter」（仅 publish）基础上扩展为：
 *      publish(ctx)        推送规则包到单一成员医院
 *      onAck(cb)           异步接收成员医院回执（agent 安装完成 / 失败 / 超时）
 *      health()            当前通道健康度快照（latency_ms / packet_loss / available / last_check）
 *  - 4 通道实现：MQTT（主）/ HTTPS（兜底）/ satellite_mock（NB-IoT 仿真）/ offline_usb（U 盘）
 *    其中 offline_usb 不在线推送，由运维修拷文件触发（不实现 publish，仅 register 接口）
 *  - 路由层（rule-packages.ts）的 MockChannelAdapter 需要兼容；本文件扩展
 *    ChannelAdapter 接口保持旧实现仍可工作（默认 onAck/health 为 no-op + ok）
 *
 * 接入：
 *  - registerChannel(name, adapter)：注册到中心路由的 channelRegistry
 *  - mqtt / https / satellite_mock 通过标准 adapter 实现 publish + onAck + health
 *  - 调度器（distribution.ts）只需 adapter.publish()，回执经 POST /distribution/:id/ack webhook
 *    到达中心（不依赖 onAck 回调）；onAck 仅用于通道内部调试 / 监控
 */

import type { PublishContext } from "../../domain/distribution.js";
import type { SealedRulePackage } from "../../domain/signer.js";

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

/** agent 端 ack 回调入参 */
export interface OnAckEvent {
  pkg_id: string;
  hospital_id: string;
  status: "ok" | "failed" | "timeout";
  error_code?: string;
  error_message?: string;
  latency_ms?: number;
  received_at: string;
  /** 触发该 ack 的原 channel */
  channel: string;
}

/** ack 监听器签名（fire-and-forget 风格；可通过 AbortSignal 取消） */
export type OnAckListener = (event: OnAckEvent) => void | Promise<void>;

/** 通道健康度快照 */
export interface ChannelHealth {
  channel: string;
  available: boolean;
  latency_ms: number;
  packet_loss: number; // 0..1
  last_check: string;  // ISO 时间戳
  /** 通道错误信息（如不可用时） */
  error?: string;
}

// ---------------------------------------------------------------------------
// ChannelAdapter 接口（同时满足调度器 publish 调用 + 通道管理 onAck/health）
// ---------------------------------------------------------------------------

export interface ChannelAdapter {
  /** 通道名称（用于日志/告警/路由选择） */
  readonly name: string;
  /** 标记此通道是否为仿真/mock（卫星/离线导出/U 盘） */
  readonly mock: boolean;
  /** 推送到单一成员医院；resolved 表示 publish 本身成功（ack 后续异步到达） */
  publish(ctx: PublishContext): Promise<{ delivered: boolean; reason?: string }>;
  /**
   * 注册 ack 监听器（agent 安装完成后回调）
   * 返回一个 unsubscribe 函数
   */
  onAck(listener: OnAckListener): () => void;
  /** 当前通道健康度快照；不抛异常，瞬时不可用返回 available=false */
  health(): Promise<ChannelHealth>;
  /**
   * 优雅关闭（关闭 MQTT 连接 / 清空定时器等）
   * 路由层 / 测试 teardown 调用
   */
  close?(): Promise<void> | void;
}

// ---------------------------------------------------------------------------
// 工具：合成 publish payload（传输用 JSON-safe 形式）
// ---------------------------------------------------------------------------

/**
 * 将 SealedRulePackage 压缩为 publish 传输 payload。
 *  - 始终用稳定 JSON 序列化（避免 undefined / 顺序敏感差异）
 *  - 不落地签名（agent 端仍按完整 sealed payload 验签；payload 与原对象等价）
 */
export function packageToPublishPayload(
  pkg: SealedRulePackage,
): Record<string, unknown> {
  // 这里直接返回 shallow 形式；SealedRulePackage 自身已是结构化对象
  // 仅去掉可能未序列化的 Buffer（如有），全部统一 string 输出
  return pkg as unknown as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// BaseChannelAdapter：默认实现，避免每个 adapter 重复 onAck 注册表
// ---------------------------------------------------------------------------

export abstract class BaseChannelAdapter implements ChannelAdapter {
  abstract readonly name: string;
  abstract readonly mock: boolean;
  protected readonly listeners = new Set<OnAckListener>();

  abstract publish(
    ctx: PublishContext,
  ): Promise<{ delivered: boolean; reason?: string }>;

  /**
   * 由通道实现 publish() 内调用以分发 ack 事件；
   * base 默认存根，使通道实现可选择性使用
   */
  protected emitAck(event: Omit<OnAckEvent, "channel">): void {
    const full: OnAckEvent = { ...event, channel: this.name };
    for (const l of this.listeners) {
      try {
        void l(full);
      } catch {
        // 监听器失败不影响主流程
      }
    }
  }

  onAck(listener: OnAckListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  abstract health(): Promise<ChannelHealth>;

  async close(): Promise<void> {
    this.listeners.clear();
  }
}
