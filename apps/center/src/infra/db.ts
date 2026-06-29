/**
 * antibiotic-rule-fleet · 中心 API 持久化层（Task #4 + Task #6）
 *
 * 设计要点：
 *  - 提供 InMemoryStore（默认 / 测试）+ PostgresStore（生产可切换）两套实现
 *  - 四表 schema：rule_packages / distributions / acks / dlq
 *  - 表迁移 idempotent（IF NOT EXISTS）；可在不重建 DB 的情况下重复运行
 *  - Repo 抽象类，Fastify 路由和 distribution 调度器均依赖 Repo 接口
 *  - 无外部依赖强制：DB_URL 缺失或 pg 不可用时自动回退到 InMemoryStore，避免 demo 阻塞
 *
 * 表结构（Postgres 同步落到 InMemoryStore 内存对象）：
 *  rule_packages:
 *    id TEXT PRIMARY KEY        -- uuid (rule_package_id)
 *    version TEXT NOT NULL
 *    ddd_table_version TEXT NOT NULL
 *    state TEXT NOT NULL        -- sealed / distributing / retired / draft / ...
 *    payload JSONB NOT NULL     -- 完整 SealedRulePackage（包含双签核链）
 *    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
 *
 *  distributions:
 *    id TEXT PRIMARY KEY        -- uuid
 *    pkg_id TEXT NOT NULL REFERENCES rule_packages(id)
 *    member_count INT NOT NULL
 *    threshold REAL NOT NULL DEFAULT 0.95
 *    status TEXT NOT NULL       -- pending / completed / partial
 *    started_at TIMESTAMPTZ NOT NULL DEFAULT now()
 *    completed_at TIMESTAMPTZ
 *
 *  acks:
 *    id BIGSERIAL PRIMARY KEY
 *    distribution_id TEXT NOT NULL REFERENCES distributions(id)
 *    pkg_id TEXT NOT NULL
 *    hospital_id TEXT NOT NULL
 *    status TEXT NOT NULL       -- ok / failed / timeout
 *    error_code TEXT
 *    error_message TEXT
 *    latency_ms INT
 *    received_at TIMESTAMPTZ NOT NULL DEFAULT now()
 *    UNIQUE(distribution_id, hospital_id)
 *
 *  dlq (Task #6 · 分发死信队列):
 *    id TEXT PRIMARY KEY        -- uuid
 *    pkg_id TEXT NOT NULL
 *    hospital_id TEXT NOT NULL
 *    distribution_id TEXT
 *    reason TEXT NOT NULL       -- PUBLISH_FAILED / ACK_TIMEOUT / SIGNATURE_INVALID / ...
 *    error_code TEXT
 *    error_message TEXT
 *    retry_count INT NOT NULL DEFAULT 0
 *    max_retries INT NOT NULL DEFAULT 3
 *    next_retry_at TIMESTAMPTZ -- 指数退避调度：1m / 5m / 30m
 *    status TEXT NOT NULL DEFAULT 'pending'   -- pending / replaying / replayed / abandoned
 *    enqueued_at TIMESTAMPTZ NOT NULL DEFAULT now()
 *    replayed_at TIMESTAMPTZ
 *    last_attempt_at TIMESTAMPTZ
 *    payload JSONB              -- 原始包上下文（pkg 摘要 + channel name + 最后一次错误）
 */

import { randomUUID } from "node:crypto";

// ---------------------------------------------------------------------------
// Repo 接口
// ---------------------------------------------------------------------------

export interface RulePackageRow {
  id: string;
  version: string;
  ddd_table_version: string;
  state: string;
  payload: unknown;
  created_at: string;
}

export interface DistributionRow {
  id: string;
  pkg_id: string;
  member_count: number;
  threshold: number;
  status: "pending" | "completed" | "partial" | "failed";
  started_at: string;
  completed_at: string | null;
}

