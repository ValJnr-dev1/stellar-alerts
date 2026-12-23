/**
 * Workspace-partitioned offline cache (issue #1131).
 *
 * Every entry is keyed by (userId, workspaceId, schemaVersion, resource). A
 * workspace switch therefore cannot read another workspace's data, and an
 * entry written under an older schema is treated as missing and deleted on
 * read. `wipeUser` removes every entry for a user on sign-out.
 *
 * The logic is written against a small store interface, so it is testable
 * without a browser. `openIndexedDbWorkspaceStore` supplies the real IndexedDB
 * binding.
 */

export const WORKSPACE_CACHE_SCHEMA_VERSION = 1;

export interface WorkspaceScope {
  userId: string;
  workspaceId: string;
}

export interface CacheRecord {
  userId: string;
  workspaceId: string;
  schemaVersion: number;
  resource: string;
  savedAt: number;
  value: unknown;
}

export interface WorkspaceCacheStore {
  put(key: string, record: CacheRecord): Promise<void>;
  get(key: string): Promise<CacheRecord | undefined>;
  delete(key: string): Promise<void>;
  /** Delete every key for which `match(record)` is true. */
  deleteWhere(match: (record: CacheRecord) => boolean): Promise<number>;
}

/** Storage key. The separator cannot appear in ids, so keys cannot collide. */
export function cacheKey(scope: WorkspaceScope, resource: string, schemaVersion = WORKSPACE_CACHE_SCHEMA_VERSION): string {
  for (const part of [scope.userId, scope.workspaceId, resource]) {
    if (!part || part.includes('\u001f')) throw new Error('invalid cache key part');
  }
  return [scope.userId, scope.workspaceId, String(schemaVersion), resource].join('\u001f');
}

export class IndexedDbWorkspaceCache {
  constructor(
    private readonly store: WorkspaceCacheStore,
    private readonly schemaVersion = WORKSPACE_CACHE_SCHEMA_VERSION,
    private readonly now: () => number = Date.now,
  ) {}

  async write(scope: WorkspaceScope, resource: string, value: unknown): Promise<void> {
    await this.store.put(cacheKey(scope, resource, this.schemaVersion), {
      userId: scope.userId,
      workspaceId: scope.workspaceId,
      schemaVersion: this.schemaVersion,
      resource,
      savedAt: this.now(),
      value,
    });
  }

  /** Cached value for this exact scope, or undefined. Stale-schema rows are removed. */
  async read<T = unknown>(scope: WorkspaceScope, resource: string): Promise<{ value: T; savedAt: number } | undefined> {
    const record = await this.store.get(cacheKey(scope, resource, this.schemaVersion));
    if (!record) {
      // Any older-schema copy of this resource is outdated: drop it.
      await this.store.deleteWhere(
        (r) => r.userId === scope.userId && r.workspaceId === scope.workspaceId && r.resource === resource && r.schemaVersion !== this.schemaVersion,
      );
      return undefined;
    }
    return { value: record.value as T, savedAt: record.savedAt };
  }

  /** Remove every entry for a user (sign-out). */
  wipeUser(userId: string): Promise<number> {
    return this.store.deleteWhere((r) => r.userId === userId);
  }

  /** Remove every entry for one workspace of a user (workspace removed or left). */
  wipeWorkspace(userId: string, workspaceId: string): Promise<number> {
    return this.store.deleteWhere((r) => r.userId === userId && r.workspaceId === workspaceId);
  }
}

/** Real IndexedDB binding. Keys are stored as the record's `key` field. */
export function openIndexedDbWorkspaceStore(dbName = 'nester-workspace-cache'): Promise<WorkspaceCacheStore> {
  const STORE = 'entries';
  const open = indexedDB.open(dbName, 1);
  open.onupgradeneeded = () => {
    open.result.createObjectStore(STORE);
  };
  const dbP = new Promise<IDBDatabase>((resolve, reject) => {
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });

  const tx = async <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await dbP;
    return new Promise<T>((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  };

  return Promise.resolve({
    put: async (key, record) => { await tx('readwrite', (s) => s.put(record, key)); },
    get: (key) => tx('readonly', (s) => s.get(key)),
    delete: async (key) => { await tx('readwrite', (s) => s.delete(key)); },
    deleteWhere: async (match) => {
      const db = await dbP;
      return new Promise<number>((resolve, reject) => {
        const t = db.transaction(STORE, 'readwrite');
        const s = t.objectStore(STORE);
        let removed = 0;
        const cursorReq = s.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) return;
          if (match(cursor.value as CacheRecord)) {
            cursor.delete();
            removed++;
          }
          cursor.continue();
        };
        t.oncomplete = () => resolve(removed);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      });
    },
  });
}
