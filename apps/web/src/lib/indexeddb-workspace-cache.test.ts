import { describe, expect, it } from 'vitest';
import { cacheKey, IndexedDbWorkspaceCache, type CacheRecord, type WorkspaceCacheStore } from './indexeddb-workspace-cache';

/** In-memory store with the same contract as the IndexedDB binding. */
function memoryStore(): WorkspaceCacheStore & { rows: Map<string, CacheRecord> } {
  const rows = new Map<string, CacheRecord>();
  return {
    rows,
    async put(key, record) { rows.set(key, record); },
    async get(key) { return rows.get(key); },
    async delete(key) { rows.delete(key); },
    async deleteWhere(match) {
      let n = 0;
      for (const [k, r] of rows) if (match(r)) { rows.delete(k); n++; }
      return n;
    },
  };
}

const A = { userId: 'u1', workspaceId: 'ws-a' };
const B = { userId: 'u1', workspaceId: 'ws-b' };

describe('workspace-partitioned cache', () => {
  it('never returns one workspace’s data for another', async () => {
    const cache = new IndexedDbWorkspaceCache(memoryStore());
    await cache.write(A, 'payments', ['a-payment']);
    expect(await cache.read(B, 'payments')).toBeUndefined();
    expect((await cache.read(A, 'payments'))?.value).toEqual(['a-payment']);
  });

  it('treats a row from an older schema version as missing and deletes it', async () => {
    const store = memoryStore();
    store.rows.set(cacheKey(A, 'payments', 0), {
      userId: A.userId, workspaceId: A.workspaceId, schemaVersion: 0, resource: 'payments', savedAt: 1, value: 'old',
    });
    const cache = new IndexedDbWorkspaceCache(store, 1);
    expect(await cache.read(A, 'payments')).toBeUndefined();
    expect(store.rows.size).toBe(0);
  });

  it('wipes every entry for a user on sign-out, across workspaces', async () => {
    const store = memoryStore();
    const cache = new IndexedDbWorkspaceCache(store);
    await cache.write(A, 'payments', 1);
    await cache.write(B, 'wallets', 2);
    await cache.write({ userId: 'other', workspaceId: 'ws-a' }, 'payments', 3);
    expect(await cache.wipeUser('u1')).toBe(2);
    expect(store.rows.size).toBe(1);
  });

  it('wipes only one workspace when it is removed', async () => {
    const store = memoryStore();
    const cache = new IndexedDbWorkspaceCache(store);
    await cache.write(A, 'payments', 1);
    await cache.write(B, 'payments', 2);
    expect(await cache.wipeWorkspace('u1', 'ws-a')).toBe(1);
    expect((await cache.read(B, 'payments'))?.value).toBe(2);
  });

  it('rejects key parts that could collide', () => {
    expect(() => cacheKey({ userId: 'u\u001f1', workspaceId: 'w' }, 'r')).toThrow();
    expect(() => cacheKey({ userId: '', workspaceId: 'w' }, 'r')).toThrow();
  });
});
