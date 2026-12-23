import { describe, expect, it, vi } from 'vitest';
import {
  MemoryReplayStore,
  createKvReplayStore,
  createRedisReplayStore,
  createSetNxReplayStore,
} from './replay';

describe('MemoryReplayStore', () => {
  it('reports the first sighting as new and the second as a replay', () => {
    const store = new MemoryReplayStore();
    expect(store.checkAndStore('k', 1000)).toBe(true);
    expect(store.checkAndStore('k', 1000)).toBe(false);
    expect(store.checkAndStore('other', 1000)).toBe(true);
  });

  it('forgets a key once its ttl has elapsed', () => {
    let now = 1000;
    const store = new MemoryReplayStore({ now: () => now });
    store.checkAndStore('k', 500);
    now = 1499;
    expect(store.checkAndStore('k', 500)).toBe(false);
    now = 1500;
    expect(store.checkAndStore('k', 500)).toBe(true);
  });

  it('evicts expired entries so memory does not grow without bound', () => {
    let now = 0;
    const store = new MemoryReplayStore({ now: () => now });
    for (let i = 0; i < 50; i++) store.checkAndStore(`k${i}`, 100);
    now = 1000;
    store.checkAndStore('fresh', 100);
    expect(store.size).toBe(1);
  });

  it('caps entries, dropping the oldest first', () => {
    const store = new MemoryReplayStore({ maxEntries: 3, now: () => 0 });
    for (const key of ['a', 'b', 'c', 'd']) store.checkAndStore(key, 1000);
    expect(store.size).toBe(3);
    expect(store.checkAndStore('a', 1000)).toBe(true); // evicted, so new again
    expect(store.checkAndStore('d', 1000)).toBe(false); // newest survived
  });
});

describe('createKvReplayStore', () => {
  function fakeKv() {
    const data = new Map<string, string>();
    return {
      data,
      get: vi.fn(async (k: string) => data.get(k) ?? null),
      put: vi.fn(async (k: string, v: string) => void data.set(k, v)),
    };
  }

  it('stores a prefixed key and detects the replay', async () => {
    const kv = fakeKv();
    const store = createKvReplayStore(kv);
    expect(await store.checkAndStore('abc', 600_000)).toBe(true);
    expect(await store.checkAndStore('abc', 600_000)).toBe(false);
    expect(kv.put).toHaveBeenCalledOnce();
    expect(kv.put).toHaveBeenCalledWith('stellar-alerts:replay:abc', '1', { expirationTtl: 600 });
  });

  it('respects the 60 second minimum KV expiration', async () => {
    const kv = fakeKv();
    await createKvReplayStore(kv).checkAndStore('x', 1000);
    expect((kv.put.mock.calls[0] as unknown[])[2]).toEqual({ expirationTtl: 60 });
  });
});

describe('createRedisReplayStore', () => {
  it('uses atomic SET NX PX and maps OK/null to new/replay', async () => {
    const set = vi.fn().mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    const store = createRedisReplayStore({ set });
    expect(await store.checkAndStore('abc', 90_000)).toBe(true);
    expect(await store.checkAndStore('abc', 90_000)).toBe(false);
    expect(set).toHaveBeenCalledWith('stellar-alerts:replay:abc', '1', 'PX', 90_000, 'NX');
  });

  it('propagates client errors so the verifier can fail closed', async () => {
    const store = createRedisReplayStore({ set: vi.fn().mockRejectedValue(new Error('ECONNRESET')) });
    await expect(store.checkAndStore('k', 1)).rejects.toThrow('ECONNRESET');
  });
});

describe('createSetNxReplayStore', () => {
  it('delegates to the supplied primitive', async () => {
    const setIfAbsent = vi.fn().mockResolvedValue(true);
    expect(await createSetNxReplayStore(setIfAbsent).checkAndStore('k', 5)).toBe(true);
    expect(setIfAbsent).toHaveBeenCalledWith('k', 5);
  });
});
