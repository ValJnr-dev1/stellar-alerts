import { describe, it, expect, vi } from 'vitest';
import { detectGap, healLedgerGap, ledgerStartToken, type GapHealerSource } from '../gap-healer';

/** Horizon-style operation token: ledger in the high bits, operation index in the low bits. */
const tokenOf = (ledger: number, op: number) => ((BigInt(ledger) << 32n) | BigInt(op)).toString();

interface FakeRecord {
  paging_token: string;
  transaction_hash: string;
  ledger: number;
}

/**
 * In-memory stand-in for Horizon plus the wallet's ingestion store. `ingested`
 * plays the role of the txHash duplicate check, so an alert is only recorded the
 * first time a transaction is ingested.
 */
function makeFakeNetwork(records: FakeRecord[], alreadyIngested: string[] = []) {
  const sorted = [...records].sort((a, b) => (BigInt(a.paging_token) < BigInt(b.paging_token) ? -1 : 1));
  const ingested = new Set(alreadyIngested);
  const alerts: string[] = [];
  const saved: string[] = [];
  const fetchPage = vi.fn(async (cursor: string, limit: number) =>
    sorted.filter((r) => BigInt(r.paging_token) > BigInt(cursor)).slice(0, limit),
  );

  const source: GapHealerSource<FakeRecord> = {
    readCursor: vi.fn(async () => currentCursor),
    headLedger: vi.fn(async () => headLedger),
    fetchPage,
    pagingToken: (record) => record.paging_token,
    ingest: vi.fn(async (record) => {
      if (ingested.has(record.transaction_hash)) return; // duplicate check: no second alert
      ingested.add(record.transaction_hash);
      alerts.push(record.transaction_hash);
    }),
    saveCursor: vi.fn(async (token: string) => {
      saved.push(token);
    }),
  };

  let currentCursor = tokenOf(100, 1);
  let headLedger = 110;
  return {
    source,
    alerts,
    saved,
    fetchPage,
    setCursor(token: string) {
      currentCursor = token;
    },
    setHead(ledger: number) {
      headLedger = ledger;
    },
  };
}

/** One payment per ledger 100..110, plus a second operation in ledger 100 that was never processed. */
function tenLedgerGapRecords(): FakeRecord[] {
  const records: FakeRecord[] = [{ paging_token: tokenOf(100, 2), transaction_hash: 'tx100-b', ledger: 100 }];
  for (let ledger = 101; ledger <= 110; ledger++) {
    records.push({ paging_token: tokenOf(ledger, 1), transaction_hash: `tx${ledger}`, ledger });
  }
  return records;
}

describe('detectGap', () => {
  it('reports the missing range when the head is at least the threshold ahead', () => {
    expect(detectGap(tokenOf(100, 1), 110)).toEqual({ from: 100, to: 110 });
  });

  it('ignores normal one-ledger lag', () => {
    expect(detectGap(tokenOf(100, 1), 101)).toBeNull();
  });

  it('returns null for an unparseable cursor', () => {
    expect(detectGap('not-a-token', 200)).toBeNull();
  });
});

