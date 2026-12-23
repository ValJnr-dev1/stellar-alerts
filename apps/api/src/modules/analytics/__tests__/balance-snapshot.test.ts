import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));
vi.mock('../../../lib/horizon-pool', () => ({ horizonPool: {}, HorizonPool: class {} }));

import {
  BalanceHistoryReader,
  BalanceHistoryRow,
  BalanceProvider,
  BalanceSnapshotStore,
  SnapshotLedgerRaceError,
  SnapshotRow,
  buildSnapshotRows,
  queryBalanceHistory,
  snapshotWallet,
} from '../balance-snapshot.service';
import { runBalanceSnapshotCycle } from '../../../workers/balance-snapshot.worker';

const NETWORK = 'testnet';
const USDC = 'USDC:GISSUER';
const OBSERVED_AT = new Date('2026-12-21T10:00:00.000Z');

/** In-memory store that enforces the same (wallet, network, asset, ledger) uniqueness as the database. */
function memoryStore() {
  const keys = new Map<string, SnapshotRow>();
  const store: BalanceSnapshotStore = {
    async insertIgnoringDuplicates(rows) {
      let inserted = 0;
      for (const row of rows) {
        const key = `${row.walletId}|${row.network}|${row.asset}|${row.ledgerSequence}`;
        if (!keys.has(key)) {
          keys.set(key, row);
          inserted += 1;
        }
      }
      return inserted;
    },
  };
  return { store, rows: () => Array.from(keys.values()) };
}

function provider(overrides: Partial<BalanceProvider> & { balances?: Array<{ asset: string; amount: string }>; lastModifiedLedger?: number } = {}) {
  const readAccount = vi.fn(async () => ({
    balances: overrides.balances ?? [{ asset: 'native', amount: '100.0000000' }],
    lastModifiedLedger: overrides.lastModifiedLedger,
  }));
  const value: BalanceProvider = {
    latestClosedLedger: overrides.latestClosedLedger ?? (async () => 5000),
    readAccount: overrides.readAccount ?? readAccount,
  };
  return { value, readAccount };
}

const WALLET = { id: 'wallet-1', publicKey: 'GWALLET' };

describe('snapshotWallet duplicate delivery (#1209)', () => {
  it('a redelivered observation for the same ledger writes nothing new', async () => {
    const { store, rows } = memoryStore();
    const { value } = provider();
    const options = { network: NETWORK, supportedAssets: ['native'], now: () => OBSERVED_AT };

    const first = await snapshotWallet(WALLET, { provider: value, store }, options);
    const second = await snapshotWallet(WALLET, { provider: value, store }, options);

    expect(first.inserted).toBe(1);
    expect(second.inserted).toBe(0);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ walletId: 'wallet-1', network: NETWORK, asset: 'native', ledgerSequence: 5000, amount: '100.0000000', status: 'observed' });
  });

  it('a new ledger adds rows without touching the earlier ledger', async () => {
    const { store, rows } = memoryStore();
    let ledger = 5000;
    const { value } = provider({ latestClosedLedger: async () => ledger });
    const options = { network: NETWORK, supportedAssets: ['native'], now: () => OBSERVED_AT };

    await snapshotWallet(WALLET, { provider: value, store }, options);
    ledger = 5001;
    await snapshotWallet(WALLET, { provider: value, store }, options);

    expect(rows().map((r) => r.ledgerSequence).sort()).toEqual([5000, 5001]);
  });
});

describe('missing provider data (#1209)', () => {
  it('records a configured asset the provider did not report as unavailable, not as zero', async () => {
    const { store, rows } = memoryStore();
    const { value } = provider({ balances: [{ asset: 'native', amount: '7.0000000' }] });

    await snapshotWallet(WALLET, { provider: value, store }, {
      network: NETWORK,
      supportedAssets: ['native', USDC],
      now: () => OBSERVED_AT,
    });

    const usdc = rows().find((r) => r.asset === USDC);
    expect(usdc).toMatchObject({ status: 'unavailable', amount: null, ledgerSequence: 5000 });
  });

  it('rejects a read when the account changed after the ledger it would be labelled with', async () => {
    const { store, rows } = memoryStore();
    const { value } = provider({ lastModifiedLedger: 5001 });

    await expect(
      snapshotWallet(WALLET, { provider: value, store }, { network: NETWORK, supportedAssets: ['native'], now: () => OBSERVED_AT }),
    ).rejects.toBeInstanceOf(SnapshotLedgerRaceError);
    expect(rows()).toHaveLength(0);
  });

  it('accepts a read whose account was last modified at or before the snapshot ledger', async () => {
    const { store } = memoryStore();
    const { value } = provider({ lastModifiedLedger: 4999 });
    const result = await snapshotWallet(WALLET, { provider: value, store }, { network: NETWORK, supportedAssets: ['native'], now: () => OBSERVED_AT });
    expect(result.inserted).toBe(1);
  });
});

