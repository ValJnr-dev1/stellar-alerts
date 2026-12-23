import { vi } from 'vitest';
import type Redis from 'ioredis';
import type { PrismaClient } from '../../../../generated/prisma/client';

type Row = Record<string, unknown>;

function matches(value: unknown, condition: unknown): boolean {
  if (condition === null) return value === null || value === undefined;
  if (condition instanceof Date) return value instanceof Date && value.getTime() === condition.getTime();
  if (condition && typeof condition === 'object') {
    const c = condition as Record<string, unknown>;
    if ('in' in c) return (c.in as unknown[]).includes(value);
    if ('lt' in c) return value instanceof Date && value.getTime() < (c.lt as Date).getTime();
    if ('gte' in c) return value instanceof Date && value.getTime() >= (c.gte as Date).getTime();
    return false;
  }
  return value === condition;
}

function where(row: Row, clause: Row = {}): boolean {
  return Object.entries(clause).every(([key, condition]) => matches(row[key], condition));
}

function paginate<T extends Row>(rows: T[], args: { take?: number; cursor?: { id: string }; skip?: number }): T[] {
  const sorted = [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  let start = 0;
  if (args.cursor) {
    start = sorted.findIndex((r) => r.id === args.cursor!.id);
    if (start < 0) return [];
    start += args.skip ?? 0;
  }
  return sorted.slice(start, args.take ? start + args.take : undefined);
}

export interface ThreatStore {
  indicators: Row[];
  sources: Row[];
  matches: Row[];
  wallets: Row[];
  payments: Row[];
  members: Row[];
}

export function emptyThreatStore(): ThreatStore {
  return { indicators: [], sources: [], matches: [], wallets: [], payments: [], members: [] };
}

let seq = 0;
const id = (prefix: string) => `${prefix}_${String(++seq).padStart(6, '0')}`;

export function createThreatPrisma(store: ThreatStore) {
  const withSources = (row: Row) => ({
    ...row,
    sources: store.sources.filter((s) => s.indicatorId === row.id).map((s) => ({ ...s })),
  });

  return {
    threatIndicator: {
      findMany: vi.fn(async (args: { where?: Row; take?: number; cursor?: { id: string }; skip?: number; include?: Row }) => {
        const rows = paginate(store.indicators.filter((r) => where(r, args.where)), args);
        return rows.map((r) => (args.include ? withSources(r) : { ...r }));
      }),
      findUnique: vi.fn(async (args: { where: { type_value: { type: string; value: string } } }) => {
        const row = store.indicators.find(
          (r) => r.type === args.where.type_value.type && r.value === args.where.type_value.value,
        );
        return row ? withSources(row) : null;
      }),
      create: vi.fn(async (args: { data: Row & { sources?: { create: Row } } }) => {
        const { sources, ...data } = args.data;
        const now = new Date();
        const row: Row = { id: id('ind'), label: null, createdAt: now, updatedAt: now, ...data };
        if (store.indicators.some((r) => r.type === row.type && r.value === row.value)) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        store.indicators.push(row);
        if (sources?.create) store.sources.push({ id: id('src'), indicatorId: row.id, ...sources.create });
        return { id: row.id };
      }),
      update: vi.fn(async (args: { where: { id: string }; data: Row }) => {
        const row = store.indicators.find((r) => r.id === args.where.id);
        if (!row) throw new Error('not found');
        Object.assign(row, args.data, { updatedAt: new Date() });
        return { ...row };
      }),
    },
    threatIndicatorSource: {
      upsert: vi.fn(async (args: { where: { indicatorId_sourceId: { indicatorId: string; sourceId: string } }; create: Row; update: Row }) => {
        const key = args.where.indicatorId_sourceId;
        const row = store.sources.find((s) => s.indicatorId === key.indicatorId && s.sourceId === key.sourceId);
        if (row) {
          Object.assign(row, args.update);
          return { ...row };
        }
        const created = { id: id('src'), ...args.create };
        store.sources.push(created);
        return created;
      }),
      findMany: vi.fn(async (args: { where?: Row }) => store.sources.filter((s) => where(s, args.where)).map((s) => ({ ...s }))),
      deleteMany: vi.fn(async (args: { where: Row }) => {
        const before = store.sources.length;
        store.sources = store.sources.filter((s) => !where(s, args.where));
        return { count: before - store.sources.length };
      }),
    },
    threatIntelMatch: {
      create: vi.fn(async (args: { data: Row }) => {
        const d = args.data;
        if (store.matches.some((m) => m.indicatorId === d.indicatorId && m.walletId === d.walletId && m.txHash === d.txHash)) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        const row = { id: id('match'), createdAt: new Date(), ...d };
        store.matches.push(row);
        return row;
      }),
    },
    wallet: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        const row = store.wallets.find((w) => w.id === args.where.id);
        return row ? { ...row } : null;
      }),
      findMany: vi.fn(async (args: { where: Row }) => store.wallets.filter((w) => where(w, args.where)).map((w) => ({ id: w.id }))),
    },
    payment: {
      findMany: vi.fn(async (args: { where: Row; take?: number; cursor?: { id: string }; skip?: number }) => {
        const rows = paginate(store.payments.filter((p) => where(p, args.where)), args);
        return rows.map((p) => ({ ...p, wallet: store.wallets.find((w) => w.id === p.walletId) ?? null }));
      }),
    },
    workspaceMember: {
      findMany: vi.fn(async (args: { where: Row }) =>
        store.members.filter((m) => where(m, args.where)).map((m) => ({ userId: m.userId })),
      ),
    },
  };
}

