import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import {
  Account,
  Address,
  Asset,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  xdr,
} from 'stellar-sdk';
// Delivery goes through the shared alert pipeline; stub it so the suite opens no Redis/DB connections.
const { deliverUserAlert, findMany, findSubscriptions } = vi.hoisted(() => ({
  deliverUserAlert: vi.fn().mockResolvedValue(undefined),
  findMany: vi.fn().mockResolvedValue([]),
  findSubscriptions: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../stellar/alert-delivery', () => ({
  deliverUserAlert,
  escapeTelegramHtml: (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
}));
vi.mock('../../../lib/prisma', () => ({
  prisma: { wallet: { findMany }, sorobanContractSubscription: { findMany: findSubscriptions } },
}));

import {
  FOOTPRINT_CONTENTION_EVENT,
  FootprintContentionAlert,
  FootprintContentionAnalyzer,
  LedgerTransactionInput,
  buildFootprintContentionTelegramMessage,
  buildFootprintContentionWebhookPayload,
  describeLedgerKey,
  extractFootprint,
} from '../footprint-contention.service';
import {
  FootprintContentionIngestor,
  FootprintRpcClient,
  RpcGetTransactionsRequest,
  RpcTransactionInfo,
  SnapshotStore,
  deliverFootprintContentionAlert,
  fetchLedgerRange,
  publishHotspotSnapshots,
  readHotspotSnapshot,
} from '../footprint-contention.ingestion';
import { footprintContentionRoutes } from '../footprint-contention.routes';

// ── Fixtures ────────────────────────────────────────────────────────────────

const SOURCE = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
const ISSUER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
const DEX = StrKey.encodeContract(Buffer.alloc(32, 20));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 21));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 22));

function dataKey(contractId: string, key: xdr.ScVal, durability: 'persistent' | 'temporary' = 'persistent'): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key,
      durability: durability === 'persistent' ? xdr.ContractDataDurability.persistent() : xdr.ContractDataDurability.temporary(),
    }),
  );
}

const instance = (contractId: string) => dataKey(contractId, xdr.ScVal.scvLedgerKeyContractInstance());
const symbolKey = (contractId: string, name: string) => dataKey(contractId, xdr.ScVal.scvSymbol(name));
const balanceKey = (contractId: string, owner: string) =>
  dataKey(contractId, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Balance'), new Address(owner).toScVal()]));
const userKey = (contractId: string, i: number) =>
  balanceKey(contractId, Keypair.fromRawEd25519Seed(Buffer.alloc(32, 100 + i)).publicKey());

let seq = 0;
function envelope(readOnly: xdr.LedgerKey[], readWrite: xdr.LedgerKey[], feeBump = false): xdr.TransactionEnvelope {
  seq += 1;
  const tx = new TransactionBuilder(new Account(SOURCE, String(seq)), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(
          new xdr.InvokeContractArgs({ contractAddress: new Address(DEX).toScAddress(), functionName: 'swap', args: [] }),
        ),
        auth: [],
      }),
    )
    .setSorobanData(new SorobanDataBuilder().setReadOnly(readOnly).setReadWrite(readWrite).build())
    .setTimeout(30)
    .build();
  if (!feeBump) return tx.toEnvelope();
  return TransactionBuilder.buildFeeBumpTransaction(Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)), '1000', tx, Networks.TESTNET).toEnvelope();
}

function classicEnvelope(): xdr.TransactionEnvelope {
  seq += 1;
  return new TransactionBuilder(new Account(SOURCE, String(seq)), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: ISSUER, asset: Asset.native(), amount: '1' }))
    .setTimeout(30)
    .build()
    .toEnvelope();
}

/** A DEX invocation: reads the DEX instance, writes `writes`. */
function dexTx(txHash: string, writes: xdr.LedgerKey[]): LedgerTransactionInput {
  return { txHash, envelopeXdr: envelope([instance(DEX)], writes).toXDR('base64') };
}

const keyHash = (key: xdr.LedgerKey) => createHash('sha256').update(key.toXDR()).digest('hex');