describe('multi-asset balances (#1209)', () => {
  it('stores each supported asset and marks unknown reported assets unsupported instead of inferring them', () => {
    const rows = buildSnapshotRows(
      { id: 'wallet-1' },
      {
        balances: [
          { asset: 'native', amount: '10.0000000' },
          { asset: USDC, amount: '25.5000000' },
          { asset: 'XYZ:GOTHER', amount: '3.0000000' },
        ],
      },
      5000,
      { network: NETWORK, supportedAssets: ['native', USDC, 'EURC:GEURO'], observedAt: OBSERVED_AT },
    );

    const byAsset = Object.fromEntries(rows.map((r) => [r.asset, r]));
    expect(byAsset.native).toMatchObject({ status: 'observed', amount: '10.0000000' });
    expect(byAsset[USDC]).toMatchObject({ status: 'observed', amount: '25.5000000' });
    expect(byAsset['EURC:GEURO']).toMatchObject({ status: 'unavailable', amount: null });
    expect(byAsset['XYZ:GOTHER']).toMatchObject({ status: 'unsupported', amount: null });
    expect(rows).toHaveLength(4);
  });
});

describe('snapshot worker cycle (#1209)', () => {
  it('walks wallets in pages, counts failures and keeps going after one wallet fails', async () => {
    const wallets = ['w1', 'w2', 'w3', 'w4', 'w5'].map((id) => ({ id, publicKey: `G${id}` }));
    const { store, rows } = memoryStore();
    const readAccount = vi.fn(async (publicKey: string) => {
      if (publicKey === 'Gw3') throw new Error('provider outage');
      return { balances: [{ asset: 'native', amount: '1.0000000' }] };
    });
    const listWallets = vi.fn(async (afterId: string | undefined, take: number) => {
      const start = afterId ? wallets.findIndex((w) => w.id === afterId) + 1 : 0;
      return wallets.slice(start, start + take);
    });

    const summary = await runBalanceSnapshotCycle(
      { provider: provider({ readAccount }).value, store, listWallets },
      { network: NETWORK, supportedAssets: ['native'], batchSize: 2, now: () => OBSERVED_AT },
    );

    expect(summary).toEqual({ processed: 5, inserted: 4, failed: 1 });
    expect(listWallets.mock.calls.map((c) => c[0])).toEqual([undefined, 'w2', 'w4']);
    expect(rows().map((r) => r.walletId).sort()).toEqual(['w1', 'w2', 'w4', 'w5']);
  });

  it('a second cycle over the same ledger is idempotent', async () => {
    const wallets = [{ id: 'w1', publicKey: 'Gw1' }];
    const { store } = memoryStore();
    const deps = {
      provider: provider().value,
      store,
      listWallets: async (afterId: string | undefined) => (afterId ? [] : wallets),
    };
    const options = { network: NETWORK, supportedAssets: ['native'], batchSize: 10, now: () => OBSERVED_AT };

    expect((await runBalanceSnapshotCycle(deps, options)).inserted).toBe(1);
    expect((await runBalanceSnapshotCycle(deps, options)).inserted).toBe(0);
  });
});

describe('queryBalanceHistory pagination (#1209)', () => {
  function seededReader(rows: BalanceHistoryRow[]): BalanceHistoryReader & { calls: Array<{ take: number; cursor?: string }> } {
    const calls: Array<{ take: number; cursor?: string }> = [];
    return {
      calls,
      async findInRange(query) {
        calls.push({ take: query.take, cursor: query.cursor });
        const start = query.cursor ? rows.findIndex((r) => r.id === query.cursor) + 1 : 0;
        return rows.slice(start, start + query.take);
      },
    };
  }

  const rows: BalanceHistoryRow[] = [1, 2, 3, 4, 5].map((n) => ({
    id: `row-${n}`,
    walletId: 'wallet-1',
    network: NETWORK,
    asset: 'native',
    status: 'observed',
    amount: `${n}.0000000`,
    ledgerSequence: 5000 + n,
    observedAt: new Date(Date.UTC(2026, 11, 21, n)),
  }));

  const base = { walletId: 'wallet-1', userId: 'user-1', network: NETWORK, from: new Date(0), to: new Date('2027-01-01T00:00:00Z') };

  it('returns pages with an opaque cursor and each item carries ledger sequence and observation time', async () => {
    const reader = seededReader(rows);
    const first = await queryBalanceHistory(reader, { ...base, limit: 2 });

    expect(first.items.map((i) => i.ledgerSequence)).toEqual([5001, 5002]);
    expect(first.items[0].observedAt).toBe('2026-12-21T01:00:00.000Z');
    expect(first.nextCursor).toBe('row-2');

    const second = await queryBalanceHistory(reader, { ...base, limit: 2, cursor: first.nextCursor ?? undefined });
    expect(second.items.map((i) => i.id)).toEqual(['row-3', 'row-4']);

    const last = await queryBalanceHistory(reader, { ...base, limit: 2, cursor: second.nextCursor ?? undefined });
    expect(last.items.map((i) => i.id)).toEqual(['row-5']);
    expect(last.nextCursor).toBeNull();
  });

  it('clamps the page size to the maximum and never below one', async () => {
    const reader = seededReader(rows);
    await queryBalanceHistory(reader, { ...base, limit: 10_000 });
    await queryBalanceHistory(reader, { ...base, limit: 0 });
    expect(reader.calls.map((c) => c.take)).toEqual([501, 2]);
  });
});
