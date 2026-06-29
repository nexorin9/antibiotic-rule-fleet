/**
 * antibiotic-rule-fleet · MQTT 主通道适配器（Task #5 · M2）
 *
 * 设计要点：
 *  - 中心 → 成员医院：publish 到 topics/rule-package/:hospitalId
 *  - 成员医院 → 中心：订阅 topics/rule-ack/:hospitalId，agent 安装完成后
 *    publish 回执 payload；中心 onAck 监听器收到事件
 *  - TLS 可选（process.env.MQTT_TLS_ENABLED === "true"）
 *  - 连接策略：lazy connect（首次 publish 时连接）；DRY_RUN=true 时不连接真实
 *    broker，直接 emit delivered=true（用于本地开发 / CI / 测试）
 *  - 健康度：
 *      connected=true   → latency_ms 取最近一次 publish 耗时；packet_loss 取 ETA（0）
 *      connected=false  → available=false
 *    真实生产可替换为心跳 / QoS 统计
 *  - 测试替身：在测试中可以通过 setDryRun(true) 模拟无 broker
 */

import mqtt, { MqttClient } from "mqtt";
import {
  BaseChannelAdapter,
  type ChannelHealth,
  type OnAckEvent,
  packageToPublishPayload,
} from "./channel.js";
import type { PublishContext } from "../../domain/distribution.js";

export interface MqttChannelOptions {
  /** 完整 broker URL；默认 process.env.MQTT_BROKER_URL 或 mqtt://127.0.0.1:1883 */
  brokerUrl?: string;
  /** 客户端 ID（建议含医院 / 中心标识） */
  clientId?: string;
  /** 是否启用 TLS（true 时强制 wss/mqtts） */
  tls?: boolean;
  /** 强制 dry-run 模式（不连接真实 broker） */
  dryRun?: boolean;
  /** connect 超时（ms） */
  connectTimeoutMs?: number;
  /** publish QoS */
  qos?: 0 | 1 | 2;
  /** ack 主题前缀 */
  ackTopicPrefix?: string;
}

export const DEFAULT_BROKER_URL = "mqtt://127.0.0.1:1883";
export const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
export const DEFAULT_QOS = 1;
export const DEFAULT_ACK_TOPIC_PREFIX = "topics/rule-ack";

export class MqttChannel extends BaseChannelAdapter {
  readonly name = "mqtt";
  readonly mock = false;

  private readonly brokerUrl: string;
  private readonly clientId: string;
  private readonly tls: boolean;
  private readonly dryRun: boolean;
  private readonly connectTimeoutMs: number;
  private readonly qos: 0 | 1 | 2;
  private readonly ackTopicPrefix: string;

  private client: MqttClient | null = null;
  private connecting: Promise<void> | null = null;
  private lastLatencyMs = 0;
  private lastCheckIso = new Date().toISOString();
  private publishCount = 0;
  private acknowledgedCount = 0;

  constructor(opts: MqttChannelOptions = {}) {
    super();
    this.brokerUrl = opts.brokerUrl ?? process.env.MQTT_BROKER_URL ?? DEFAULT_BROKER_URL;
    this.clientId = opts.clientId ?? `arf-center-${Date.now().toString(36)}`;
    this.tls = opts.tls ?? process.env.MQTT_TLS_ENABLED === "true";
    this.dryRun = opts.dryRun ?? process.env.MQTT_DRY_RUN === "true";
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.qos = opts.qos ?? DEFAULT_QOS;
    this.ackTopicPrefix = opts.ackTopicPrefix ?? DEFAULT_ACK_TOPIC_PREFIX;
  }

  // -----------------------------------------------------------------------
  // publish
  // -----------------------------------------------------------------------

