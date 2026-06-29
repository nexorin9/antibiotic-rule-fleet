/**
 * M6 · 指标聚合缓存（Redis 占位）
 *
 * - 现状：单进程内存 Map（dict）+ TTL
 * - 目标：可热替换为 Redis client（接口保持一致）
 * - 设计：
 *   - get(key) / set(key, value) / setEx(key, value, ttlMs) / delete / clear
 *   - TTL 默认 5min（与 metrics.ts 历史行为一致）
 *   - 测试可通过 _resetMetricsCache() 注入或清空
 *
 * **与 metrics.ts 的差异**：
 *   本模块暴露 Cache<T> 通用类，不耦合 MetricsAggregate，便于后续模块复用。
 */

export type CacheBackend = "memory" | "redis";

export interface CacheEntry<V> {
  value: V;
  expiresAt: number;
}

export interface CacheBackendInterface<V = unknown> {
  get(key: string): V | undefined;
  set(key: string, value: V, ttlMs?: number): void;
  delete(key: string): boolean;
  clear(): void;
  size(): number;
  keys(): string[];
}

/** 默认 TTL 5min */
export const DEFAULT_TTL_MS = 5 * 60 * 1000;

/**
 * 内存缓存实现（演示 / 测试 / 单进程场景）。
 * TTL 过期惰性删除（读取时检测）。
 */
export class InMemoryMetricsCache<V = unknown> implements CacheBackendInterface<V> {
  private readonly store = new Map<string, CacheEntry<V>>();

  constructor(
    public readonly ttlMs: number = DEFAULT_TTL_MS,
    public readonly backendType: CacheBackend = "memory",
    private readonly clock: () => number = Date.now
  ) {}

  get(key: string): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.clock()) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V, ttlMs?: number): void {
    const ttl = ttlMs ?? this.ttlMs;
    this.store.set(key, {
      value,
      expiresAt: this.clock() + ttl
    });
  }

  delete(key: string): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  size(): number {
    return this.store.size;
  }

  keys(): string[] {
    return [...this.store.keys()];
  }

  /** 测试钩子：手动注入一条带 expiresAt 的条目 */
  _injectForTest(key: string, value: V, expiresAt: number): void {
    this.store.set(key, { value, expiresAt });
  }
}

/** 单例（保持与历史 metrics.ts 行为一致；模块全局 + 测试可重置） */
let _cacheInstance: InMemoryMetricsCache<unknown> | null = null;

export function getMetricsCache(): InMemoryMetricsCache<unknown> {
  if (!_cacheInstance) {
    _cacheInstance = new InMemoryMetricsCache<unknown>(DEFAULT_TTL_MS);
  }
  return _cacheInstance;
}

/** 重置单例（测试用） */
export function _resetMetricsCache(): void {
  if (_cacheInstance) _cacheInstance.clear();
  _cacheInstance = null;
}

/** 构造 cache key（与 metrics.ts 历史公式保持一致，便于 cache 命中） */
export function buildMetricsCacheKey(
  hospitalId: string,
  period: { from: string; to: string },
  dddTableVersion: string
): string {
  return `${hospitalId}|${period.from}|${period.to}|${dddTableVersion}`;
}

/**
 * Redis 占位接口 —— 后续接入时只需构造一个实现 CacheBackendInterface 的 RedisBackend。
 * 当前仅抛错，避免误连接；保持接口先于实现。
 */
export interface RedisClientLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "PX", ttlMs: number): Promise<unknown>;
  del(key: string): Promise<number>;
  flushdb(): Promise<unknown>;
}

/** Redis 后端（占位实现；未注入 client 时调用方法抛错） */
export class RedisMetricsCache<V = unknown> implements CacheBackendInterface<V> {
  constructor(
    private readonly client: RedisClientLike | null,
    private readonly keyPrefix: string = "arf:metrics:",
    private readonly ttlMs: number = DEFAULT_TTL_MS
  ) {}

  private prefixKey(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  async getAsync(key: string): Promise<V | undefined> {
    if (!this.client) throw new Error("RedisMetricsCache: no client injected");
    const raw = await this.client.get(this.prefixKey(key));
    if (raw === null) return undefined;
    return JSON.parse(raw) as V;
  }

  async setAsync(key: string, value: V, ttlMs?: number): Promise<void> {
    if (!this.client) throw new Error("RedisMetricsCache: no client injected");
    await this.client.set(this.prefixKey(key), JSON.stringify(value), "PX", ttlMs ?? this.ttlMs);
  }

  async deleteAsync(key: string): Promise<boolean> {
    if (!this.client) throw new Error("RedisMetricsCache: no client injected");
    const n = await this.client.del(this.prefixKey(key));
    return n > 0;
  }

  async clearAsync(): Promise<void> {
    if (!this.client) throw new Error("RedisMetricsCache: no client injected");
    await this.client.flushdb();
  }

  // 同步占位（直接抛错，引导调用方走 async 路径）
  get(_key: string): V | undefined {
    throw new Error("RedisMetricsCache requires async API; use getAsync()");
  }

  set(_key: string, _value: V, _ttlMs?: number): void {
    throw new Error("RedisMetricsCache requires async API; use setAsync()");
  }

  delete(_key: string): boolean {
    throw new Error("RedisMetricsCache requires async API; use deleteAsync()");
  }

  clear(): void {
    throw new Error("RedisMetricsCache requires async API; use clearAsync()");
  }

  size(): number {
    return -1;
  }

  keys(): string[] {
    return [];
  }
}