/** `colliding` DEX invocations write the global Counter; the rest write per-user keys only. */
function dexLedger(ledgerSeq: number, total: number, colliding: number) {
  const transactions = Array.from({ length: total }, (_, i) =>
    dexTx(`tx-${ledgerSeq}-${i}`, i < colliding ? [symbolKey(DEX, 'Counter'), userKey(DEX, i)] : [userKey(DEX, i)]),
  );
  return { ledgerSeq, transactions };
}

function analyzer(options: ConstructorParameters<typeof FootprintContentionAnalyzer>[0] = {}) {
  const alerts: FootprintContentionAlert[] = [];
  const instance = new FootprintContentionAnalyzer({ ...options, handlers: [(a) => void alerts.push(a)] });
  return { instance, alerts };
}

// ── Footprint extraction ────────────────────────────────────────────────────

describe('extractFootprint', () => {
  it('extracts every readOnly and readWrite key from a transaction envelope', () => {
    const fp = extractFootprint({
      txHash: 't',
      envelopeXdr: envelope([instance(DEX), instance(TOKEN)], [symbolKey(DEX, 'Counter')]).toXDR('base64'),
    });
    expect(fp?.readOnly.map((k) => k.label)).toEqual([`contractData ${DEX}:persistent:Instance`, `contractData ${TOKEN}:persistent:Instance`]);
    expect(fp?.readWrite).toHaveLength(1);
    expect(fp?.readWrite[0]).toMatchObject({
      type: 'contractData',
      contractId: DEX,
      durability: 'persistent',
      label: `contractData ${DEX}:persistent:Symbol("Counter")`,
      hash: keyHash(symbolKey(DEX, 'Counter')),
    });
  });

  it('reads base64 SorobanTransactionData directly and unwraps fee-bump envelopes', () => {
    const data = new SorobanDataBuilder().setReadWrite([symbolKey(DEX, 'Counter')]).build();
    expect(extractFootprint({ txHash: 't', sorobanData: data.toXDR('base64') })?.readWrite).toHaveLength(1);
    expect(extractFootprint({ txHash: 't', envelopeXdr: envelope([], [symbolKey(DEX, 'Counter')], true) })?.readWrite).toHaveLength(1);
  });

  it('returns null for classic transactions and undecodable XDR', () => {
    expect(extractFootprint({ txHash: 't', envelopeXdr: classicEnvelope() })).toBeNull();
    expect(extractFootprint({ txHash: 't', envelopeXdr: 'not-xdr' })).toBeNull();
    expect(extractFootprint({ txHash: 't' })).toBeNull();
  });
});

describe('describeLedgerKey', () => {
  it('hashes keys canonically: equal keys built separately share a hash', () => {
    expect(describeLedgerKey(symbolKey(DEX, 'Counter')).hash).toBe(describeLedgerKey(symbolKey(DEX, 'Counter')).hash);
    expect(describeLedgerKey(symbolKey(DEX, 'Counter')).hash).not.toBe(describeLedgerKey(symbolKey(DEX, 'Counter2')).hash);
    // Same ScVal key, different durability → different ledger entries.
    expect(describeLedgerKey(dataKey(DEX, xdr.ScVal.scvSymbol('C'), 'temporary')).hash).not.toBe(
      describeLedgerKey(dataKey(DEX, xdr.ScVal.scvSymbol('C'))).hash,
    );
  });

  it('labels contract data, code, account and trustline keys', () => {
    expect(describeLedgerKey(dataKey(DEX, xdr.ScVal.scvU32(7), 'temporary'))).toMatchObject({
      durability: 'temporary',
      label: `contractData ${DEX}:temporary:U32(7)`,
    });
    expect(describeLedgerKey(balanceKey(TOKEN, SOURCE)).label).toBe(`contractData ${TOKEN}:persistent:Vec(["Balance","${SOURCE}"])`);
    const code = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 0xaa) }));
    expect(describeLedgerKey(code)).toMatchObject({ type: 'contractCode', label: `contractCode ${'aa'.repeat(32)}` });
    const account = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(SOURCE).xdrAccountId() }));
    expect(describeLedgerKey(account)).toMatchObject({ type: 'account', label: `account ${SOURCE}` });
    const trustline = xdr.LedgerKey.trustline(
      new xdr.LedgerKeyTrustLine({ accountId: Keypair.fromPublicKey(SOURCE).xdrAccountId(), asset: new Asset('USDC', ISSUER).toTrustLineXDRObject() }),
    );
    expect(describeLedgerKey(trustline)).toMatchObject({ type: 'trustline', label: `trustline ${SOURCE}/USDC:${ISSUER}` });
    const pool = xdr.LedgerKey.liquidityPool(
      new xdr.LedgerKeyLiquidityPool({ liquidityPoolId: Buffer.alloc(32, 0xcd) as unknown as xdr.PoolId }),
    );
    expect(describeLedgerKey(pool)).toMatchObject({ type: 'liquidityPool', label: `liquidityPool ${'cd'.repeat(32)}` });
  });
});

