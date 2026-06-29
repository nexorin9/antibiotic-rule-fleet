/**
 * antibiotic-rule-fleet · AnchorRegistry 多锚定后端注册表
 *
 * 设计要点：
 *  - 维护「anchor 记录表」（audit_root 锚定的不可变历史），支持：
 *      register   落盘新 anchor
 *      getAnchor  按 anchor_id 或 seq 查回
 *      listAnchors 列出全部（可按 backend / pkg_id / 时间区间过滤）
 *      verifyAnchor 重新校验（再算 SM3 / 验签）
 *  - 支持多 backend（worm / mock-tsa / rfc3161-tsa）并存；每条 anchor 记录标注 backend。
 *  - 存储：
 *      - Postgres（生产）：audit_anchor 表（migration 008 提供 schema）
 *      - 内存（测试 / 离线）：InMemoryAnchorStore（接口完全一致）
 *  - 锚定策略：
 *      - 默认：worm（本地落盘 + 不可变）
 *      - 演示 / 离线：mock-tsa
 *      - 生产 / 飞检材料：rfc3161-tsa（带 fallback）
 *  - 异常：
 *      - DuplicateAnchorError：同 audit_root 在窗口期内重复 → 视为幂等成功（NOOP）
 *      - BackendMismatchError：register 时 backend 与 store 不匹配
 *
 * 与 M5 审计链路契约：
 *  - anchor-scheduler 调用 register() 自动周期锚定
 *  - inspection-pack 调用 listAnchors(audit_root) 收集所有锚定证据写进 JSON-LD
 *  - verifyAnchor(audit_root) 用于飞检回放
 */

import { randomUUID } from "node:crypto";
import {
  writeOnce as wormWriteOnce,
  readWormAnchor as wormRead,
  listWormAnchors as wormList,
  type WormAnchorReceipt,
} from "./anchor-backends/worm.js";
import {
  generateMockTimestamp as mockTsaGenerate,
  verifyMockTimestamp as mockTsaVerify,
  type MockTsaToken,
} from "./anchor-backends/mock_tsa.js";
import {
  postTsaRequest as rfc3161Post,
  type Rfc3161TsaResponse,
} from "./anchor-backends/rfc3161_tsa.js";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class DuplicateAnchorError extends Error {
  public readonly auditRoot: string;
  public readonly backend: AnchorBackend;
  constructor(auditRoot: string, backend: AnchorBackend) {
    super(`duplicate anchor for audit_root=${auditRoot} on backend=${backend} within window`);
    this.name = "DuplicateAnchorError";
    this.auditRoot = auditRoot;
    this.backend = backend;
  }
}

export class BackendMismatchError extends Error {
  public readonly expected: AnchorBackend;
  public readonly got: AnchorBackend;
  constructor(expected: AnchorBackend, got: AnchorBackend) {
    super(`backend mismatch: expected=${expected}, got=${got}`);
    this.name = "BackendMismatchError";
    this.expected = expected;
    this.got = got;
  }
}

export class AnchorNotFoundError extends Error {
  public readonly key: string;
  constructor(key: string) {
    super(`anchor not found: ${key}`);
    this.name = "AnchorNotFoundError";
    this.key = key;
  }
}

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

export type AnchorBackend = "worm" | "mock-tsa" | "rfc3161-tsa";

export interface AnchorRecord {
  anchor_id: string;
  audit_root: string;
  backend: AnchorBackend;
  /** 锚定时间（ISO8601） */
  anchored_at: string;
  /** 来源描述（pkg_id / hospital_id 等） */
  source: string | null;
  /** 后端回执（WORM receipt / TSA token encoded） */
  receipt: unknown;
  /** TSA fallback 标记（仅 rfc3161-tsa 适用） */
  fallback: boolean;
  fallback_reason: string | null;
  /** WORM seq（仅 worm 适用） */
  seq: number | null;
  /** 是否已通过 verifyAnchor 校验过 */
  verified: boolean;
  /** 落地路径（WORM 用，TSA 用 null） */
  payload_ref: string | null;
  /** 校验和（WORM 用 SHA-256，TSA 用 SM3） */
  checksum: string | null;
}

export interface AnchorOptions {
  /** 来源描述 */
  source?: string;
  /** 强制覆盖：默认 false（同 audit_root 窗口期内幂等） */
  force?: boolean;
}

export interface AnchorStore {
  insert(rec: AnchorRecord): Promise<void>;
  findByAuditRoot(auditRoot: string, backend?: AnchorBackend): Promise<AnchorRecord | null>;
  findByAnchorId(anchorId: string): Promise<AnchorRecord | null>;
  findBySeq(seq: number): Promise<AnchorRecord | null>;
  list(opts?: { backend?: AnchorBackend; since?: string; until?: string; source?: string }): Promise<AnchorRecord[]>;
  count(): Promise<number>;
}

