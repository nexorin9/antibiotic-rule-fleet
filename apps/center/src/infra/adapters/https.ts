/**
 * antibiotic-rule-fleet · HTTPS 兜底通道适配器（Task #5 · M2）
 *
 * 用途：
 *  - 当 MQTT 不可用（网络隔离 / broker down）时降级
 *  - 通过 HTTPS POST 把规则包送到 member 的 agent endpoint：
 *        POST https://<member-base-url>/api/v1/packages
 *    Header:
 *      X-API-Key:    member-specific or shared API key
 *      X-Pkg-Id:     rule_package_id
 *      X-Hospital-Id: target hospital_id
 *      Content-Type: application/json
 *  - agent 端 ack 走同一路径：POST https://center/api/v1/distribution/:id/ack
 *    （由 agent 端反向回调中心）；本适配器不订阅 ack
 *
 * 设计要点：
 *  - 使用 Node 内置 https 模块（无第三方依赖）
 *  - 同步包装为 Promise + 超时控制
 *  - TLS verify 通过 process.env.HTTPS_TLS_VERIFY 控制（默认 verify=true）
 *  - 健康度：连续 N 次 publish 失败 → available=false
 */

import https from "node:https";
import http from "node:http";
import { URL } from "node:url";
import {
  BaseChannelAdapter,
  type ChannelHealth,
  packageToPublishPayload,
} from "./channel.js";
import type { PublishContext } from "../../domain/distribution.js";

export interface HttpsChannelOptions {
  /** 每个 member 的 endpoint 解析器；不提供时使用 process.env.HTTPS_AGENT_BASE_URL */
  resolveEndpoint?: (member: { hospital_id: string; name: string }) => string | undefined;
  /** 共享 API Key（简单共享密钥）；成员不同密钥请用 resolveEndpoint 自管理 */
  apiKey?: string;
  /** 每成员医院可注入不同 API Key */
  apiKeyResolver?: (member: { hospital_id: string }) => string | undefined;
  /** 请求超时（ms） */
  timeoutMs?: number;
  /** 是否校验 TLS 证书 */
  tlsVerify?: boolean;
  /** 失败阈值（连续失败 N 次 → available=false） */
  failureThreshold?: number;
  /** dry-run 模式（不实际发出请求，直接返回成功） */
  dryRun?: boolean;
}

export const DEFAULT_TIMEOUT_MS = 4000;
export const DEFAULT_FAILURE_THRESHOLD = 3;

export class HttpsChannel extends BaseChannelAdapter {
  readonly name = "https";
  readonly mock = false;

  private readonly resolveEndpoint: (member: { hospital_id: string; name: string }) => string | undefined;
  private readonly apiKey: string | undefined;
  private readonly apiKeyResolver: ((member: { hospital_id: string }) => string | undefined) | undefined;
  private readonly timeoutMs: number;
  private readonly tlsVerify: boolean;
  private readonly failureThreshold: number;
  private readonly dryRun: boolean;

  private consecutiveFailures = 0;
  private lastLatencyMs = 0;
  private lastCheckIso = new Date().toISOString();
  private publishCount = 0;
  private publishSuccessCount = 0;

  constructor(opts: HttpsChannelOptions = {}) {
    super();
    this.resolveEndpoint = opts.resolveEndpoint ?? defaultEndpointResolver;
    this.apiKey = opts.apiKey ?? process.env.HTTPS_API_KEY;
    this.apiKeyResolver = opts.apiKeyResolver;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.tlsVerify = opts.tlsVerify ?? process.env.HTTPS_TLS_VERIFY !== "false";
    this.failureThreshold = opts.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    this.dryRun = opts.dryRun ?? process.env.HTTPS_DRY_RUN === "true";
  }

  // -----------------------------------------------------------------------
  // publish
  // -----------------------------------------------------------------------