export interface AckRow {
  id: number;
  distribution_id: string;
  pkg_id: string;
  hospital_id: string;
  status: "ok" | "failed" | "timeout";
  error_code: string | null;
  error_message: string | null;
  latency_ms: number | null;
  received_at: string;
}

/**
 * DLQ 行（Task #6）。
 *  - reason: 标准化失败原因枚举（PUBLISH_FAILED / ACK_TIMEOUT / SIGNATURE_INVALID / CHANNEL_UNAVAILABLE / UNKNOWN）
 *  - status: pending(待重试) / replaying(正在重放) / replayed(已成功重放) / abandoned(已弃用，不再尝试)
 *  - retry_count / max_retries: 已重试次数 / 最大重试次数（达到 max_retries 后 status 切到 abandoned）
 *  - next_retry_at: 指数退避（1m / 5m / 30m）后的下次重试时刻，由 scheduler 消费
 */
export type DlqReason =
  | "PUBLISH_FAILED"
  | "ACK_TIMEOUT"
  | "SIGNATURE_INVALID"
  | "CHANNEL_UNAVAILABLE"
  | "INTERNAL_ERROR";

export type DlqStatus = "pending" | "replaying" | "replayed" | "abandoned";

export interface DlqEntryRow {
  id: string;
  pkg_id: string;
  hospital_id: string;
  distribution_id: string | null;
  reason: DlqReason;
  error_code: string | null;
  error_message: string | null;
  retry_count: number;
  max_retries: number;
  next_retry_at: string | null;
  status: DlqStatus;
  enqueued_at: string;
  replayed_at: string | null;
  last_attempt_at: string | null;
  payload: unknown;
}

export interface Repo {
  /** 后端标识：memory / postgres（实现类各自定义；这里只用于类型推断） */
  readonly backend: string;
  /** 健康检查 */
  health(): Promise<{ ok: boolean; backend: string }>;
  /** 幂等运行 schema 迁移 */
  migrate(): Promise<void>;
  /** 关闭底层连接（pg pool end / 内存清空） */
  close(): Promise<void>;

  // rule_packages
  saveRulePackage(row: Omit<RulePackageRow, "created_at"> & { created_at?: string }): Promise<RulePackageRow>;
  getRulePackage(id: string): Promise<RulePackageRow | null>;
  listRulePackages(limit?: number): Promise<RulePackageRow[]>;
  updateRulePackageState(id: string, state: string): Promise<void>;

  // distributions
  saveDistribution(row: Omit<DistributionRow, "started_at" | "completed_at"> & { started_at?: string; completed_at?: string | null }): Promise<DistributionRow>;
  getDistribution(id: string): Promise<DistributionRow | null>;
  updateDistributionStatus(id: string, status: DistributionRow["status"], completed_at?: string): Promise<void>;

  // acks
  saveAck(row: Omit<AckRow, "id" | "received_at"> & { id?: number; received_at?: string }): Promise<AckRow>;
  listAcksByDistribution(distributionId: string): Promise<AckRow[]>;
  countAcksByStatus(distributionId: string): Promise<{ ok: number; failed: number; timeout: number }>;

  // dlq (Task #6)
  saveDlqEntry(row: Omit<DlqEntryRow, "enqueued_at"> & { enqueued_at?: string }): Promise<DlqEntryRow>;
  getDlqEntry(id: string): Promise<DlqEntryRow | null>;
  listDlqEntries(filter?: {
    status?: DlqStatus;
    hospital_id?: string;
    pkg_id?: string;
    distribution_id?: string;
    limit?: number;
  }): Promise<DlqEntryRow[]>;
  updateDlqEntry(id: string, patch: Partial<Omit<DlqEntryRow, "id" | "enqueued_at">>): Promise<DlqEntryRow>;
  countDlqByStatus(): Promise<Record<DlqStatus, number>>;
}

// ---------------------------------------------------------------------------
// In-Memory 实现（默认；测试也用此）
// ---------------------------------------------------------------------------