export function asPrismaClient(fake: ReturnType<typeof createThreatPrisma>): PrismaClient {
  return fake as unknown as PrismaClient;
}

/** Tiny in-memory Redis covering the commands the threat-intel service uses. */
export function createFakeRedis() {
  const sets = new Map<string, Set<string>>();
  const hashes = new Map<string, Map<string, string>>();

  const commands = {
    sadd: (key: string, member: string) => {
      const set = sets.get(key) ?? new Set<string>();
      sets.set(key, set);
      const had = set.has(member);
      set.add(member);
      return had ? 0 : 1;
    },
    srem: (key: string, member: string) => (sets.get(key)?.delete(member) ? 1 : 0),
    sismember: (key: string, member: string) => (sets.get(key)?.has(member) ? 1 : 0),
    hset: (key: string, field: string, value: string) => {
      const hash = hashes.get(key) ?? new Map<string, string>();
      hashes.set(key, hash);
      hash.set(field, value);
      return 1;
    },
    hdel: (key: string, field: string) => (hashes.get(key)?.delete(field) ? 1 : 0),
    hget: (key: string, field: string) => hashes.get(key)?.get(field) ?? null,
    del: (key: string) => Number(sets.delete(key)) + Number(hashes.delete(key)),
    rename: (from: string, to: string) => {
      if (sets.has(from)) {
        sets.set(to, sets.get(from)!);
        sets.delete(from);
      }
      if (hashes.has(from)) {
        hashes.set(to, hashes.get(from)!);
        hashes.delete(from);
      }
      return 'OK';
    },
  };

  type CommandName = keyof typeof commands;
  const batch = () => {
    const ops: Array<() => unknown> = [];
    const builder: Record<string, unknown> = {
      exec: vi.fn(async () => ops.map((op) => [null, op()] as [null, unknown])),
    };
    for (const name of Object.keys(commands) as CommandName[]) {
      builder[name] = (...args: string[]) => {
        ops.push(() => (commands[name] as (...a: string[]) => unknown)(...args));
        return builder;
      };
    }
    return builder;
  };

  const client = {
    status: 'ready' as string,
    connect: vi.fn(async () => undefined),
    pipeline: vi.fn(batch),
    multi: vi.fn(batch),
    sismember: vi.fn(async (key: string, member: string) => commands.sismember(key, member)),
    hget: vi.fn(async (key: string, field: string) => commands.hget(key, field)),
    hmget: vi.fn(async (key: string, ...fields: string[]) => fields.map((f) => commands.hget(key, f))),
    sets,
    hashes,
  };
  return client;
}

export function asRedis(fake: ReturnType<typeof createFakeRedis>): Redis {
  return fake as unknown as Redis;
}
