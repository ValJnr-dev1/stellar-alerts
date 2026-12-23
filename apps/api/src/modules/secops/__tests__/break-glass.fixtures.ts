import { vi } from 'vitest';
import type { PrismaClient } from '../../../../generated/prisma/client';

/**
 * Minimal in-memory stand-in for the Prisma delegates the break-glass service
 * and forensic routes use. Only the `where` shapes the service issues are
 * supported (equality, `{ in }`, `{ not }`, `{ lte }`, `null`).
 */

type Row = Record<string, unknown>;

function matchesCondition(value: unknown, condition: unknown): boolean {
  if (condition === null) return value === null || value === undefined;
  if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
    const c = condition as Record<string, unknown>;
    if ('in' in c) return (c.in as unknown[]).includes(value);
    if ('not' in c) return value !== c.not;
    if ('lte' in c) return value instanceof Date && value.getTime() <= (c.lte as Date).getTime();
    if ('gte' in c) return value instanceof Date && value.getTime() >= (c.gte as Date).getTime();
    if ('path' in c && 'equals' in c) {
      const path = c.path as string[];
      let cursor: unknown = value;
      for (const key of path) cursor = (cursor as Record<string, unknown> | undefined)?.[key];
      return cursor === c.equals;
    }
    return false;
  }
  if (value instanceof Date && condition instanceof Date) return value.getTime() === condition.getTime();
  return value === condition;
}

export function matchesWhere(row: Row, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([key, condition]) => matchesCondition(row[key], condition));
}

export interface FakeStore {
  grants: Row[];
  users: Row[];
  workspaces: Row[];
  members: Row[];
  platformAudit: Row[];
  workspaceAudit: Row[];
  wallets: Row[];
  webhooks: Row[];
}

let idCounter = 0;
const nextId = (prefix: string) => `${prefix}_${++idCounter}`;

export function createFakePrisma(store: FakeStore, clock: () => Date) {
  const applyData = (row: Row, data: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === 'object' && 'increment' in (value as Row)) {
        row[key] = (Number(row[key]) || 0) + Number((value as Row).increment);
      } else {
        row[key] = value;
      }
    }
    row.updatedAt = clock();
  };

  const fake = {
    breakGlassGrant: {
      create: vi.fn(async ({ data }: { data: Row }) => {
        const now = clock();
        const row: Row = {
          id: nextId('grant'),
          approverId: null,
          approvalSignature: null,
          tokenId: null,
          tokenHash: null,
          approvedAt: null,
          activatedAt: null,
          expiresAt: null,
          deniedAt: null,
          denialReason: null,
          revokedAt: null,
          revokedById: null,
          revocationReason: null,
          queryCount: 0,
          lastQueryAt: null,
          createdAt: now,
          updatedAt: now,
          ...data,
        };
        store.grants.push(row);
        return { ...row };
      }),
      findUnique: vi.fn(async ({ where }: { where: Row }) => {
        const row = store.grants.find((g) => matchesWhere(g, where));
        return row ? { ...row } : null;
      }),
      findFirst: vi.fn(async ({ where }: { where: Row }) => {
        const row = store.grants.find((g) => matchesWhere(g, where));
        return row ? { ...row } : null;
      }),
      findMany: vi.fn(async ({ where, take }: { where?: Row; take?: number }) =>
        store.grants.filter((g) => matchesWhere(g, where)).slice(0, take ?? 1000).map((g) => ({ ...g })),
      ),
      updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const rows = store.grants.filter((g) => matchesWhere(g, where));
        rows.forEach((row) => applyData(row, data));
        return { count: rows.length };
      }),
      update: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const row = store.grants.find((g) => matchesWhere(g, where));
        if (!row) throw new Error('Record not found');
        applyData(row, data);
        return { ...row };
      }),
    },
    workspace: {
      findUnique: vi.fn(async ({ where }: { where: Row }) => {
        const row = store.workspaces.find((w) => matchesWhere(w, where));
        if (!row) return null;
        return {
          ...row,
          members: store.members
            .filter((m) => m.workspaceId === row.id)
            .map((m) => ({ ...m, experiences: [{ experience: 'developer' }] })),
          wallets: store.wallets.filter((w) => w.workspaceId === row.id),
          apiKeys: [],
        };
      }),
    },
    user: {
      findUnique: vi.fn(async ({ where }: { where: Row }) => {
        const row = store.users.find((u) => matchesWhere(u, where));
        return row ? { ...row } : null;
      }),
    },
    workspaceMember: {
      findMany: vi.fn(async ({ where }: { where: Row }) =>
        store.members
          .filter((m) => matchesWhere(m, where))
          .map((m) => ({ user: { email: store.users.find((u) => u.id === m.userId)?.email } })),
      ),
    },
    wallet: {
      findMany: vi.fn(async ({ where }: { where: Row }) => {
        const seen = new Set<unknown>();
        return store.wallets
          .filter((w) => matchesWhere(w, where))
          .filter((w) => (seen.has(w.userId) ? false : (seen.add(w.userId), true)))
          .map((w) => ({ userId: w.userId }));
      }),
    },
    webhook: {
      findUnique: vi.fn(async ({ where }: { where: Row }) => {
        const row = store.webhooks.find((w) => matchesWhere(w, where));
        return row ? { id: row.id, userId: row.userId } : null;
      }),
    },
    platformAuditLog: {
      create: vi.fn(async ({ data }: { data: Row }) => {
        const row = { id: nextId('pal'), createdAt: clock(), ...data };
        store.platformAudit.push(row);
        return row;
      }),
      findMany: vi.fn(async ({ where }: { where: Row }) =>
        store.platformAudit.filter((r) => matchesWhere(r, where)),
      ),
    },
    workspaceAuditLog: {
      create: vi.fn(async ({ data }: { data: Row }) => {
        const row = { id: nextId('wal'), createdAt: clock(), ...data };
        store.workspaceAudit.push(row);
        return row;
      }),
    },
    $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  };

  return fake;
}

export function asPrisma(fake: ReturnType<typeof createFakePrisma>): PrismaClient {
  return fake as unknown as PrismaClient;
}

export function emptyStore(): FakeStore {
  return {
    grants: [],
    users: [
      { id: 'secops-a', email: 'a@platform.test', platformRole: 'secops' },
      { id: 'secops-b', email: 'b@platform.test', platformRole: 'secops' },
      { id: 'admin-c', email: 'c@platform.test', platformRole: 'platform_admin' },
      { id: 'customer', email: 'owner@customer.test', platformRole: 'user' },
    ],
    workspaces: [
      { id: 'ws-1', name: 'Acme', type: 'business', status: 'active', createdAt: new Date(0), updatedAt: new Date(0) },
      { id: 'ws-2', name: 'Other', type: 'business', status: 'active', createdAt: new Date(0), updatedAt: new Date(0) },
    ],
    members: [
      { userId: 'customer', workspaceId: 'ws-1', membershipRole: 'owner', status: 'active', createdAt: new Date(0) },
    ],
    platformAudit: [],
    workspaceAudit: [],
    wallets: [
      { id: 'wallet-1', userId: 'customer', workspaceId: 'ws-1', deletedAt: null, publicKey: 'GABC' },
      { id: 'wallet-2', userId: 'other-customer', workspaceId: 'ws-2', deletedAt: null, publicKey: 'GDEF' },
    ],
    webhooks: [
      { id: 'hook-1', userId: 'customer' },
      { id: 'hook-2', userId: 'other-customer' },
    ],
  };
}

export const TEST_BREAK_GLASS_SECRET = ['break', 'glass', 'unit', 'test', 'key', 'material', 'long'].join('-');