export class InMemoryStore implements Repo {
  public readonly backend = "memory";
  private pkgs = new Map<string, RulePackageRow>();
  private dists = new Map<string, DistributionRow>();
  private acks: AckRow[] = [];
  private dlq: DlqEntryRow[] = [];
  private ackCounter = 1;

  async health(): Promise<{ ok: boolean; backend: string }> {
    return { ok: true, backend: this.backend };
  }

  async migrate(): Promise<void> {
    // No-op: 内存结构天然满足 schema；保留接口对齐 PgStore
    return;
  }

  async close(): Promise<void> {
    this.pkgs.clear();
    this.dists.clear();
    this.acks = [];
    this.dlq = [];
  }

  async saveRulePackage(row: Omit<RulePackageRow, "created_at"> & { created_at?: string }): Promise<RulePackageRow> {
    const created_at = row.created_at ?? new Date().toISOString();
    const full: RulePackageRow = { ...row, created_at };
    this.pkgs.set(full.id, full);
    return full;
  }

  async getRulePackage(id: string): Promise<RulePackageRow | null> {
    return this.pkgs.get(id) ?? null;
  }

  async listRulePackages(limit = 100): Promise<RulePackageRow[]> {
    return Array.from(this.pkgs.values())
      .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
      .slice(0, limit);
  }

  async updateRulePackageState(id: string, state: string): Promise<void> {
    const row = this.pkgs.get(id);
    if (!row) throw new Error(`rule_package ${id} not found`);
    row.state = state;
  }

  async saveDistribution(row: Omit<DistributionRow, "started_at" | "completed_at"> & { started_at?: string; completed_at?: string | null }): Promise<DistributionRow> {
    const started_at = row.started_at ?? new Date().toISOString();
    const full: DistributionRow = { ...row, started_at, completed_at: row.completed_at ?? null };
    this.dists.set(full.id, full);
    return full;
  }

  async getDistribution(id: string): Promise<DistributionRow | null> {
    return this.dists.get(id) ?? null;
  }

  async updateDistributionStatus(id: string, status: DistributionRow["status"], completed_at?: string): Promise<void> {
    const row = this.dists.get(id);
    if (!row) throw new Error(`distribution ${id} not found`);
    row.status = status;
    row.completed_at = completed_at ?? new Date().toISOString();
  }

  async saveAck(row: Omit<AckRow, "id" | "received_at"> & { id?: number; received_at?: string }): Promise<AckRow> {
    const id = row.id ?? this.ackCounter++;
    const received_at = row.received_at ?? new Date().toISOString();
    const full: AckRow = { ...row, id, received_at };
    // UPSERT 语义：同一 (distribution_id, hospital_id) 后写覆盖前写（与 PgStore ON CONFLICT 一致）
    const existingIdx = this.acks.findIndex(
      (a) => a.distribution_id === row.distribution_id && a.hospital_id === row.hospital_id,
    );
    if (existingIdx >= 0) {
      this.acks[existingIdx] = full;
    } else {
      this.acks.push(full);
    }
    return full;
  }

  async listAcksByDistribution(distributionId: string): Promise<AckRow[]> {
    return this.acks.filter((a) => a.distribution_id === distributionId);
  }

  async countAcksByStatus(distributionId: string): Promise<{ ok: number; failed: number; timeout: number }> {
    const out = { ok: 0, failed: 0, timeout: 0 };
    for (const a of this.acks) {
      if (a.distribution_id !== distributionId) continue;
      out[a.status]++;
    }
    return out;
  }

