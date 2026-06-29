/**
 * antibiotic-rule-fleet · 整改工单 REST 路由（Task #13 · M7）
 *
 * 端点：
 *  POST /api/v1/tickets                   创建工单（通常由拦截器自动调用）
 *  GET  /api/v1/tickets                   列表（支持 state / hospital_id / responsible_dept / sla / limit）
 *  GET  /api/v1/tickets/:id               详情（含 SLA 报告）
 *  POST /api/v1/tickets/:id/assign        分派（open/assigned → assigned/in_progress）
 *  POST /api/v1/tickets/:id/resolve       解决（→ resolved）
 *  POST /api/v1/tickets/:id/appeal        申诉（→ appealed）
 *  POST /api/v1/tickets/:id/close         闭环（→ closed）
 *  POST /api/v1/tickets/:id/reopen        重新打开（→ reopened）
 *  GET  /api/v1/tickets/distribution      状态分布（by_state / by_severity / by_sla）
 *
 * 设计要点：
 *  - RectificationTicketStore 通过 deps 注入，便于测试 / 切换 PgStore
 *  - AuditStore 可选注入；M5 整合时打开
 *  - 错误码 → HTTP 状态映射：NOT_FOUND → 404 / ILLEGAL_TRANSITION → 409 / 其余 → 400
 */

import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { z } from "zod";
import {
  createTicket,
  assignTicket,
  resolveTicket,
  appealTicket,
  closeTicket,
  reopenTicket,
  computeSla,
  stateDistribution,
  TicketError,
  type RectificationTicketStore,
  type TicketState,
  type SlaStatus,
} from "../domain/rectification.js";
import type { AuditStore } from "../domain/audit.js";

// ---------------------------------------------------------------------------
// zod schemas
// ---------------------------------------------------------------------------

const TicketStateSchema = z.enum([
  "open",
  "assigned",
  "in_progress",
  "resolved",
  "appealed",
  "closed",
  "reopened",
]);

const SlaStatusSchema = z.enum(["within", "warning", "breached"]);

const SeveritySchema = z.enum(["low", "med", "high"]);
const DecisionSchema = z.enum(["block", "escalate"]);
const SourceSchema = z.enum(["block", "escalate", "manual"]).default("block");

const CreateTicketBody = z.object({
  pkg_id: z.string().min(1),
  hospital_id: z.string().min(1),
  responsible_dept: z.string().optional(),
  source_event_id: z.string().min(1),
  order_pseudo_id: z.string().min(1),
  decision: DecisionSchema,
  severity: SeveritySchema,
  rule_id: z.string().nullable().default(null),
  reason: z.string().min(1),
  source: SourceSchema,
  actor: z.string().optional(),
});

const AssignBody = z.object({
  assignee: z.string().min(1),
  note: z.string().optional(),
  actor: z.string().optional(),
});

const ResolveBody = z.object({
  resolution_note: z.string().min(1),
  actor: z.string().optional(),
});

const AppealBody = z.object({
  appellant: z.string().min(1),
  reason: z.string().min(1),
  evidence: z.string().min(1),
  actor: z.string().optional(),
});

const CloseBody = z.object({
  note: z.string().optional(),
  actor: z.string().optional(),
});

const ReopenBody = z.object({
  reason: z.string().min(1),
  actor: z.string().optional(),
});

const ListQuery = z.object({
  state: TicketStateSchema.optional(),
  hospital_id: z.string().optional(),
  responsible_dept: z.string().optional(),
  sla: SlaStatusSchema.optional(),
  limit: z.coerce.number().int().positive().max(500).optional(),
});

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export interface RectificationRouteDeps {
  ticketStore: RectificationTicketStore;
  auditStore?: AuditStore;
}

