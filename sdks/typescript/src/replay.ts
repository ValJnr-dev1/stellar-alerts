import type { ReplayStore } from './types';

export interface MemoryReplayStoreOptions {
  /** Upper bound on remembered keys; the oldest are evicted first. Default 10000. */
  maxEntries?: number;
  /** Clock override (Unix ms), for tests. */
  now?: () => number;
}

/**
 * In-process replay cache. Fine for a single long-lived process (Node, Bun,
 * Deno). On Workers or Edge each isolate has its own copy, so use a shared
 * store (`createKvReplayStore`, `createRedisReplayStore`) when replays across
 * isolates matter.
 */
export class MemoryReplayStore implements ReplayStore {
  private readonly entries = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: MemoryReplayStoreOptions = {}) {
    this.maxEntries = options.maxEntries ?? 10_000;
    this.now = options.now ?? Date.now;
  }

  checkAndStore(key: string, ttlMs: number): boolean {
    const now = this.now();
    this.evictExpired(now);

    const expiresAt = this.entries.get(key);
    if (expiresAt !== undefined && expiresAt > now) return false;

    // Re-insert so Map iteration order stays oldest-first.
    this.entries.delete(key);
    this.entries.set(key, now + ttlMs);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return true;
  }

  get size(): number {
    return this.entries.size;
  }

  private evictExpired(now: number): void {
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt > now) break;
      this.entries.delete(key);
    }
  }
}

/** The slice of a Workers KV namespace the adapter uses. */
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

/**
 * Replay store over a key-value namespace such as Cloudflare Workers KV.
 *
 * KV has no compare-and-set, so two deliveries that race within KV's
 * propagation delay can both pass. That is best-effort protection; use
 * `createRedisReplayStore` (or a Durable Object) when you need it exact.
 * KV enforces a 60-second minimum `expirationTtl`, which the adapter respects.
 */
export function createKvReplayStore(kv: KvLike, prefix = 'stellar-alerts:replay:'): ReplayStore {
  return {
    async checkAndStore(key, ttlMs) {
      const fullKey = prefix + key;
      if ((await kv.get(fullKey)) !== null) return false;
      await kv.put(fullKey, '1', { expirationTtl: Math.max(60, Math.ceil(ttlMs / 1000)) });
      return true;
    },
  };
}

/** The slice of an ioredis-style client the adapter uses. */
export interface RedisLike {
  set(key: string, value: string, mode: 'PX', ttlMs: number, flag: 'NX'): Promise<string | null>;
}

/**
 * Replay store over Redis using `SET key 1 PX <ttl> NX`, which is atomic, so
 * concurrent deliveries cannot both win. Works with ioredis directly; for
 * clients with a different `set` signature use `createSetNxReplayStore`.
 */
export function createRedisReplayStore(
  redis: RedisLike,
  prefix = 'stellar-alerts:replay:',
): ReplayStore {
  return createSetNxReplayStore(
    async (key, ttlMs) => (await redis.set(prefix + key, '1', 'PX', ttlMs, 'NX')) === 'OK',
  );
}

/**
 * Wraps any atomic "set if absent with expiry" primitive (node-redis, Upstash,
 * a Durable Object, SQL `INSERT ... ON CONFLICT DO NOTHING`) as a replay store.
 * `setIfAbsent` resolves `true` when it stored the key and `false` when the key
 * already existed.
 */
export function createSetNxReplayStore(
  setIfAbsent: (key: string, ttlMs: number) => Promise<boolean>,
): ReplayStore {
  return { checkAndStore: (key, ttlMs) => setIfAbsent(key, ttlMs) };
}