  // dlq (Task #6) -----------------------------------------------------------
  async saveDlqEntry(row: Omit<DlqEntryRow, "enqueued_at"> & { enqueued_at?: string }): Promise<DlqEntryRow> {
    const enqueued_at = row.enqueued_at ?? new Date().toISOString();
    const full: DlqEntryRow = { ...row, enqueued_at };
    // 入队幂等：相同 (pkg_id, hospital_id, reason) 已存在 pending → 不重复入队
    const existingIdx = this.dlq.findIndex(
      (d) =>
        d.pkg_id === row.pkg_id &&
        d.hospital_id === row.hospital_id &&
        d.reason === row.reason &&
        d.status === "pending",
    );
    if (existingIdx >= 0) {
      // 已存在 pending 记录 → 仅更新错误信息与重试计数
      const existing = this.dlq[existingIdx];
      existing.error_code = row.error_code;
      existing.error_message = row.error_message;
      existing.retry_count = Math.max(existing.retry_count, row.retry_count);
      existing.next_retry_at = row.next_retry_at;
      existing.payload = row.payload;
      existing.last_attempt_at = row.last_attempt_at ?? existing.last_attempt_at;
      return existing;
    }
    this.dlq.push(full);
    return full;
  }

  async getDlqEntry(id: string): Promise<DlqEntryRow | null> {
    return this.dlq.find((d) => d.id === id) ?? null;
  }

  async listDlqEntries(filter: {
    status?: DlqStatus;
    hospital_id?: string;
    pkg_id?: string;
    distribution_id?: string;
    limit?: number;
  } = {}): Promise<DlqEntryRow[]> {
    const limit = filter.limit ?? 200;
    return this.dlq
      .filter((d) => {
        if (filter.status && d.status !== filter.status) return false;
        if (filter.hospital_id && d.hospital_id !== filter.hospital_id) return false;
        if (filter.pkg_id && d.pkg_id !== filter.pkg_id) return false;
        if (filter.distribution_id && d.distribution_id !== filter.distribution_id) return false;
        return true;
      })
      .sort((a, b) => (a.enqueued_at < b.enqueued_at ? 1 : -1))
      .slice(0, limit);
  }

  async updateDlqEntry(id: string, patch: Partial<Omit<DlqEntryRow, "id" | "enqueued_at">>): Promise<DlqEntryRow> {
    const idx = this.dlq.findIndex((d) => d.id === id);
    if (idx < 0) throw new Error(`dlq entry ${id} not found`);
    const merged: DlqEntryRow = { ...this.dlq[idx], ...patch, id: this.dlq[idx].id, enqueued_at: this.dlq[idx].enqueued_at };
    this.dlq[idx] = merged;
    return merged;
  }

  async countDlqByStatus(): Promise<Record<DlqStatus, number>> {
    const out: Record<DlqStatus, number> = { pending: 0, replaying: 0, replayed: 0, abandoned: 0 };
    for (const d of this.dlq) out[d.status]++;
    return out;
  }
}

// ---------------------------------------------------------------------------
// Postgres 实现（生产可选）
// ---------------------------------------------------------------------------

/**
 * Postgres 实现。当 DB_URL 提供时启用；否则抛错（由 selectRepo 决定是否回退）。
 * Schema 通过 runMigrations 幂等创建。
 */
export class PgStore implements Repo {
  public readonly backend = "postgres";
  private readonly pool: import("pg").Pool;

  constructor(pool: import("pg").Pool) {
    this.pool = pool;
  }

  async health(): Promise<{ ok: boolean; backend: string }> {
    try {
      await this.pool.query("SELECT 1");
      return { ok: true, backend: this.backend };
    } catch (e) {
      return { ok: false, backend: this.backend };
    }
  }