describe('healLedgerGap with a 10-ledger gap (in-memory Horizon fake)', () => {
  it('recovers every missed transaction, including the unprocessed operation in the cursor ledger', async () => {
    const net = makeFakeNetwork(tenLedgerGapRecords());
    const result = await healLedgerGap(net.source, { chunkLedgers: 3, concurrency: 2 });

    expect(result.status).toBe('healed');
    if (result.status !== 'healed') return;
    expect(result.gap).toEqual({ from: 100, to: 110 });
    expect(result.chunks).toBe(4);
    expect(net.alerts).toEqual(['tx100-b', 'tx101', 'tx102', 'tx103', 'tx104', 'tx105', 'tx106', 'tx107', 'tx108', 'tx109', 'tx110']);
  });

  it('advances the cursor once, to the last ingested record, after success', async () => {
    const net = makeFakeNetwork(tenLedgerGapRecords());
    const result = await healLedgerGap(net.source, { chunkLedgers: 3 });

    expect(net.saved).toEqual([tokenOf(110, 1)]);
    expect(result.status === 'healed' && result.cursor).toBe(tokenOf(110, 1));
  });

  it('does not produce duplicate alerts for transactions ingested before the gap', async () => {
    const preIngested = ['tx101', 'tx102', 'tx103', 'tx104', 'tx105'];
    const net = makeFakeNetwork(tenLedgerGapRecords(), preIngested);
    await healLedgerGap(net.source, { chunkLedgers: 4 });

    // Only the transactions that were not ingested before the gap raise alerts.
    expect(net.alerts).toEqual(['tx100-b', 'tx106', 'tx107', 'tx108', 'tx109', 'tx110']);
    expect(new Set(net.alerts).size).toBe(net.alerts.length);
  });

  it('heals again on a second run without new alerts (idempotent retry)', async () => {
    const net = makeFakeNetwork(tenLedgerGapRecords());
    await healLedgerGap(net.source, { chunkLedgers: 3 });
    const firstRunAlerts = [...net.alerts];

    net.setCursor(tokenOf(110, 1));
    const second = await healLedgerGap(net.source, { chunkLedgers: 3 });
    expect(second.status).toBe('healthy');
    expect(net.alerts).toEqual(firstRunAlerts);
  });

  it('leaves the cursor untouched when a chunk fetch fails', async () => {
    const net = makeFakeNetwork(tenLedgerGapRecords());
    net.fetchPage.mockRejectedValueOnce(new Error('horizon 503'));

    await expect(healLedgerGap(net.source, { chunkLedgers: 3 })).rejects.toThrow('horizon 503');
    expect(net.saved).toEqual([]);
  });

  it('leaves the cursor untouched when ingestion fails part way', async () => {
    const net = makeFakeNetwork(tenLedgerGapRecords());
    let calls = 0;
    const original = net.source.ingest;
    net.source.ingest = async (record) => {
      calls += 1;
      if (calls === 3) throw new Error('db down');
      return original(record);
    };

    await expect(healLedgerGap(net.source, { chunkLedgers: 3 })).rejects.toThrow('db down');
    expect(net.saved).toEqual([]);
  });

  it('requests pages with the configured limit of 200', async () => {
    const records: FakeRecord[] = [];
    for (let i = 0; i < 450; i++) {
      records.push({ paging_token: tokenOf(101, i + 1), transaction_hash: `bulk${i}`, ledger: 101 });
    }
    const net = makeFakeNetwork(records);
    const result = await healLedgerGap(net.source, { chunkLedgers: 50 });

    expect(result.status === 'healed' && result.ingested).toBe(450);
    for (const [, limit] of net.fetchPage.mock.calls) {
      expect(limit).toBe(200);
    }
  });

  it('does nothing when the cursor is within the threshold of the head', async () => {
    const net = makeFakeNetwork(tenLedgerGapRecords());
    net.setHead(101);
    const result = await healLedgerGap(net.source);

    expect(result.status).toBe('healthy');
    expect(net.fetchPage).not.toHaveBeenCalled();
    expect(net.saved).toEqual([]);
  });

  it('reports no-cursor when the wallet has no persisted cursor yet', async () => {
    const net = makeFakeNetwork([]);
    net.source.readCursor = async () => null;
    expect(await healLedgerGap(net.source)).toEqual({ status: 'no-cursor', gap: null, ingested: 0, cursor: null });
  });
});

describe('ledgerStartToken', () => {
  it('sorts before every operation in its ledger', () => {
    expect(BigInt(ledgerStartToken(101))).toBeLessThan(BigInt(tokenOf(101, 1)));
    expect(BigInt(ledgerStartToken(101))).toBeGreaterThan(BigInt(tokenOf(100, 999_999)));
  });
});
