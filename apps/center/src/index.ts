/**
 * antibiotic-rule-fleet · 中心 API 入口占位
 *
 * 后续任务（id=2+）将逐步装配：
 *  - Fastify 路由（rule-packages / distribution / dlq / metrics / inspection-report）
 *  - Domain 层（rule-dsl / signer / merkle / audit / ddd / rectification）
 *  - Infra 层（db / channel adapters / anchor backends）
 */

export const SERVICE_NAME = "antibiotic-rule-fleet-center";
export const SERVICE_VERSION = "0.1.0";

export function healthCheck(): { status: "ok"; service: string; version: string } {
  return { status: "ok", service: SERVICE_NAME, version: SERVICE_VERSION };
}