export interface AnchorRegistryDeps {
  /** 锚定存储后端（Postgres / InMemory） */
  store: AnchorStore;
  /** WORM 目录（仅 worm backend 用） */
  wormDir?: string;
  /** RFC 3161 TSA URL（仅 rfc3161-tsa backend 用） */
  tsaUrl?: string;
  /** RFC 3161 fallback 开关 */
  fallbackToMock?: boolean;
  /** 时间窗口（ms）：同 audit_root 在此窗口内不重复锚定；默认 60_000 */
  dedupWindowMs?: number;
}

// ---------------------------------------------------------------------------
// InMemoryAnchorStore（测试 / 离线）
// ---------------------------------------------------------------------------

export class InMemoryAnchorStore implements AnchorStore {
  private rows: AnchorRecord[] = [];

  async insert(rec: AnchorRecord): Promise<void> {
    this.rows.push({ ...rec });
  }

  async findByAuditRoot(auditRoot: string, backend?: AnchorBackend): Promise<AnchorRecord | null> {
    return this.rows.find((r) => r.audit_root === auditRoot.toLowerCase() && (!backend || r.backend === backend)) ?? null;
  }

  async findByAnchorId(anchorId: string): Promise<AnchorRecord | null> {
    return this.rows.find((r) => r.anchor_id === anchorId) ?? null;
  }

  async findBySeq(seq: number): Promise<AnchorRecord | null> {
    return this.rows.find((r) => r.seq === seq) ?? null;
  }

  async list(opts: { backend?: AnchorBackend; since?: string; until?: string; source?: string } = {}): Promise<AnchorRecord[]> {
    let rows = this.rows.slice();
    if (opts.backend) rows = rows.filter((r) => r.backend === opts.backend);
    if (opts.since) rows = rows.filter((r) => r.anchored_at >= opts.since!);
    if (opts.until) rows = rows.filter((r) => r.anchored_at <= opts.until!);
    if (opts.source) rows = rows.filter((r) => r.source === opts.source);
    return rows.sort((a, b) => a.anchored_at.localeCompare(b.anchored_at));
  }

  async count(): Promise<number> {
    return this.rows.length;
  }

  /** 测试辅助：清空 */
  reset(): void {
    this.rows = [];
  }
}

// ---------------------------------------------------------------------------
// AnchorRegistry
// ---------------------------------------------------------------------------

export class AnchorRegistry {
  private readonly store: AnchorStore;
  private readonly wormDir?: string;
  private readonly tsaUrl?: string;
  private readonly fallbackToMock: boolean;
  private readonly dedupWindowMs: number;
  /** 内存去抖缓存（同 audit_root + backend 在窗口内不重复） */
  private readonly recentAnchors = new Map<string, number>();

  constructor(deps: AnchorRegistryDeps) {
    this.store = deps.store;
    this.wormDir = deps.wormDir;
    this.tsaUrl = deps.tsaUrl;
    this.fallbackToMock = deps.fallbackToMock ?? true;
    this.dedupWindowMs = deps.dedupWindowMs ?? 60_000;
  }

  /**
   * 注册新 anchor。
   *  - worm backend：先写 WORM 文件 → 落 store
   *  - mock-tsa：直接生成 token → 落 store
   *  - rfc3161-tsa：POST 真实 TSA；失败按 fallback 开关降级
   *  - 同 audit_root + backend 在 dedupWindowMs 内 → 返回现有记录（幂等）
   *  - force=true 跳过 dedup
   */
  async register(auditRoot: string, backend: AnchorBackend, opts: AnchorOptions = {}): Promise<AnchorRecord> {
    assertHexRoot(auditRoot);
    const root = auditRoot.toLowerCase();

    // 幂等检查
    if (!opts.force) {
      const cacheKey = `${root}|${backend}`;
      const cached = this.recentAnchors.get(cacheKey);
      if (cached && Date.now() - cached < this.dedupWindowMs) {
        const existing = await this.store.findByAuditRoot(root, backend);
        if (existing) return existing;
      }
    }

    const existing = await this.store.findByAuditRoot(root, backend);
    if (existing && !opts.force) {
      this.touchCache(root, backend);
      return existing;
    }

    let rec: AnchorRecord;
    switch (backend) {
      case "worm":
        rec = await this.registerWorm(root, opts);
        break;
      case "mock-tsa":
        rec = this.registerMockTsa(root, opts);
        break;
      case "rfc3161-tsa":
        rec = await this.registerRfc3161(root, opts);
        break;
      default:
        throw new Error(`unknown backend: ${backend as string}`);
    }

    await this.store.insert(rec);
    this.touchCache(root, backend);
    return rec;
  }

