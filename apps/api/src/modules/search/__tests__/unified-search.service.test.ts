import { describe, it, expect, vi, beforeEach } from 'vitest';
import { UnifiedSearchService } from '../unified-search.service';

// ── Prisma mock ────────────────────────────────────────────────────────────

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));

function setupPrisma(payments: any[] = [], sorobanEvents: any[] = [], subscriptions: any[] = []) {
  const { prisma: p } = require('../../../lib/prisma');
  p.payment = {
    findMany: vi.fn().mockResolvedValue(payments),
    count: vi.fn().mockResolvedValue(payments.length),
  };
  p.sorobanEventSnapshot = {
    findMany: vi.fn().mockResolvedValue(sorobanEvents),
    count: vi.fn().mockResolvedValue(sorobanEvents.length),
  };
  p.sorobanContractSubscription = {
    findMany: vi.fn().mockResolvedValue(subscriptions),
  };
  return p;
}

const makePayment = (id: string, overrides: Partial<any> = {}) => ({
  id,
  txHash: `hash-${id}`,
  walletId: 'wlt-1',
  wallet: { publicKey: 'GABC' },
  fromAddress: 'GSENDER',
  amount: 100,
  asset: 'XLM',
  assetIssuer: null,
  memo: null,
  receivedAt: new Date('2026-07-01T00:00:00Z'),
  ...overrides,
});

const makeSoroban = (id: string, overrides: Partial<any> = {}) => ({
  id,
  contractId: 'CCONTRACT1',
  txHash: `soroban-hash-${id}`,
  from: 'GSENDER',
  to: 'GRECEIVER',
  amount: '500',
  eventType: 'transfer',
  ledgerSeq: 1234,
  createdAt: new Date('2026-07-01T00:00:00Z'),
  ...overrides,
});

describe('UnifiedSearchService', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns payment results when only payments exist', async () => {
    setupPrisma([makePayment('p1'), makePayment('p2')]);
    const svc = new UnifiedSearchService();
    const page = await svc.search('usr-1', { q: 'hash' });
    const paymentResults = page.results.filter((r) => r.kind === 'payment');
    expect(paymentResults).toHaveLength(2);
  });

  it('returns soroban results when user has subscriptions', async () => {
    setupPrisma([], [makeSoroban('s1')], [{ contractId: 'CCONTRACT1' }]);
    const svc = new UnifiedSearchService();
    const page = await svc.search('usr-1', { q: 'CCONTRACT1' });
    const sorobanResults = page.results.filter((r) => r.kind === 'soroban_event');
    expect(sorobanResults).toHaveLength(1);
  });

  it('returns empty soroban results when user has no subscriptions', async () => {
    setupPrisma([], [makeSoroban('s1')], []); // no subscriptions
    const svc = new UnifiedSearchService();
    const page = await svc.search('usr-1', { kinds: ['soroban_event'], q: 'x' });
    expect(page.results.filter((r) => r.kind === 'soroban_event')).toHaveLength(0);
  });

  it('scopes payment query to userId via wallet relation', async () => {
    const p = setupPrisma([makePayment('p1')]);
    const svc = new UnifiedSearchService();
    await svc.search('usr-99', { kinds: ['payment'] });
    const whereArg = p.payment.findMany.mock.calls[0][0].where;
    expect((whereArg.wallet as any).userId).toBe('usr-99');
  });

  it('filters by asset when provided', async () => {
    const p = setupPrisma([makePayment('p1', { asset: 'USDC' })]);
    const svc = new UnifiedSearchService();
    await svc.search('usr-1', { kinds: ['payment'], asset: 'USDC' });
    const whereArg = p.payment.findMany.mock.calls[0][0].where;
    expect(whereArg.asset).toBe('USDC');
  });

  it('limits results to max 100 per page', async () => {
    const many = Array.from({ length: 150 }, (_, i) => makePayment(`p${i}`));
    setupPrisma(many);
    const svc = new UnifiedSearchService();
    const page = await svc.search('usr-1', { limit: 500, kinds: ['payment'] });
    expect(page.results.length).toBeLessThanOrEqual(100);
  });

  it('returns combined counts from both domains', async () => {
    setupPrisma(
      [makePayment('p1'), makePayment('p2')],
      [makeSoroban('s1')],
      [{ contractId: 'CCONTRACT1' }],
    );
    const svc = new UnifiedSearchService();
    const page = await svc.search('usr-1', {});
    expect(page.counts.payment).toBe(2);
    expect(page.counts.soroban_event).toBe(1);
    expect(page.counts.total).toBe(3);
  });

  it('filters to only payment kind when kinds=["payment"]', async () => {
    const p = setupPrisma([makePayment('p1')]);
    const svc = new UnifiedSearchService();
    await svc.search('usr-1', { kinds: ['payment'] });
    expect(p.sorobanEventSnapshot.findMany).not.toHaveBeenCalled();
  });

  it('filters to only soroban_event kind when kinds=["soroban_event"]', async () => {
    const p = setupPrisma([], [makeSoroban('s1')], [{ contractId: 'CCONTRACT1' }]);
    const svc = new UnifiedSearchService();
    await svc.search('usr-1', { kinds: ['soroban_event'], q: 'x' });
    expect(p.payment.findMany).not.toHaveBeenCalled();
  });

  it('applies date range filter to payments', async () => {
    const p = setupPrisma([makePayment('p1')]);
    const svc = new UnifiedSearchService();
    await svc.search('usr-1', {
      kinds: ['payment'],
      fromDate: '2026-01-01',
      toDate: '2026-12-31',
    });
    const where = p.payment.findMany.mock.calls[0][0].where;
    expect(where.receivedAt).toBeDefined();
  });

  it('applies free-text q filter as OR on payment fields', async () => {
    const p = setupPrisma([makePayment('p1')]);
    const svc = new UnifiedSearchService();
    await svc.search('usr-1', { kinds: ['payment'], q: 'some-hash' });
    const where = p.payment.findMany.mock.calls[0][0].where;
    expect(Array.isArray(where.OR)).toBe(true);
    expect(where.OR.some((c: any) => c.txHash)).toBe(true);
  });

  it('encodes nextCursor when results equal limit', async () => {
    // Create exactly limit payments so the service thinks there is a next page
    const many = Array.from({ length: 50 }, (_, i) => makePayment(`p${i}`));
    // Add one extra so results.length > limit
    setupPrisma([...many, makePayment('p_extra')]);
    const svc = new UnifiedSearchService();
    const page = await svc.search('usr-1', { kinds: ['payment'], limit: 50 });
    // 51 results returned from DB, limit is 50 → should have nextCursor
    expect(page.nextCursor).not.toBeNull();
  });

  it('payment results carry correct kind discriminant', async () => {
    setupPrisma([makePayment('p1')]);
    const svc = new UnifiedSearchService();
    const page = await svc.search('usr-1', { kinds: ['payment'] });
    expect(page.results[0].kind).toBe('payment');
  });

  it('soroban results carry correct kind discriminant', async () => {
    setupPrisma([], [makeSoroban('s1')], [{ contractId: 'CCONTRACT1' }]);
    const svc = new UnifiedSearchService();
    const page = await svc.search('usr-1', { kinds: ['soroban_event'], q: 'x' });
    expect(page.results[0].kind).toBe('soroban_event');
  });
});