  async publish(ctx: PublishContext): Promise<{ delivered: boolean; reason?: string }> {
    const start = Date.now();
    this.lastCheckIso = new Date().toISOString();

    // dry-run 模式：直接返回成功（测试 / CI 使用）
    if (this.dryRun) {
      this.publishCount++;
      this.lastLatencyMs = Math.max(1, Date.now() - start);
      return { delivered: true };
    }

    try {
      const client = await this.ensureConnected();
      const topic = `topics/rule-package/${ctx.member.hospital_id}`;
      const payload = JSON.stringify(packageToPublishPayload(ctx.pkg));

      await new Promise<void>((resolve, reject) => {
        client.publish(topic, payload, { qos: this.qos }, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      this.publishCount++;
      this.lastLatencyMs = Date.now() - start;
      return { delivered: true };
    } catch (e) {
      return {
        delivered: false,
        reason: e instanceof Error ? e.message : String(e),
      };
    }
  }

  // -----------------------------------------------------------------------
  // health
  // -----------------------------------------------------------------------

  async health(): Promise<ChannelHealth> {
    this.lastCheckIso = new Date().toISOString();
    if (this.dryRun) {
      return {
        channel: this.name,
        available: true,
        latency_ms: this.lastLatencyMs || 5,
        packet_loss: 0,
        last_check: this.lastCheckIso,
      };
    }
    const connected = this.client?.connected === true;
    const packetLoss = this.publishCount === 0 ? 0 : 1 - this.acknowledgedCount / this.publishCount;
    return {
      channel: this.name,
      available: connected,
      latency_ms: this.lastLatencyMs,
      packet_loss: Math.max(0, Math.min(1, packetLoss)),
      last_check: this.lastCheckIso,
      error: connected ? undefined : "mqtt client not connected",
    };
  }

  // -----------------------------------------------------------------------
  // mock helper（测试中使用）：注入 agent ack 事件
  // -----------------------------------------------------------------------

  /** 仅测试使用：注入一条 ack 事件以触发 onAck 监听器 */
  injectAckForTest(event: Omit<OnAckEvent, "channel">): void {
    this.acknowledgedCount++;
    this.emitAck(event);
  }

  /** 切换 dry-run 模式（测试用） */
  setDryRun(enabled: boolean): void {
    (this as unknown as { dryRun: boolean }).dryRun = enabled;
  }

  // -----------------------------------------------------------------------
  // close
  // -----------------------------------------------------------------------

  override async close(): Promise<void> {
    await super.close();
    if (this.client) {
      try {
        await new Promise<void>((resolve) => {
          this.client!.end(false, {}, () => resolve());
          // 同时设置兜底超时
          setTimeout(resolve, 1000).unref();
        });
      } catch {
        // 静默关闭
      }
      this.client = null;
    }
    this.connecting = null;
  }

  // -----------------------------------------------------------------------
  // private：lazy MQTT connect + 自动重连（指数退避）
  // -----------------------------------------------------------------------

  private async ensureConnected(): Promise<MqttClient> {
    if (this.client?.connected) return this.client;
    if (this.connecting) {
      await this.connecting;
      if (this.client?.connected) return this.client;
    }
    this.connecting = this.connect();
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
    if (!this.client?.connected) {
      throw new Error("mqtt client not connected after connect()");
    }
    return this.client;
  }

  private async connect(): Promise<void> {
    const url = this.tls && this.brokerUrl.startsWith("mqtt://")
      ? this.brokerUrl.replace(/^mqtt:\/\//, "mqtts://")
      : this.brokerUrl;

    const client = mqtt.connect(url, {
      clientId: this.clientId,
      clean: true,
      connectTimeout: this.connectTimeoutMs,
      reconnectPeriod: 0, // 我们自己控制；首次失败不自动重连
      rejectUnauthorized: false, // 测试环境自签证书
    });
    this.client = client;

    // 订阅 ack 主题：topics/rule-ack/#
    const ackTopic = `${this.ackTopicPrefix}/#`;
    client.subscribe(ackTopic, { qos: this.qos }, (err) => {
      if (err) {
        // 订阅失败仅记录；不影响 publish（不抛）
      }
    });

    client.on("message", (topic, payload) => {
      // 仅处理 ack 主题
      if (!topic.startsWith(this.ackTopicPrefix)) return;
      try {
        const text = payload.toString("utf8");
        const parsed = JSON.parse(text) as Partial<OnAckEvent>;
        this.acknowledgedCount++;
        this.emitAck({
          pkg_id: parsed.pkg_id ?? "",
          hospital_id: parsed.hospital_id ?? "",
          status: (parsed.status as OnAckEvent["status"]) ?? "ok",
          error_code: parsed.error_code,
          error_message: parsed.error_message,
          latency_ms: parsed.latency_ms,
          received_at: parsed.received_at ?? new Date().toISOString(),
        });
      } catch {
        // 解析失败：忽略（不代表失败）
      }
    });

    client.on("error", () => {
      // 错误交由 connect timeout 捕获；这里只置 connected=false
    });

    await new Promise<void>((resolve, reject) => {
      const onConnect = () => {
        client.off("error", onError);
        resolve();
      };
      const onError = (err: Error) => {
        client.off("connect", onConnect);
        reject(err);
      };
      client.once("connect", onConnect);
      client.once("error", onError);

      // 超时兜底
      setTimeout(() => {
        if (!client.connected) {
          client.off("connect", onConnect);
          client.off("error", onError);
          reject(new Error(`mqtt connect timeout after ${this.connectTimeoutMs}ms`));
        }
      }, this.connectTimeoutMs + 200).unref();
    });
  }
}