  /** 按 anchor_id 查回 */
  async getAnchor(anchorId: string): Promise<AnchorRecord | null> {
    return this.store.findByAnchorId(anchorId);
  }

  /** 按 seq 查回（WORM 用） */
  async getAnchorBySeq(seq: number): Promise<AnchorRecord | null> {
    return this.store.findBySeq(seq);
  }

  /** 列出全部 anchor，可过滤 */
  async listAnchors(opts?: { backend?: AnchorBackend; since?: string; until?: string; source?: string }): Promise<AnchorRecord[]> {
    return this.store.list(opts);
  }

  /** 重新校验 anchor 完整性（重新 SM3 / 验签） */
  async verifyAnchor(anchorId: string): Promise<boolean> {
    const rec = await this.store.findByAnchorId(anchorId);
    if (!rec) throw new AnchorNotFoundError(anchorId);

    let ok = false;
    if (rec.backend === "worm" && this.wormDir) {
      try {
        const r = await wormRead(this.wormDir, rec.anchor_id);
        ok = r.receipt.audit_root.toLowerCase() === rec.audit_root && r.receipt.sha256 === rec.checksum;
      } catch {
        ok = false;
      }
    } else if (rec.backend === "mock-tsa" || rec.backend === "rfc3161-tsa") {
      const token = rec.receipt as MockTsaToken;
      try {
        ok = mockTsaVerify(token, rec.audit_root);
      } catch {
        ok = false;
      }
    }

    if (ok) {
      rec.verified = true;
    }
    return ok;
  }

  /** 计数 */
  async count(): Promise<number> {
    return this.store.count();
  }

  // -------------------------------------------------------------------------
  // 内部：按 backend 分发
  // -------------------------------------------------------------------------

  private async registerWorm(root: string, opts: AnchorOptions): Promise<AnchorRecord> {
    if (!this.wormDir) {
      throw new Error("AnchorRegistry: wormDir required for backend=worm");
    }
    const payload = JSON.stringify({
      audit_root: root,
      anchored_at: new Date().toISOString(),
      source: opts.source ?? null,
      backend: "worm",
    });
    const r: WormAnchorReceipt = await wormWriteOnce(this.wormDir, {
      audit_root: root,
      payload,
      source: opts.source,
    });
    return {
      anchor_id: r.anchor_id,
      audit_root: root,
      backend: "worm",
      anchored_at: r.timestamp,
      source: opts.source ?? null,
      receipt: r,
      fallback: false,
      fallback_reason: null,
      seq: r.seq,
      verified: true,
      payload_ref: r.rel_path,
      checksum: r.sha256,
    };
  }

  private registerMockTsa(root: string, opts: AnchorOptions): AnchorRecord {
    const token = mockTsaGenerate({
      audit_root: root,
      source: opts.source,
    });
    return {
      anchor_id: randomUUID(),
      audit_root: root,
      backend: "mock-tsa",
      anchored_at: token.decoded.gen_time,
      source: opts.source ?? null,
      receipt: token,
      fallback: false,
      fallback_reason: null,
      seq: null,
      verified: true,
      payload_ref: null,
      checksum: token.decoded.signature_sm3,
    };
  }

  private async registerRfc3161(root: string, opts: AnchorOptions): Promise<AnchorRecord> {
    if (!this.tsaUrl) {
      throw new Error("AnchorRegistry: tsaUrl required for backend=rfc3161-tsa");
    }
    const resp: Rfc3161TsaResponse = await rfc3161Post({
      audit_root: root,
      tsa_url: this.tsaUrl,
      source: opts.source,
      fallback_to_mock: this.fallbackToMock,
    });
    return {
      anchor_id: randomUUID(),
      audit_root: root,
      backend: "rfc3161-tsa",
      anchored_at: resp.token.decoded.gen_time,
      source: opts.source ?? null,
      receipt: resp.token,
      fallback: resp.fallback,
      fallback_reason: resp.fallback_reason,
      seq: null,
      verified: !resp.fallback,
      payload_ref: null,
      checksum: resp.token.decoded.signature_sm3,
    };
  }

  private touchCache(root: string, backend: AnchorBackend): void {
    this.recentAnchors.set(`${root}|${backend}`, Date.now());
  }
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

function assertHexRoot(s: string): void {
  if (!/^[0-9a-fA-F]{64}$/.test(s)) {
    throw new Error(`AnchorRegistry: invalid audit_root "${s}" (expected 64 hex)`);
  }
}