  async migrate(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS rule_packages (
        id TEXT PRIMARY KEY,
        version TEXT NOT NULL,
        ddd_table_version TEXT NOT NULL,
        state TEXT NOT NULL,
        payload JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_rule_packages_state ON rule_packages(state);

      CREATE TABLE IF NOT EXISTS distributions (
        id TEXT PRIMARY KEY,
        pkg_id TEXT NOT NULL REFERENCES rule_packages(id),
        member_count INT NOT NULL,
        threshold REAL NOT NULL DEFAULT 0.95,
        status TEXT NOT NULL,
        started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        completed_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_distributions_pkg_id ON distributions(pkg_id);

      CREATE TABLE IF NOT EXISTS acks (
        id BIGSERIAL PRIMARY KEY,
        distribution_id TEXT NOT NULL REFERENCES distributions(id),
        pkg_id TEXT NOT NULL,
        hospital_id TEXT NOT NULL,
        status TEXT NOT NULL,
        error_code TEXT,
        error_message TEXT,
        latency_ms INT,
        received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE(distribution_id, hospital_id)
      );
      CREATE INDEX IF NOT EXISTS idx_acks_distribution_id ON acks(distribution_id);

      CREATE TABLE IF NOT EXISTS dlq (
        id TEXT PRIMARY KEY,
        pkg_id TEXT NOT NULL,
        hospital_id TEXT NOT NULL,
        distribution_id TEXT,
        reason TEXT NOT NULL,
        error_code TEXT,
        error_message TEXT,
        retry_count INT NOT NULL DEFAULT 0,
        max_retries INT NOT NULL DEFAULT 3,
        next_retry_at TIMESTAMPTZ,
        status TEXT NOT NULL DEFAULT 'pending',
        enqueued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        replayed_at TIMESTAMPTZ,
        last_attempt_at TIMESTAMPTZ,
        payload JSONB
      );
      CREATE INDEX IF NOT EXISTS idx_dlq_status ON dlq(status);
      CREATE INDEX IF NOT EXISTS idx_dlq_pkg_id ON dlq(pkg_id);
      CREATE INDEX IF NOT EXISTS idx_dlq_hospital_id ON dlq(hospital_id);
      CREATE INDEX IF NOT EXISTS idx_dlq_distribution_id ON dlq(distribution_id);
    `);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async saveRulePackage(row: Omit<RulePackageRow, "created_at"> & { created_at?: string }): Promise<RulePackageRow> {
    const created_at = row.created_at ?? new Date().toISOString();
    const { rows } = await this.pool.query(
      `INSERT INTO rule_packages (id, version, ddd_table_version, state, payload, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, payload = EXCLUDED.payload
       RETURNING *`,
      [row.id, row.version, row.ddd_table_version, row.state, row.payload, created_at],
    );
    return rows[0];
  }

  async getRulePackage(id: string): Promise<RulePackageRow | null> {
    const { rows } = await this.pool.query("SELECT * FROM rule_packages WHERE id = $1", [id]);
    return rows[0] ?? null;
  }

  async listRulePackages(limit = 100): Promise<RulePackageRow[]> {
    const { rows } = await this.pool.query(
      "SELECT * FROM rule_packages ORDER BY created_at DESC LIMIT $1",
      [limit],
    );
    return rows;
  }

  async updateRulePackageState(id: string, state: string): Promise<void> {
    await this.pool.query("UPDATE rule_packages SET state = $1 WHERE id = $2", [state, id]);
  }

  async saveDistribution(row: Omit<DistributionRow, "started_at" | "completed_at"> & { started_at?: string; completed_at?: string | null }): Promise<DistributionRow> {
    const started_at = row.started_at ?? new Date().toISOString();
    const completed_at = row.completed_at ?? null;
    const { rows } = await this.pool.query(
      `INSERT INTO distributions (id, pkg_id, member_count, threshold, status, started_at, completed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [row.id, row.pkg_id, row.member_count, row.threshold, row.status, started_at, completed_at],
    );
    return rows[0];
  }

  async getDistribution(id: string): Promise<DistributionRow | null> {
    const { rows } = await this.pool.query("SELECT * FROM distributions WHERE id = $1", [id]);
    return rows[0] ?? null;
  }

  async updateDistributionStatus(id: string, status: DistributionRow["status"], completed_at?: string): Promise<void> {
    const ts = completed_at ?? new Date().toISOString();
    await this.pool.query(
      "UPDATE distributions SET status = $1, completed_at = $2 WHERE id = $3",
      [status, ts, id],
    );
  }

  async saveAck(row: Omit<AckRow, "id" | "received_at"> & { id?: number; received_at?: string }): Promise<AckRow> {
    const { rows } = await this.pool.query(
      `INSERT INTO acks (distribution_id, pkg_id, hospital_id, status, error_code, error_message, latency_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (distribution_id, hospital_id) DO UPDATE SET
         status = EXCLUDED.status,
         error_code = EXCLUDED.error_code,
         error_message = EXCLUDED.error_message,
         latency_ms = EXCLUDED.latency_ms,
         received_at = now()
       RETURNING *`,
      [row.distribution_id, row.pkg_id, row.hospital_id, row.status, row.error_code, row.error_message, row.latency_ms],
    );
    return rows[0];
  }

  async listAcksByDistribution(distributionId: string): Promise<AckRow[]> {
    const { rows } = await this.pool.query(
      "SELECT * FROM acks WHERE distribution_id = $1 ORDER BY received_at ASC",
      [distributionId],
    );
    return rows;
  }

  async countAcksByStatus(distributionId: string): Promise<{ ok: number; failed: number; timeout: number }> {
    const { rows } = await this.pool.query(
      `SELECT status, COUNT(*)::int AS n FROM acks WHERE distribution_id = $1 GROUP BY status`,
      [distributionId],
    );
    const out = { ok: 0, failed: 0, timeout: 0 };
    for (const r of rows) out[r.status as keyof typeof out] = r.n;
    return out;
  }

  // dlq (Task #6) -----------------------------------------------------------
  async saveDlqEntry(row: Omit<DlqEntryRow, "enqueued_at"> & { enqueued_at?: string }): Promise<DlqEntryRow> {
    const enqueued_at = row.enqueued_at ?? new Date().toISOString();
    // 幂等：若 (pkg_id, hospital_id, reason) 已有 pending 记录则更新；否则插入
    const existing = await this.pool.query(
      `SELECT id FROM dlq
         WHERE pkg_id = $1 AND hospital_id = $2 AND reason = $3 AND status = 'pending'
         LIMIT 1`,
      [row.pkg_id, row.hospital_id, row.reason],
    );
    if (existing.rows[0]) {
      const id = existing.rows[0].id as string;
      const { rows } = await this.pool.query(
        `UPDATE dlq SET
           error_code = $2,
           error_message = $3,
           retry_count = GREATEST(retry_count, $4),
           next_retry_at = $5,
           payload = $6,
           last_attempt_at = COALESCE($7, last_attempt_at)
         WHERE id = $1
         RETURNING *`,
        [
          id,
          row.error_code,
          row.error_message,
          row.retry_count,
          row.next_retry_at,
          JSON.stringify(row.payload ?? null),
          row.last_attempt_at,
        ],
      );
      return rows[0];
    }
    const { rows } = await this.pool.query(
      `INSERT INTO dlq
         (id, pkg_id, hospital_id, distribution_id, reason, error_code, error_message,
          retry_count, max_retries, next_retry_at, status, enqueued_at, replayed_at,
          last_attempt_at, payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         RETURNING *`,
      [
        row.id,
        row.pkg_id,
        row.hospital_id,
        row.distribution_id,
        row.reason,
        row.error_code,
        row.error_message,
        row.retry_count,
        row.max_retries,
        row.next_retry_at,
        row.status,
        enqueued_at,
        row.replayed_at,
        row.last_attempt_at,
        JSON.stringify(row.payload ?? null),
      ],
    );
    return rows[0];
  }

  async getDlqEntry(id: string): Promise<DlqEntryRow | null> {
    const { rows } = await this.pool.query("SELECT * FROM dlq WHERE id = $1", [id]);
    return rows[0] ?? null;
  }

  async listDlqEntries(filter: {
    status?: DlqStatus;
    hospital_id?: string;
    pkg_id?: string;
    distribution_id?: string;
    limit?: number;
  } = {}): Promise<DlqEntryRow[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.status) {
      params.push(filter.status);
      where.push(`status = $${params.length}`);
    }
    if (filter.hospital_id) {
      params.push(filter.hospital_id);
      where.push(`hospital_id = $${params.length}`);
    }
    if (filter.pkg_id) {
      params.push(filter.pkg_id);
      where.push(`pkg_id = $${params.length}`);
    }
    if (filter.distribution_id) {
      params.push(filter.distribution_id);
      where.push(`distribution_id = $${params.length}`);
    }
    const limit = filter.limit ?? 200;
    params.push(limit);
    const sql = `SELECT * FROM dlq${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY enqueued_at DESC LIMIT $${params.length}`;
    const { rows } = await this.pool.query(sql, params);
    return rows;
  }

  async updateDlqEntry(id: string, patch: Partial<Omit<DlqEntryRow, "id" | "enqueued_at">>): Promise<DlqEntryRow> {
    const keys = Object.keys(patch);
    if (keys.length === 0) {
      const cur = await this.getDlqEntry(id);
      if (!cur) throw new Error(`dlq entry ${id} not found`);
      return cur;
    }
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const k of keys) {
      const v = (patch as Record<string, unknown>)[k];
      params.push(k === "payload" ? JSON.stringify(v ?? null) : v);
      sets.push(`${k} = $${params.length}`);
    }
    params.push(id);
    const sql = `UPDATE dlq SET ${sets.join(", ")} WHERE id = $${params.length} RETURNING *`;
    const { rows } = await this.pool.query(sql, params);
    if (rows.length === 0) throw new Error(`dlq entry ${id} not found`);
    return rows[0];
  }

  async countDlqByStatus(): Promise<Record<DlqStatus, number>> {
    const { rows } = await this.pool.query("SELECT status, COUNT(*)::int AS n FROM dlq GROUP BY status");
    const out: Record<DlqStatus, number> = { pending: 0, replaying: 0, replayed: 0, abandoned: 0 };
    for (const r of rows) out[r.status as DlqStatus] = r.n;
    return out;
  }
}

// ---------------------------------------------------------------------------
// 工厂：自动选择后端
// ---------------------------------------------------------------------------

let _repoSingleton: Repo | null = null;

/**
 * 选择 Repo 实现：
 *  - 若 DB_URL 提供，尝试创建 pg Pool；成功 → PgStore
 *  - 任何失败 → 回退 InMemoryStore（不阻塞开发 / demo）
 *
 * 通过 resetRepo() 注入自定义 Repo（测试场景）。
 */
export async function selectRepo(opts: { dbUrl?: string } = {}): Promise<Repo> {
  const dbUrl = opts.dbUrl ?? process.env.DB_URL;
  if (dbUrl) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const pg = require("pg") as typeof import("pg");
      const pool = new pg.Pool({ connectionString: dbUrl, max: 5 });
      const store = new PgStore(pool);
      await store.migrate();
      return store;
    } catch (e) {
      // 回退到内存；不抛错
      // eslint-disable-next-line no-console
      console.warn(`[db] PgStore init failed, falling back to InMemoryStore: ${(e as Error).message}`);
    }
  }
  const mem = new InMemoryStore();
  await mem.migrate();
  return mem;
}

/** 获取当前 Repo 单例；不存在则创建 */
export async function getRepo(): Promise<Repo> {
  if (!_repoSingleton) _repoSingleton = await selectRepo();
  return _repoSingleton;
}

/** 重置单例（测试用） */
export function resetRepo(): void {
  _repoSingleton = null;
}

/** 直接注入 Repo（测试用） */
export function setRepo(repo: Repo): void {
  _repoSingleton = repo;
}

/** 生成 UUID v4（包装） */
export function newId(): string {
  return randomUUID();
}