// ── Analyzer ────────────────────────────────────────────────────────────────

describe('FootprintContentionAnalyzer', () => {
  it('finds keys written by several transactions in one ledger and scores the owning contract', () => {
    const { instance: a, alerts } = analyzer();
    const report = a.analyzeLedger({
      ledgerSeq: 100,
      transactions: [...dexLedger(100, 4, 3).transactions, { txHash: 'classic', envelopeXdr: classicEnvelope() }],
    });

    expect(report.sorobanTxCount).toBe(4);
    expect(report.skippedTxCount).toBe(1);
    // Per-user balance keys are written once each; only the global Counter collides.
    expect(report.hotspots).toHaveLength(1);
    expect(report.hotspots[0]).toMatchObject({
      keyHash: keyHash(symbolKey(DEX, 'Counter')),
      contractId: DEX,
      readWriteTxCount: 3,
      txHashes: ['tx-100-0', 'tx-100-1', 'tx-100-2'],
    });
    expect(report.contracts).toEqual([
      {
        contractId: DEX,
        invocations: 4,
        keys: [expect.objectContaining({ keyHash: keyHash(symbolKey(DEX, 'Counter')), collidingInvocations: 3, ratio: 0.75 })],
      },
    ]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ contractId: DEX, ledgerSeq: 100, ratio: 0.75, severity: 'CRITICAL', invocations: 4 });
    expect(report.alerts).toEqual(alerts);
  });

  it('does not treat shared read-only keys as contention', () => {
    const { instance: a, alerts } = analyzer();
    const report = a.analyzeLedger(dexLedger(1, 5, 0));
    expect(report.hotspots).toEqual([]);
    expect(report.contracts).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it('alerts only above the threshold (strictly more than 30% by default)', () => {
    const atThreshold = analyzer();
    atThreshold.instance.analyzeLedger(dexLedger(1, 10, 3));
    expect(atThreshold.alerts).toEqual([]);

    const above = analyzer();
    above.instance.analyzeLedger(dexLedger(1, 10, 4));
    expect(above.alerts).toHaveLength(1);
    expect(above.alerts[0]).toMatchObject({ ratio: 0.4, severity: 'WARNING', threshold: 0.3 });
  });

  it('honours a configured threshold', () => {
    const { instance: a, alerts } = analyzer({ threshold: 0.5 });
    a.analyzeLedger(dexLedger(1, 10, 4));
    expect(alerts).toEqual([]);
    a.analyzeLedger(dexLedger(2, 10, 6));
    expect(alerts).toHaveLength(1);
    expect(() => new FootprintContentionAnalyzer({ threshold: 1.5 })).toThrow(RangeError);
  });

  it('dedupes alerts per contract + key within the cooldown window', () => {
    let now = 1_000_000;
    const { instance: a, alerts } = analyzer({ alertCooldownMs: 60_000, now: () => now });
    a.analyzeLedger(dexLedger(1, 4, 4));
    a.analyzeLedger(dexLedger(2, 4, 4));
    expect(alerts).toHaveLength(1);

    now += 60_000;
    a.analyzeLedger(dexLedger(3, 4, 4));
    expect(alerts).toHaveLength(2);
  });

  it('alerts separately for distinct keys of the same contract', () => {
    const { instance: a, alerts } = analyzer();
    a.analyzeLedger({
      ledgerSeq: 1,
      transactions: [
        dexTx('a', [symbolKey(DEX, 'Counter')]),
        dexTx('b', [symbolKey(DEX, 'Counter')]),
        dexTx('c', [symbolKey(DEX, 'Fees')]),
        dexTx('d', [symbolKey(DEX, 'Fees')]),
      ],
    });
    expect(alerts.map((x) => x.label).sort()).toEqual([
      `contractData ${DEX}:persistent:Symbol("Counter")`,
      `contractData ${DEX}:persistent:Symbol("Fees")`,
    ]);
  });

  it('counts sub-invoked contracts as invoked when their storage is in the footprint', () => {
    const { instance: a, alerts } = analyzer();
    // Every DEX swap moves tokens through one TOKEN pool balance: TOKEN collides too.
    const transactions = [0, 1, 2].map((i) => ({
      txHash: `t${i}`,
      envelopeXdr: envelope([instance(DEX), instance(TOKEN)], [balanceKey(TOKEN, DEX), userKey(DEX, i)]),
    }));
    const report = a.analyzeLedger({ ledgerSeq: 1, transactions });
    expect(report.contracts.map((c) => c.contractId)).toEqual([TOKEN]);
    expect(alerts[0]).toMatchObject({ contractId: TOKEN, ratio: 1 });
  });

  it('limits scoring and alerts to monitored contracts', () => {
    const { instance: a, alerts } = analyzer({ isMonitored: (id) => id === OTHER });
    const report = a.analyzeLedger(dexLedger(1, 4, 4));
    expect(report.hotspots).toHaveLength(1); // ledger-level view stays complete
    expect(report.contracts).toEqual([]);
    expect(alerts).toEqual([]);
    expect(a.getHotspots(DEX).ledgersObserved).toBe(0);
  });

  it('inspectLedger reports without recording or alerting', () => {
    const { instance: a, alerts } = analyzer();
    const report = a.inspectLedger(dexLedger(1, 4, 4));
    expect(report.contracts).toHaveLength(1);
    expect(report.alerts).toEqual([]);
    expect(alerts).toEqual([]);
    expect(a.trackedContracts()).toEqual([]);
  });

  it('ranks the hottest keys over the window and filters by ledger range', () => {
    const { instance: a } = analyzer({ alertCooldownMs: 0 });
    a.analyzeLedger({
      ledgerSeq: 10,
      transactions: [
        dexTx('a', [symbolKey(DEX, 'Counter'), symbolKey(DEX, 'Fees')]),
        dexTx('b', [symbolKey(DEX, 'Counter'), symbolKey(DEX, 'Fees')]),
        dexTx('c', [symbolKey(DEX, 'Counter')]),
        dexTx('d', [userKey(DEX, 1)]),
      ],
    });
    a.analyzeLedger(dexLedger(11, 4, 2)); // Counter: 2 of 4
    a.analyzeLedger(dexLedger(12, 2, 0)); // quiet ledger still counts invocations

    const ranking = a.getHotspots(DEX);
    expect(ranking).toMatchObject({ fromLedger: 10, toLedger: 12, ledgersObserved: 3, totalInvocations: 10 });
    expect(ranking.hotspots.map((h) => [h.label, h.collidingInvocations, h.contendedLedgers, h.score, h.peakRatio])).toEqual([
      [`contractData ${DEX}:persistent:Symbol("Counter")`, 5, 2, 0.5, 0.75],
      [`contractData ${DEX}:persistent:Symbol("Fees")`, 2, 1, 0.2, 0.5],
    ]);

    const late = a.getHotspots(DEX, { fromLedger: 11 });
    expect(late).toMatchObject({ ledgersObserved: 2, totalInvocations: 6 });
    expect(late.hotspots).toHaveLength(1);
    expect(late.hotspots[0].score).toBeCloseTo(2 / 6, 4);
    expect(a.getHotspots(DEX, { limit: 1 }).hotspots).toHaveLength(1);
  });

  it('evicts ledgers that fall out of the rolling window and bounds tracked contracts', () => {
    const { instance: a } = analyzer({ windowLedgers: 3, maxTrackedContracts: 1, alertCooldownMs: 0 });
    for (let l = 1; l <= 5; l += 1) a.analyzeLedger(dexLedger(l, 4, 2));
    expect(a.getHotspots(DEX)).toMatchObject({ fromLedger: 3, toLedger: 5, ledgersObserved: 3 });

    a.analyzeLedger({ ledgerSeq: 6, transactions: [{ txHash: 'o', envelopeXdr: envelope([instance(OTHER)], []) }] });
    expect(a.trackedContracts()).toEqual([OTHER]);
    expect(a.getHotspots(DEX).ledgersObserved).toBe(0);
  });

  it('isolates handler failures', async () => {
    const failing = vi.fn().mockRejectedValue(new Error('webhook down'));
    const ok = vi.fn();
    const a = new FootprintContentionAnalyzer({ handlers: [failing, ok] });
    expect(() => a.analyzeLedger(dexLedger(1, 2, 2))).not.toThrow();
    await new Promise((r) => setImmediate(r));
    expect(failing).toHaveBeenCalledTimes(1);
    expect(ok).toHaveBeenCalledTimes(1);
  });
});

describe('alert payloads', () => {
  it('builds the soroban.footprint_contention webhook payload and escaped Telegram text', () => {
    const { instance: a, alerts } = analyzer();
    a.analyzeLedger(dexLedger(7, 4, 4));
    const payload = buildFootprintContentionWebhookPayload(alerts[0]);
    expect(payload).toMatchObject({
      event: FOOTPRINT_CONTENTION_EVENT,
      severity: 'CRITICAL',
      contractId: DEX,
      ledgerSeq: 7,
      contentionRatio: 1,
      storageKey: { hash: keyHash(symbolKey(DEX, 'Counter')), durability: 'persistent' },
    });
    const text = buildFootprintContentionTelegramMessage(alerts[0], (s) => s.replace(/"/g, '&quot;'));
    expect(text).toContain('Symbol(&quot;Counter&quot;)');
    expect(text).toContain('4 of 4 invocations (100%) in ledger 7');
  });
});

describe('deliverFootprintContentionAlert', () => {
  it('sends the alert once to each contract subscriber or watcher', async () => {
    findSubscriptions.mockResolvedValueOnce([{ userId: 'u1' }, { userId: 'u3' }]);
    findMany.mockResolvedValueOnce([{ userId: 'u1' }, { userId: 'u2' }, { userId: 'u1' }]);
    const { instance: a, alerts } = analyzer();
    a.analyzeLedger(dexLedger(3, 2, 2));
    await deliverFootprintContentionAlert(alerts[0]);

    expect(findSubscriptions).toHaveBeenCalledWith({ where: { contractId: DEX, isActive: true }, select: { userId: true } });
    expect(findMany).toHaveBeenCalledWith({ where: { publicKey: DEX, deletedAt: null }, select: { userId: true } });
    expect(deliverUserAlert.mock.calls.map((c) => c[0])).toEqual(['u1', 'u3', 'u2']);
    expect(deliverUserAlert.mock.calls[0][1]).toMatchObject({ event: FOOTPRINT_CONTENTION_EVENT, contractId: DEX });
    expect(deliverUserAlert.mock.calls[0][2]).toContain('Soroban storage contention');
  });

  it('swallows lookup failures so analysis keeps running', async () => {
    findMany.mockRejectedValueOnce(new Error('db down'));
    const { instance: a, alerts } = analyzer();
    a.analyzeLedger(dexLedger(3, 2, 2));
    await expect(deliverFootprintContentionAlert(alerts[0])).resolves.toBeUndefined();
  });
});

// ── Ingestion adapter ───────────────────────────────────────────────────────

function fakeRpc(txs: RpcTransactionInfo[], latestLedger: number) {
  const requests: RpcGetTransactionsRequest[] = [];
  const client: FootprintRpcClient = {
    async getTransactions(request) {
      requests.push(request);
      const limit = request.pagination?.limit ?? 200;
      const offset = request.pagination?.cursor ? Number(request.pagination.cursor) : txs.findIndex((t) => t.ledger >= (request.startLedger ?? 0));
      const start = offset < 0 ? txs.length : offset;
      const page = txs.slice(start, start + limit);
      return { transactions: page, cursor: String(start + page.length), latestLedger };
    },
  };
  return { client, requests };
}

function rpcTx(ledger: number, i: number, writes: xdr.LedgerKey[]): RpcTransactionInfo {
  return { ledger, txHash: `h${ledger}-${i}`, createdAt: 1_700_000_000 + ledger, envelopeXdr: envelope([instance(DEX)], writes) };
}

describe('fetchLedgerRange', () => {
  const txs = [
    rpcTx(50, 0, [symbolKey(DEX, 'Counter')]),
    rpcTx(51, 0, [symbolKey(DEX, 'Counter')]),
    rpcTx(51, 1, [symbolKey(DEX, 'Counter')]),
    rpcTx(52, 0, [symbolKey(DEX, 'Counter')]),
    rpcTx(52, 1, [symbolKey(DEX, 'Counter')]),
    rpcTx(53, 0, []),
  ];

  it('pages with cursors and groups transactions per ledger within the range', async () => {
    const { client, requests } = fakeRpc(txs, 60);
    const result = await fetchLedgerRange(client, 51, 52, { pageSize: 2 });
    expect(result.ledgers.map((l) => [l.ledgerSeq, l.transactions.length, l.closedAt])).toEqual([
      [51, 2, (1_700_000_000 + 51) * 1000],
      [52, 2, (1_700_000_000 + 52) * 1000],
    ]);
    expect(result).toMatchObject({ complete: true, coveredThrough: 52 });
    // First call starts at a ledger; later calls only send the cursor, as the RPC requires.
    expect(requests[0]).toEqual({ startLedger: 51, pagination: { limit: 2 } });
    expect(requests[1]).toEqual({ pagination: { cursor: '3', limit: 2 } });
  });

  it('drops the last, possibly partial, ledger when the page cap is hit', async () => {
    const { client } = fakeRpc(txs, 60);
    const result = await fetchLedgerRange(client, 50, 60, { pageSize: 2, maxPages: 1 });
    expect(result.complete).toBe(false);
    expect(result.ledgers.map((l) => l.ledgerSeq)).toEqual([50]);
    expect(result.coveredThrough).toBe(50);
  });

  it('pollOnce records ledgers, alerts, and resumes after the last covered ledger', async () => {
    const { client, requests } = fakeRpc(txs, 53);
    const { instance: a, alerts } = analyzer({ alertCooldownMs: 0 });
    const ingestor = new FootprintContentionIngestor(a, async () => client);
    await expect(ingestor.pollOnce()).rejects.toThrow(/starting ledger/);

    const reports = await ingestor.pollOnce(50);
    expect(reports.map((r) => r.ledgerSeq)).toEqual([50, 51, 52, 53]);
    expect(alerts.map((x) => x.ledgerSeq)).toEqual([51, 52]);
    expect(ingestor.lastProcessedLedger).toBe(53);

    await ingestor.pollOnce();
    expect(requests[requests.length - 1]).toEqual({ startLedger: 54, pagination: { limit: 200 } });
  });
});

function memoryStore(): SnapshotStore & { data: Map<string, { value: string; ttl: number }> } {
  const data = new Map<string, { value: string; ttl: number }>();
  return {
    data,
    async get(key) {
      return data.get(key)?.value ?? null;
    },
    async setex(key, ttl, value) {
      data.set(key, { value, ttl });
      return 'OK';
    },
  };
}

describe('hotspot snapshots', () => {
  it('publishes each tracked contract ranking with a TTL and reads it back', async () => {
    const { instance: a } = analyzer();
    a.analyzeLedger(dexLedger(5, 4, 3));
    const store = memoryStore();
    expect(await publishHotspotSnapshots(a, store)).toBe(1);
    const entry = store.data.get(`soroban:footprint-contention:${DEX}`);
    expect(entry?.ttl).toBeGreaterThan(0);
    expect(await readHotspotSnapshot(store, DEX)).toMatchObject({ contractId: DEX, totalInvocations: 4, hotspots: [{ score: 0.75 }] });
    expect(await readHotspotSnapshot(store, OTHER)).toBeNull();
  });
});

// ── Routes ──────────────────────────────────────────────────────────────────

describe('footprint contention routes', () => {
  async function buildApp(a: FootprintContentionAnalyzer, client?: FootprintRpcClient, store: SnapshotStore | null = null) {
    const app = Fastify();
    const ingestor = new FootprintContentionIngestor(a, async () => {
      if (!client) throw new Error('rpc down');
      return client;
    });
    await app.register(footprintContentionRoutes, { analyzer: a, ingestor, skipAuth: true, snapshotStore: async () => store });
    await app.ready();
    return app;
  }

  it('GET /soroban/contracts/:contractId/footprint-contention ranks recorded hotspots', async () => {
    const { instance: a } = analyzer();
    a.analyzeLedger(dexLedger(1, 4, 3));
    const app = await buildApp(a);
    const res = await app.inject({ method: 'GET', url: `/soroban/contracts/${DEX}/footprint-contention?limit=5` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ contractId: DEX, threshold: 0.3, totalInvocations: 4, hotspots: [{ score: 0.75 }] });

    expect((await app.inject({ method: 'GET', url: '/soroban/contracts/nope/footprint-contention' })).statusCode).toBe(400);
    await app.close();
  });

  it('GET /soroban/contracts/:contractId/footprint-contention falls back to the worker snapshot', async () => {
    const worker = analyzer().instance;
    worker.analyzeLedger(dexLedger(1, 4, 3));
    const store = memoryStore();
    await publishHotspotSnapshots(worker, store);

    const app = await buildApp(analyzer().instance, undefined, store);
    const res = await app.inject({ method: 'GET', url: `/soroban/contracts/${DEX}/footprint-contention` });
    expect(res.json()).toMatchObject({ source: 'worker', totalInvocations: 4, hotspots: [{ score: 0.75 }] });
    const ranged = await app.inject({ method: 'GET', url: `/soroban/contracts/${DEX}/footprint-contention?fromLedger=1` });
    expect(ranged.json()).toMatchObject({ source: 'local', ledgersObserved: 0 });
    await app.close();
  });

  it('GET /soroban/footprint-contention/ledgers scans an RPC range without alerting', async () => {
    const { client } = fakeRpc([rpcTx(51, 0, [symbolKey(DEX, 'Counter')]), rpcTx(51, 1, [symbolKey(DEX, 'Counter')])], 51);
    const { instance: a, alerts } = analyzer();
    const app = await buildApp(a, client);
    const res = await app.inject({ method: 'GET', url: `/soroban/footprint-contention/ledgers?startLedger=51&endLedger=51&contractId=${DEX}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().ledgers[0]).toMatchObject({ ledgerSeq: 51, contracts: [{ contractId: DEX, invocations: 2 }] });
    expect(alerts).toEqual([]);

    const tooWide = await app.inject({ method: 'GET', url: '/soroban/footprint-contention/ledgers?startLedger=1&endLedger=500' });
    expect(tooWide.statusCode).toBe(400);
    await app.close();

    const down = await buildApp(a);
    expect((await down.inject({ method: 'GET', url: '/soroban/footprint-contention/ledgers?startLedger=1&endLedger=2' })).statusCode).toBe(502);
    await down.close();
  });

  it('POST /soroban/footprint-contention/analyze scores supplied transactions per ledger', async () => {
    const { instance: a } = analyzer();
    const app = await buildApp(a);
    const counter = (h: string, ledger: number) => ({
      ledger,
      txHash: h,
      envelopeXdr: envelope([instance(DEX)], [symbolKey(DEX, 'Counter')]).toXDR('base64'),
    });
    const res = await app.inject({
      method: 'POST',
      url: '/soroban/footprint-contention/analyze',
      payload: { transactions: [counter('a', 9), counter('b', 9), counter('c', 8)] },
    });
    expect(res.statusCode).toBe(200);
    const ledgers = res.json().ledgers;
    expect(ledgers.map((l: { ledgerSeq: number }) => l.ledgerSeq)).toEqual([8, 9]);
    expect(ledgers[1].hotspots[0].readWriteTxCount).toBe(2);

    const bad = await app.inject({ method: 'POST', url: '/soroban/footprint-contention/analyze', payload: { transactions: [{ ledger: 1, txHash: 'x' }] } });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });
});