  async publish(ctx: PublishContext): Promise<{ delivered: boolean; reason?: string }> {
    this.publishCount++;
    this.lastCheckIso = new Date().toISOString();
    const start = Date.now();

    // dry-run：直接成功
    if (this.dryRun) {
      this.lastLatencyMs = Math.max(1, Date.now() - start);
      this.publishSuccessCount++;
      this.consecutiveFailures = 0;
      return { delivered: true };
    }

    const endpoint = this.resolveEndpoint(ctx.member);
    if (!endpoint) {
      this.consecutiveFailures++;
      return {
        delivered: false,
        reason: `no https endpoint configured for hospital ${ctx.member.hospital_id}`,
      };
    }
    const key = this.apiKeyResolver?.(ctx.member) ?? this.apiKey;
    if (!key) {
      this.consecutiveFailures++;
      return {
        delivered: false,
        reason: `no api key configured for https channel`,
      };
    }

    let url: URL;
    try {
      url = new URL(endpoint);
    } catch (e) {
      this.consecutiveFailures++;
      return {
        delivered: false,
        reason: `invalid endpoint url: ${e instanceof Error ? e.message : String(e)}`,
      };
    }

    const body = JSON.stringify(packageToPublishPayload(ctx.pkg));
    const isHttps = url.protocol === "https:";
    const lib = isHttps ? https : http;

    try {
      const status = await postJson(lib, url, {
        headers: {
          "X-API-Key": key,
          "X-Pkg-Id": ctx.pkg.rule_package_id,
          "X-Hospital-Id": ctx.member.hospital_id,
          "X-Distribution-Id": ctx.distributionId,
          "X-Attempt": String(ctx.attempt),
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body).toString(),
        },
        body,
        timeoutMs: this.timeoutMs,
        tlsVerify: this.tlsVerify,
      });

      if (status >= 200 && status < 300) {
        this.lastLatencyMs = Date.now() - start;
        this.publishSuccessCount++;
        this.consecutiveFailures = 0;
        return { delivered: true };
      }
      this.consecutiveFailures++;
      return {
        delivered: false,
        reason: `http status ${status}`,
      };
    } catch (e) {
      this.consecutiveFailures++;
      this.lastLatencyMs = Date.now() - start;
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
    const available = this.consecutiveFailures < this.failureThreshold;
    const packetLoss = this.publishCount === 0
      ? 0
      : 1 - this.publishSuccessCount / this.publishCount;
    return {
      channel: this.name,
      available,
      latency_ms: this.lastLatencyMs,
      packet_loss: Math.max(0, Math.min(1, packetLoss)),
      last_check: this.lastCheckIso,
      error: available ? undefined : `${this.consecutiveFailures} consecutive failures`,
    };
  }

  /** 测试用：直接重置健康度计数 */
  resetHealthForTest(): void {
    this.consecutiveFailures = 0;
    this.lastLatencyMs = 0;
    this.publishCount = 0;
    this.publishSuccessCount = 0;
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function defaultEndpointResolver(member: {
  hospital_id: string;
  name: string;
}): string | undefined {
  // 1) 显式 base url：用 hospital_id 路径拼接
  const base = process.env.HTTPS_AGENT_BASE_URL;
  if (base) {
    const trimmed = base.replace(/\/$/, "");
    return `${trimmed}/api/v1/packages`;
  }
  // 2) 没有 base url：返回 undefined，由 publish 流程处理为不可用
  return undefined;
}

interface PostOptions {
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  tlsVerify: boolean;
}

function postJson(
  lib: typeof https | typeof http,
  url: URL,
  opts: PostOptions,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const reqOpts: https.RequestOptions | http.RequestOptions = {
      method: "POST",
      hostname: url.hostname,
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      path: url.pathname + (url.search || ""),
      headers: opts.headers,
      timeout: opts.timeoutMs,
    };
    // 仅 https 上有意义
    if (lib === https) {
      (reqOpts as https.RequestOptions).rejectUnauthorized = opts.tlsVerify;
    }

    const req = lib.request(reqOpts, (res) => {
      // 排空 body 以便复用 socket
      res.on("data", () => {});
      res.on("end", () => resolve(res.statusCode ?? 0));
      res.on("error", () => {});
    });

    req.on("timeout", () => {
      req.destroy(new Error(`https request timeout after ${opts.timeoutMs}ms`));
    });
    req.on("error", (err) => reject(err));

    req.write(opts.body);
    req.end();
  });
}
