/**
 * antibiotic-rule-fleet · 飞检就绪报告路由（M5）
 *
 * GET /inspection/:pkgId
 *   - Query params:
 *       format = jsonld | pdf | zip | manifest   (default: manifest 返回清单 + 内嵌 base64)
 *       include_events_csv = true | false        (default: true)
 *   - Headers:
 *       Content-Disposition: attachment; filename="<pkgId>-inspection-pack.<ext>"
 *   - Returns:
 *       format=manifest → JSON { manifest: InspectionPackManifest }
 *       format=jsonld   → JSON-LD string (Content-Type: application/ld+json)
 *       format=pdf      → application/pdf
 *       format=zip      → application/zip (Content-Type: application/zip)
 *
 * 路由不直接依赖 AuditStore，而是通过传入的 factory 函数注入；
 * 便于测试与多 store 实例共存。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import {
  generateInspectionPack,
  type InspectionPackInput,
  type InspectionPackManifest,
} from "../domain/inspection-pack.js";
import type { AuditStore, SignerCertSnapshot } from "../domain/inspection-pack.js";

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export interface InspectionReportDeps {
  /**
   * 工厂：从 pkgId 取出对应的 store + rule_package + signer_certs。
   * 实际生产由 M11 接入 Postgres；本轮为内存实现。
   */
  resolvePack(pkgId: string): {
    store: AuditStore;
    rule_package: InspectionPackInput["rule_package"];
    signer_certs: SignerCertSnapshot[];
  } | null;
}

export interface InspectionReportRouteOptions {
  deps: InspectionReportDeps;
}

// ---------------------------------------------------------------------------
// 路由注册
// ---------------------------------------------------------------------------

export function registerInspectionReportRoute(
  app: FastifyInstance,
  options: InspectionReportRouteOptions,
): void {
  const { deps } = options;

  app.get("/inspection/:pkgId", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = req.params as { pkgId: string };
    const query = req.query as {
      format?: string;
      include_events_csv?: string;
    };
    const format = (query.format ?? "manifest").toLowerCase();
    const includeCsv = query.include_events_csv !== "false";

    const resolved = deps.resolvePack(params.pkgId);
    if (!resolved) {
      return reply.code(404).send({
        error: "PACKAGE_NOT_FOUND",
        message: `pkg ${params.pkgId} not found`,
      });
    }

    const input: InspectionPackInput = {
      pkg_id: params.pkgId,
      rule_package: resolved.rule_package,
      signer_certs: resolved.signer_certs,
      store: resolved.store,
      include_events_csv: includeCsv,
    };

    const pack = generateInspectionPack(input);

    const safeName = params.pkgId.replace(/[^A-Za-z0-9_.-]/g, "_");

    switch (format) {
      case "jsonld":
        return reply
          .header("Content-Type", "application/ld+json; charset=utf-8")
          .header(
            "Content-Disposition",
            `attachment; filename="${safeName}-inspection-pack.jsonld"`,
          )
          .send(pack.jsonld);

      case "pdf":
        return reply
          .header("Content-Type", "application/pdf")
          .header(
            "Content-Disposition",
            `attachment; filename="${safeName}-inspection-pack.pdf"`,
          )
          .send(pack.pdf);

      case "zip":
        return reply
          .header("Content-Type", "application/zip")
          .header(
            "Content-Disposition",
            `attachment; filename="${safeName}-inspection-pack.zip"`,
          )
          .send(pack.zip);

      case "manifest":
      default:
        const m: InspectionPackManifest = pack.manifest;
        return reply.code(200).send({ manifest: m });
    }
  });
}