export const rectificationRoutes: FastifyPluginAsync<RectificationRouteDeps> = async (
  app: FastifyInstance,
  opts,
) => {
  const ticketStore = opts.ticketStore;
  const auditStore = opts.auditStore;

  // POST /api/v1/tickets — 创建工单
  app.post("/api/v1/tickets", async (req, reply) => {
    const parsed = CreateTicketBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "BAD_REQUEST",
        details: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
    }
    const body = parsed.data;
    try {
      const ticket = await createTicket(
        {
          pkg_id: body.pkg_id,
          hospital_id: body.hospital_id,
          responsible_dept: body.responsible_dept ?? "",
          source_event_id: body.source_event_id,
          order_pseudo_id: body.order_pseudo_id,
          decision: body.decision,
          severity: body.severity,
          rule_id: body.rule_id,
          reason: body.reason,
          source: body.source,
          actor: body.actor,
        },
        { store: ticketStore, auditStore },
      );
      return reply.code(201).send(ticket);
    } catch (e) {
      return handleTicketError(e, reply);
    }
  });

  // GET /api/v1/tickets — 列表
  app.get("/api/v1/tickets", async (req, reply) => {
    const parsed = ListQuery.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "BAD_REQUEST",
        details: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
    }
    const q = parsed.data;
    const tickets = await ticketStore.list({
      state: q.state as TicketState | undefined,
      hospital_id: q.hospital_id,
      responsible_dept: q.responsible_dept,
      sla: q.sla as SlaStatus | undefined,
      limit: q.limit,
    });
    // 附带 SLA 报告
    const now = new Date();
    const items = tickets.map((t) => ({
      ...t,
      sla: computeSla(t, now),
    }));
    return reply.send({ items, total: items.length });
  });

  // GET /api/v1/tickets/distribution — 状态分布
  app.get("/api/v1/tickets/distribution", async (_req, reply) => {
    const dist = await stateDistribution({ store: ticketStore });
    return reply.send({ ...dist, generated_at: new Date().toISOString() });
  });

  // GET /api/v1/tickets/:id — 详情
  app.get<{ Params: { id: string } }>(
    "/api/v1/tickets/:id",
    async (req, reply) => {
      const ticket = await ticketStore.get(req.params.id);
      if (!ticket) return reply.code(404).send({ error: "NOT_FOUND" });
      return reply.send({ ...ticket, sla: computeSla(ticket) });
    },
  );

  // POST /api/v1/tickets/:id/assign
  app.post<{ Params: { id: string } }>(
    "/api/v1/tickets/:id/assign",
    async (req, reply) => {
      const parsed = AssignBody.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: "BAD_REQUEST",
          details: parsed.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        });
      }
      try {
        const ticket = await assignTicket(
          req.params.id,
          {
            assignee: parsed.data.assignee,
            note: parsed.data.note,
            actor: parsed.data.actor,
          },
          { store: ticketStore, auditStore },
        );
        return reply.code(200).send(ticket);
      } catch (e) {
        return handleTicketError(e, reply);
      }
    },
  );

  // POST /api/v1/tickets/:id/resolve
  app.post<{ Params: { id: string } }>(
    "/api/v1/tickets/:id/resolve",
    async (req, reply) => {
      const parsed = ResolveBody.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: "BAD_REQUEST",
          details: parsed.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        });
      }
      try {
        const ticket = await resolveTicket(
          req.params.id,
          { resolution_note: parsed.data.resolution_note, actor: parsed.data.actor },
          { store: ticketStore, auditStore },
        );
        return reply.code(200).send(ticket);
      } catch (e) {
        return handleTicketError(e, reply);
      }
    },
  );

  // POST /api/v1/tickets/:id/appeal
  app.post<{ Params: { id: string } }>(
    "/api/v1/tickets/:id/appeal",
    async (req, reply) => {
      const parsed = AppealBody.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: "BAD_REQUEST",
          details: parsed.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        });
      }
      try {
        const ticket = await appealTicket(
          req.params.id,
          {
            appellant: parsed.data.appellant,
            reason: parsed.data.reason,
            evidence: parsed.data.evidence,
            actor: parsed.data.actor,
          },
          { store: ticketStore, auditStore },
        );
        return reply.code(200).send(ticket);
      } catch (e) {
        return handleTicketError(e, reply);
      }
    },
  );

  // POST /api/v1/tickets/:id/close
  app.post<{ Params: { id: string } }>(
    "/api/v1/tickets/:id/close",
    async (req, reply) => {
      const parsed = CloseBody.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: "BAD_REQUEST",
          details: parsed.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        });
      }
      try {
        const ticket = await closeTicket(
          req.params.id,
          { note: parsed.data.note, actor: parsed.data.actor },
          { store: ticketStore, auditStore },
        );
        return reply.code(200).send(ticket);
      } catch (e) {
        return handleTicketError(e, reply);
      }
    },
  );

  // POST /api/v1/tickets/:id/reopen
  app.post<{ Params: { id: string } }>(
    "/api/v1/tickets/:id/reopen",
    async (req, reply) => {
      const parsed = ReopenBody.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: "BAD_REQUEST",
          details: parsed.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        });
      }
      try {
        const ticket = await reopenTicket(
          req.params.id,
          { reason: parsed.data.reason, actor: parsed.data.actor },
          { store: ticketStore, auditStore },
        );
        return reply.code(200).send(ticket);
      } catch (e) {
        return handleTicketError(e, reply);
      }
    },
  );
};

// ---------------------------------------------------------------------------
// Error → HTTP 映射
// ---------------------------------------------------------------------------

function handleTicketError(
  e: unknown,
  reply: import("fastify").FastifyReply,
): import("fastify").FastifyReply {
  if (e instanceof TicketError) {
    const code = e.code;
    if (code === "NOT_FOUND") {
      return reply.code(404).send({ error: code, message: e.message });
    }
    if (
      code === "ILLEGAL_TRANSITION" ||
      code === "ILLEGAL_APPEAL" ||
      code === "ILLEGAL_CLOSE" ||
      code === "ILLEGAL_REOPEN" ||
      code === "ALREADY_CLOSED" ||
      code === "UNDER_APPEAL"
    ) {
      return reply.code(409).send({ error: code, message: e.message });
    }
    return reply.code(400).send({ error: code, message: e.message });
  }
  throw e;
}
