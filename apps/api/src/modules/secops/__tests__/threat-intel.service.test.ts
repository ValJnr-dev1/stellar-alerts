import { Keypair, StrKey } from 'stellar-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));
vi.mock('../../../lib/redis', () => ({ redis: { status: 'end' } }));

import {
  HttpThreatFeedSource,
  StaticThreatFeedSource,
  ThreatIntelService,
  parseFeedConfigs,
  threatIntelSetKey,
} from '../threat-intel.service';
import type { NormalizedIndicator } from '../threat-intel.parsers';
import {
  asPrismaClient,
  asRedis,
  createFakeRedis,
  createThreatPrisma,
  emptyThreatStore,
  type ThreatStore,
} from './threat-intel.fixtures';

const SANCTIONED = Keypair.random().publicKey();
const SCAMMER = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const WATCHED = Keypair.random().publicKey();
const DRAINER = StrKey.encodeContract(Buffer.alloc(32, 9));
const NOW = new Date('2026-12-19T10:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

const indicator = (overrides: Partial<NormalizedIndicator> & Pick<NormalizedIndicator, 'value'>): NormalizedIndicator => ({
  type: 'stellar_account',
  severity: 'high',
  confidence: 60,
  category: 'scam',
  ...overrides,
});

describe('ThreatIntelService (#1159)', () => {
  let store: ThreatStore;
  let prisma: ReturnType<typeof createThreatPrisma>;
  let redis: ReturnType<typeof createFakeRedis>;
  let enqueueAlert: ReturnType<typeof vi.fn>;
  let publishAlert: ReturnType<typeof vi.fn>;
  let enqueueRetroScan: ReturnType<typeof vi.fn>;
  let now: Date;
  let service: ThreatIntelService;

  beforeEach(() => {
    store = emptyThreatStore();
    store.wallets.push(
      { id: 'wallet-1', userId: 'owner-1', workspaceId: 'ws-1', publicKey: WATCHED, deletedAt: null },
      { id: 'wallet-2', userId: 'owner-2', workspaceId: null, publicKey: OTHER, deletedAt: null },
    );
    store.members.push(
      { userId: 'owner-1', workspaceId: 'ws-1', status: 'active' },
      { userId: 'teammate', workspaceId: 'ws-1', status: 'active' },
      { userId: 'former', workspaceId: 'ws-1', status: 'deactivated' },
    );
    prisma = createThreatPrisma(store);
    redis = createFakeRedis();
    enqueueAlert = vi.fn(async () => undefined);
    publishAlert = vi.fn(async () => undefined);
    enqueueRetroScan = vi.fn(async () => true);
    now = NOW;
    service = new ThreatIntelService({
      prisma: asPrismaClient(prisma),
      redis: asRedis(redis),
      now: () => now,
      enqueueAlert,
      publishAlert,
      enqueueRetroScan,
      retroScanDays: 30,
      retroScanMinSeverity: 'high',
      sources: () => [],
    });
  });

  const indicatorRow = (value: string) => store.indicators.find((r) => r.value === value)!;

  describe('ingestIndicators', () => {
    it('stores indicators deduped by (type, value) with source attribution and mirrors them into Redis', async () => {
      const report = await service.ingestIndicators('ofac', [
        indicator({ value: SANCTIONED, severity: 'medium', confidence: 50 }),
        indicator({ value: SANCTIONED, severity: 'critical', confidence: 90, category: 'sanctions', label: 'SDN' }),
        indicator({ type: 'soroban_contract', value: DRAINER, severity: 'medium' }),
        indicator({ type: 'home_domain', value: 'phish.example.org', severity: 'low' }),
      ]);

      expect(report).toMatchObject({ received: 3, created: 3, updated: 0 });
      expect(store.indicators).toHaveLength(3);
      expect(indicatorRow(SANCTIONED)).toMatchObject({ severity: 'critical', confidence: 90, category: 'sanctions', active: true });
      expect(store.sources.filter((s) => s.indicatorId === indicatorRow(SANCTIONED).id)).toEqual([
        expect.objectContaining({ sourceId: 'ofac', severity: 'critical', confidence: 90 }),
      ]);

      expect(redis.sets.get(threatIntelSetKey('stellar_account'))?.has(SANCTIONED)).toBe(true);
      expect(redis.sets.get(threatIntelSetKey('soroban_contract'))?.has(DRAINER)).toBe(true);
      expect(redis.sets.get(threatIntelSetKey('home_domain'))?.has('phish.example.org')).toBe(true);
    });

    it('keeps one indicator with multiple sources and aggregates max severity / confidence', async () => {
      await service.ingestIndicators('feed-a', [indicator({ value: SCAMMER, severity: 'medium', confidence: 90, label: 'A' })]);
      await service.ingestIndicators('feed-b', [indicator({ value: SCAMMER, severity: 'high', confidence: 40, category: 'phishing' })]);

      expect(store.indicators).toHaveLength(1);
      expect(store.sources.map((s) => s.sourceId).sort()).toEqual(['feed-a', 'feed-b']);
      expect(indicatorRow(SCAMMER)).toMatchObject({ severity: 'high', confidence: 90, category: 'phishing', label: 'A' });

      const hit = await service.lookup(SCAMMER);
      expect(hit).toMatchObject({ severity: 'high', sources: ['feed-a', 'feed-b'] });
    });

    it('prunes delisted entries per source and deactivates indicators with no remaining source', async () => {
      await service.ingestIndicators('feed-a', [indicator({ value: SCAMMER }), indicator({ value: SANCTIONED })]);
      await service.ingestIndicators('feed-b', [indicator({ value: SANCTIONED })]);

      now = new Date(NOW.getTime() + 60_000);
      const report = await service.ingestIndicators('feed-a', [indicator({ value: OTHER })], { prune: true });

      expect(report.deactivated).toBe(1);
      expect(indicatorRow(SCAMMER).active).toBe(false);
      expect(indicatorRow(SANCTIONED).active).toBe(true); // still listed by feed-b
      expect(redis.sets.get(threatIntelSetKey('stellar_account'))?.has(SCAMMER)).toBe(false);
      expect(redis.sets.get(threatIntelSetKey('stellar_account'))?.has(SANCTIONED)).toBe(true);
      expect(await service.lookup(SCAMMER)).toBeNull();
    });

    it('reactivates an indicator when a feed lists it again', async () => {
      await service.ingestIndicators('feed-a', [indicator({ value: SCAMMER })]);
      now = new Date(NOW.getTime() + 60_000);
      await service.ingestIndicators('feed-a', [indicator({ value: OTHER })], { prune: true });
      now = new Date(NOW.getTime() + 120_000);
      await service.ingestIndicators('feed-a', [indicator({ value: SCAMMER })], { prune: true });

      expect(indicatorRow(SCAMMER).active).toBe(true);
      expect(redis.sets.get(threatIntelSetKey('stellar_account'))?.has(SCAMMER)).toBe(true);
    });

    it('queues a retroactive scan for new high-severity indicators only', async () => {
      const report = await service.ingestIndicators('feed', [
        indicator({ value: SANCTIONED, severity: 'critical' }),
        indicator({ value: SCAMMER, severity: 'high' }),
        indicator({ value: OTHER, severity: 'medium' }),
      ]);
      expect(report.retroScansQueued).toBe(2);
      expect(enqueueRetroScan).toHaveBeenCalledWith(indicatorRow(SANCTIONED).id);
      expect(enqueueRetroScan).toHaveBeenCalledWith(indicatorRow(SCAMMER).id);

      enqueueRetroScan.mockClear();
      await service.ingestIndicators('feed', [indicator({ value: SANCTIONED, severity: 'critical' })]);
      expect(enqueueRetroScan).not.toHaveBeenCalled(); // already known: no re-scan
    });

    it('queues a retroactive scan when an indicator is escalated to high severity', async () => {
      await service.ingestIndicators('feed-a', [indicator({ value: SCAMMER, severity: 'medium' })]);
      expect(enqueueRetroScan).not.toHaveBeenCalled();
      await service.ingestIndicators('feed-b', [indicator({ value: SCAMMER, severity: 'critical' })]);
      expect(enqueueRetroScan).toHaveBeenCalledWith(indicatorRow(SCAMMER).id);
    });

    it('scans inline when the queue is unavailable', async () => {
      enqueueRetroScan.mockResolvedValue(false);
      store.payments.push({
        id: 'pay-1',
        walletId: 'wallet-1',
        txHash: 'tx-1',
        fromAddress: SANCTIONED,
        amount: '10',
        asset: 'XLM',
        assetIssuer: null,
        receivedAt: new Date(NOW.getTime() - DAY),
      });

      await service.ingestIndicators('feed', [indicator({ value: SANCTIONED, severity: 'critical' })]);
      expect(store.matches).toHaveLength(1);
      expect(store.matches[0]).toMatchObject({ origin: 'retroactive', walletId: 'wallet-1' });
    });

    it('keeps the DB as source of truth when Redis writes fail', async () => {
      redis.pipeline.mockImplementationOnce(() => {
        throw new Error('redis down');
      });
      await expect(service.ingestIndicators('feed', [indicator({ value: SCAMMER })])).resolves.toMatchObject({ created: 1 });
      expect(store.indicators).toHaveLength(1);
    });
  });

  describe('syncFeeds / sources', () => {
    it('syncs JSON and STIX sources and isolates a failing feed', async () => {
      const failing = new StaticThreatFeedSource('broken', 'json', null);
      failing.load = vi.fn(async () => {
        throw new Error('ECONNRESET');
      });

      const reports = await service.syncFeeds([
        new StaticThreatFeedSource('json-feed', 'json', { indicators: [{ value: SCAMMER, severity: 'high' }] }),
        new StaticThreatFeedSource('stix-feed', 'stix', {
          type: 'bundle',
          objects: [
            {
              type: 'indicator',
              id: 'indicator--1',
              pattern: `[x-stellar-contract:contract_id = '${DRAINER}']`,
              pattern_type: 'stix',
              indicator_types: ['malicious-activity'],
            },
          ],
        }),
        failing,
        new StaticThreatFeedSource('weird', 'yaml', {}),
      ]);

      expect(reports).toEqual([
        expect.objectContaining({ sourceId: 'json-feed', created: 1, rejected: 0 }),
        expect.objectContaining({ sourceId: 'stix-feed', created: 1 }),
        { sourceId: 'broken', error: 'ECONNRESET' },
        { sourceId: 'weird', error: 'Unsupported feed format "yaml"' },
      ]);
      expect(store.indicators.map((r) => r.value).sort()).toEqual([DRAINER, SCAMMER].sort());
    });

    it('does not prune a source when its feed parses to zero indicators', async () => {
      await service.syncFeeds([new StaticThreatFeedSource('feed', 'json', [SCAMMER])]);
      now = new Date(NOW.getTime() + 60_000);
      const [report] = await service.syncFeeds([new StaticThreatFeedSource('feed', 'json', { unexpected: 'shape' })]);

      expect(report).toMatchObject({ pruned: false });
      expect(indicatorRow(SCAMMER).active).toBe(true);
    });

    it('does not prune when the fetch fails', async () => {
      await service.syncFeeds([new StaticThreatFeedSource('feed', 'json', [SCAMMER])]);
      const failing = new StaticThreatFeedSource('feed', 'json', null);
      failing.load = vi.fn(async () => {
        throw new Error('timeout');
      });
      await service.syncFeeds([failing]);
      expect(indicatorRow(SCAMMER).active).toBe(true);
    });

    it('loads HTTP feeds through the injected fetcher with headers, status and size checks', async () => {
      const fetcher = vi.fn(async () => new Response(JSON.stringify([SCAMMER]), { status: 200 }));
      const source = new HttpThreatFeedSource(
        { id: 'remote', url: 'https://feeds.example.test/a.json', format: 'json', headers: { 'x-api-key': 'k' } },
        { fetcher, timeoutMs: 1234, maxBytes: 1024 },
      );
      await expect(source.load()).resolves.toEqual([SCAMMER]);
      expect(fetcher).toHaveBeenCalledWith(
        'https://feeds.example.test/a.json',
        expect.objectContaining({ headers: expect.objectContaining({ 'x-api-key': 'k' }) }),
        1234,
      );

      const notFound = new HttpThreatFeedSource(
        { id: 'remote', url: 'https://feeds.example.test/a.json', format: 'json' },
        { fetcher: async () => new Response('nope', { status: 404 }) },
      );
      await expect(notFound.load()).rejects.toThrow('HTTP 404');

      const huge = new HttpThreatFeedSource(
        { id: 'remote', url: 'https://feeds.example.test/a.json', format: 'json' },
        { fetcher: async () => new Response('x'.repeat(2048), { status: 200 }), maxBytes: 1024 },
      );
      await expect(huge.load()).rejects.toThrow('exceeds 1024 bytes');
    });

    it('parses THREAT_INTEL_FEEDS and skips invalid or duplicate entries', () => {
      const feeds = parseFeedConfigs(
        JSON.stringify([
          { id: 'ofac', url: 'https://feeds.example.test/ofac.json', defaultSeverity: 'critical' },
          { id: 'stix', url: 'https://feeds.example.test/b.json', format: 'stix' },
          { id: 'ofac', url: 'https://feeds.example.test/dup.json' },
          { id: 'bad', url: 'ftp://feeds.example.test/x' },
          { url: 'https://missing-id.example.test' },
        ]),
      );
      expect(feeds.map((f) => [f.id, f.format])).toEqual([
        ['ofac', 'json'],
        ['stix', 'stix'],
      ]);
      expect(parseFeedConfigs('')).toEqual([]);
      expect(parseFeedConfigs('{not json')).toEqual([]);
      expect(parseFeedConfigs('{"id":"x"}')).toEqual([]);
    });
  });

  describe('real-time exposure check', () => {
    const payment = {
      walletId: 'wallet-1',
      walletPublicKey: WATCHED,
      paymentId: 'pay-rt',
      txHash: 'tx-rt',
      fromAddress: SANCTIONED,
      toAddress: WATCHED,
      amount: '25.5',
      asset: 'USDC',
      assetIssuer: OTHER,
      receivedAt: NOW,
    };

    beforeEach(async () => {
      await service.ingestIndicators('ofac', [
        indicator({ value: SANCTIONED, severity: 'critical', category: 'sanctions', label: 'SDN' }),
      ]);
      enqueueRetroScan.mockClear();
    });

    it('looks up both counterparties in one pipelined round trip', async () => {
      redis.pipeline.mockClear();
      const hits = await service.lookupAddresses([SANCTIONED, WATCHED, 'not-an-address']);
      expect([...hits.keys()]).toEqual([SANCTIONED]);
      expect(redis.pipeline).toHaveBeenCalledTimes(1);
    });

    it('skips the lookup entirely when Redis is not connected', async () => {
      redis.status = 'reconnecting';
      redis.pipeline.mockClear();
      await expect(service.checkPaymentExposure(payment)).resolves.toEqual([]);
      expect(redis.pipeline).not.toHaveBeenCalled();
      expect(enqueueAlert).not.toHaveBeenCalled();
    });

    it('warms a lazy Redis client without waiting on it', async () => {
      redis.status = 'wait';
      await expect(service.lookupAddresses([SANCTIONED])).resolves.toEqual(new Map());
      expect(redis.connect).toHaveBeenCalled();
    });

    it('emits a THREAT_INTEL_MATCH alert through the payment alert pipeline and notifies the workspace', async () => {
      const emitted = await service.checkPaymentExposure(payment);

      expect(emitted).toEqual([
        expect.objectContaining({
          alertType: 'THREAT_INTEL_MATCH',
          matchedAddress: SANCTIONED,
          matchedRole: 'counterparty',
          severity: 'critical',
          category: 'sanctions',
          sources: ['ofac'],
          origin: 'realtime',
        }),
      ]);
      expect(enqueueAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentId: 'pay-rt',
          txHash: 'tx-rt',
          walletId: 'wallet-1',
          amount: '25.5',
          asset: 'USDC',
          severity: 'critical',
          alertType: 'THREAT_INTEL_MATCH',
          threatIntel: expect.objectContaining({ indicatorId: indicatorRow(SANCTIONED).id }),
        }),
      );
      const notified = publishAlert.mock.calls.map(([event]) => event.userId).sort();
      expect(notified).toEqual(['owner-1', 'teammate']);
      expect(publishAlert.mock.calls[0][0]).toMatchObject({ event: 'security.threat_intel_match', severity: 'CRITICAL' });
      expect(store.matches[0]).toMatchObject({ workspaceId: 'ws-1', origin: 'realtime' });
    });

    it('alerts at most once per (indicator, wallet, transaction)', async () => {
      await service.checkPaymentExposure(payment);
      await service.checkPaymentExposure(payment);
      expect(enqueueAlert).toHaveBeenCalledTimes(1);
    });

    it('flags the watched wallet itself when it is the listed address', async () => {
      await service.ingestIndicators('ofac', [indicator({ value: WATCHED, severity: 'high' })]);
      const emitted = await service.checkPaymentExposure({ ...payment, fromAddress: OTHER, txHash: 'tx-2' });
      expect(emitted).toEqual([expect.objectContaining({ matchedAddress: WATCHED, matchedRole: 'wallet' })]);
    });

    it('falls back to PostgreSQL metadata when the Redis meta hash is missing', async () => {
      redis.hashes.clear();
      const hits = await service.lookupAddresses([SANCTIONED]);
      expect(hits.get(SANCTIONED)).toMatchObject({ severity: 'critical', sources: ['ofac'] });
    });

    it('returns no alerts for clean payments', async () => {
      await expect(service.checkPaymentExposure({ ...payment, fromAddress: OTHER })).resolves.toEqual([]);
      expect(enqueueAlert).not.toHaveBeenCalled();
    });
  });

  describe('runRetroactiveScan', () => {
    beforeEach(() => {
      store.payments.push(
        { id: 'p1', walletId: 'wallet-1', txHash: 'tx-recent', fromAddress: SANCTIONED, amount: '5', asset: 'XLM', assetIssuer: null, receivedAt: new Date(NOW.getTime() - 2 * DAY) },
        { id: 'p2', walletId: 'wallet-2', txHash: 'tx-recent-2', fromAddress: SANCTIONED, amount: '7', asset: 'XLM', assetIssuer: null, receivedAt: new Date(NOW.getTime() - 29 * DAY) },
        { id: 'p3', walletId: 'wallet-1', txHash: 'tx-old', fromAddress: SANCTIONED, amount: '9', asset: 'XLM', assetIssuer: null, receivedAt: new Date(NOW.getTime() - 31 * DAY) },
        { id: 'p4', walletId: 'wallet-1', txHash: 'tx-clean', fromAddress: OTHER, amount: '1', asset: 'XLM', assetIssuer: null, receivedAt: new Date(NOW.getTime() - DAY) },
      );
    });

    it('alerts on payments from the indicator within the last 30 days only', async () => {
      await service.ingestIndicators('ofac', [indicator({ value: SANCTIONED, severity: 'critical' })]);
      const report = await service.runRetroactiveScan(indicatorRow(SANCTIONED).id);

      expect(report).toMatchObject({ scanned: 2, matches: 2 });
      expect(store.matches.map((m) => m.txHash).sort()).toEqual(['tx-recent', 'tx-recent-2']);
      expect(enqueueAlert).toHaveBeenCalledWith(
        expect.objectContaining({ alertType: 'THREAT_INTEL_MATCH', threatIntel: expect.objectContaining({ origin: 'retroactive' }) }),
      );

      enqueueAlert.mockClear();
      await expect(service.runRetroactiveScan(indicatorRow(SANCTIONED).id)).resolves.toMatchObject({ matches: 0 });
      expect(enqueueAlert).not.toHaveBeenCalled();
    });

    it('covers payments of a watched wallet that is itself the indicator', async () => {
      await service.ingestIndicators('feed', [indicator({ value: WATCHED, severity: 'high' })]);
      const report = await service.runRetroactiveScan(indicatorRow(WATCHED).id);
      expect(report.matches).toBe(2); // p1 and p4 (p3 is outside the window)
      expect(store.matches.every((m) => m.matchedRole === 'wallet')).toBe(true);
    });

    it('skips unknown, inactive and home_domain indicators', async () => {
      await expect(service.runRetroactiveScan('missing')).resolves.toMatchObject({ skipped: 'not_found' });
      await service.ingestIndicators('feed', [indicator({ type: 'home_domain', value: 'phish.example.org' })]);
      await expect(service.runRetroactiveScan(indicatorRow('phish.example.org').id)).resolves.toMatchObject({
        skipped: 'unsupported_type',
      });
      indicatorRow('phish.example.org').active = false;
      await expect(service.runRetroactiveScan(indicatorRow('phish.example.org').id)).resolves.toMatchObject({
        skipped: 'inactive',
      });
    });
  });

  describe('home_domain lookups and Redis rebuild', () => {
    it('normalizes hosts before checking the domain set', async () => {
      await service.ingestIndicators('feed', [indicator({ type: 'home_domain', value: 'phish.example.org', category: 'phishing' })]);
      await expect(service.isMaliciousHomeDomain('HTTPS://Phish.Example.org./.well-known/stellar.toml')).resolves.toMatchObject({
        value: 'phish.example.org',
        category: 'phishing',
      });
      await expect(service.isMaliciousHomeDomain('safe.example.org')).resolves.toBeNull();
      redis.status = 'end';
      await expect(service.isMaliciousHomeDomain('phish.example.org')).resolves.toMatchObject({ value: 'phish.example.org' });
    });

    it('rebuilds the Redis sets from active indicators only', async () => {
      await service.ingestIndicators('feed', [indicator({ value: SCAMMER }), indicator({ value: SANCTIONED })]);
      indicatorRow(SCAMMER).active = false;
      redis.sets.clear();
      redis.hashes.clear();
      redis.sets.set(threatIntelSetKey('soroban_contract'), new Set(['stale']));

      await expect(service.rebuildRedisIndex()).resolves.toBe(1);
      expect([...(redis.sets.get(threatIntelSetKey('stellar_account')) ?? [])]).toEqual([SANCTIONED]);
      expect(redis.sets.has(threatIntelSetKey('soroban_contract'))).toBe(false);
      expect((await service.lookupAddresses([SANCTIONED])).size).toBe(1);
    });
  });
});
