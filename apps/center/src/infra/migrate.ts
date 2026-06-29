/**
 * antibiotic-rule-fleet · SQL 迁移驱动（Task #16 · M1）
 *
 * 设计要点：
 *  - 扫描本目录下 *.sql 文件，按文件名升序执行（保证 001 → 002 顺序）
 *  - 幂等：所有 SQL 自身使用 CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS
 *  - 仅在 PgStore 后端执行；InMemoryStore 走自己的 migrate()（no-op）
 *  - 失败：抛 MigrationError 并给出失败的文件名 + 原始 PG 错误
 *  - 不依赖外部 SQL parser；pg driver 支持 multi-statement queries
 *
 * 备选：与 db.ts#PgStore.migrate() 中的 inline SQL 保持一致。
 *        当 SQL 文件与 inline SQL 同时存在时，以 SQL 文件为准（migrate.ts 优先）
 *        inline SQL 作为离线兜底（保证即使 migrate.ts 未被调用也能创建表）
 */

import { readdir, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";

import type { Repo } from "./db.js";

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

export class MigrationError extends Error {
  public readonly code: string;
  public readonly file?: string;
  constructor(message: string, code = "MIGRATION_FAILED", file?: string) {
    super(message);
    this.name = "MigrationError";
    this.code = code;
    this.file = file;
  }
}

// ---------------------------------------------------------------------------
// 默认 migrations 目录
// ---------------------------------------------------------------------------

/**
 * 解析 migrations 目录路径（相对当前文件）。
 * ESM 模式下 __dirname 不可用，借助 import.meta.url。
 */
export function resolveMigrationsDir(): string {
  // 通过 process.argv[1] / import.meta.url 解析；fallback 到相对路径
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const __filename =
      typeof __dirname !== "undefined" ? join(__dirname, "migrations") : null;
    if (__filename && existsSync(__filename)) return __filename;
  } catch {
    // ignore
  }

  // ESM fallback（vitest 走 tsx / ts）
  try {
    const url = new URL("./migrations/", import.meta.url);
    const p = fileURLToPath(url);
    if (existsSync(p)) return p;
  } catch {
    // ignore
  }

  // 最简兜底：相对 cwd
  return join(process.cwd(), "apps/center/src/infra/migrations");
}

// ---------------------------------------------------------------------------
// 主入口：runMigrations
// ---------------------------------------------------------------------------

export interface MigrationResult {
  applied: string[];
  skipped: string[];
  backend: string;
  started_at: string;
  finished_at: string;
  errors: Array<{ file: string; message: string }>;
}

/**
 * 运行 migrations。
 *  - InMemoryStore: 立即 resolve（no-op + skipped 全部文件）
 *  - PgStore: 读取每个 .sql 并通过 pg driver 执行
 *
 * @param repo  Repo 实例（InMemoryStore / PgStore）
 * @param dir   migrations 目录（默认 resolveMigrationsDir()）
 */
export async function runMigrations(
  repo: Repo,
  dir: string = resolveMigrationsDir(),
): Promise<MigrationResult> {
  const started_at = new Date().toISOString();
  const result: MigrationResult = {
    applied: [],
    skipped: [],
    backend: repo.backend,
    started_at,
    finished_at: started_at,
    errors: [],
  };

  if (repo.backend === "memory") {
    // 内存 store：天然满足 schema；显式记录 skipped 便于审计
    if (!existsSync(dir)) {
      result.skipped.push("(migrations dir not found)");
    } else {
      const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
      for (const f of files) result.skipped.push(f);
    }
    result.finished_at = new Date().toISOString();
    return result;
  }

  // PgStore: 反射取 pool（避免 import pg 类型与运行时冲突）
  if (!existsSync(dir)) {
    throw new MigrationError(`migrations directory not found: ${dir}`, "DIR_MISSING");
  }

  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  if (files.length === 0) {
    throw new MigrationError(`no .sql files found in ${dir}`, "NO_MIGRATIONS");
  }

  // 取 pool
  const pool = (repo as unknown as { pool?: { query: (sql: string) => Promise<unknown> } }).pool;
  if (!pool || typeof pool.query !== "function") {
    throw new MigrationError(
      `Repo (backend=${repo.backend}) does not expose a pg pool; cannot run SQL migrations`,
      "NO_POOL",
    );
  }

  for (const f of files) {
    const fullPath = join(dir, f);
    let sql: string;
    try {
      sql = await readFile(fullPath, "utf8");
    } catch (e) {
      const err = (e as Error).message;
      result.errors.push({ file: f, message: `read failed: ${err}` });
      throw new MigrationError(`read ${f} failed: ${err}`, "READ_FAILED", f);
    }
    try {
      await pool.query(sql);
      result.applied.push(f);
    } catch (e) {
      const err = (e as Error).message;
      result.errors.push({ file: f, message: err });
      throw new MigrationError(`apply ${f} failed: ${err}`, "APPLY_FAILED", f);
    }
  }

  result.finished_at = new Date().toISOString();
  return result;
}

// ---------------------------------------------------------------------------
// 幂等性验证：连续调用两次结果一致
// ---------------------------------------------------------------------------

/**
 * 用于单测与运维脚本：连续跑两遍，第二遍应仍 ok（无报错）。
 * 返回两次的 MigrationResult 供调用方对比。
 */
export async function runMigrationsIdempotent(
  repo: Repo,
  dir: string = resolveMigrationsDir(),
): Promise<{ first: MigrationResult; second: MigrationResult }> {
  const first = await runMigrations(repo, dir);
  const second = await runMigrations(repo, dir);
  return { first, second };
}

// ---------------------------------------------------------------------------
// CLI: 直接通过 node / tsx 运行迁移
// ---------------------------------------------------------------------------

export async function runMigrationsCli(): Promise<number> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { selectRepo } = await import("./db.js");
  const repo = await selectRepo();
  try {
    const res = await runMigrations(repo);
    // eslint-disable-next-line no-console
    console.log(
      `[migrate] backend=${res.backend} applied=${res.applied.length} skipped=${res.skipped.length} errors=${res.errors.length} duration=${
        new Date(res.finished_at).getTime() - new Date(res.started_at).getTime()
      }ms`,
    );
    if (res.applied.length > 0) {
      // eslint-disable-next-line no-console
      console.log(`[migrate] applied files:\n  - ${res.applied.join("\n  - ")}`);
    }
    if (res.skipped.length > 0) {
      // eslint-disable-next-line no-console
      console.log(`[migrate] skipped files:\n  - ${res.skipped.join("\n  - ")}`);
    }
    return 0;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error(`[migrate] FAILED: ${(e as Error).message}`);
    return 1;
  } finally {
    await repo.close();
  }
}

// 兼容 tsx 直接执行
const isMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  (process.argv[1].endsWith("migrate.ts") || process.argv[1].endsWith("migrate.js"));
if (isMain) {
  runMigrationsCli().then((code) => {
    process.exit(code);
  });
}
