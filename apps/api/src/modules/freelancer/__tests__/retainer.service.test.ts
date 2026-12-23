import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  nextDueDate,
  isWithinWindow,
  matchPaymentToCycle,
  computeReliabilityScore,
  RetainerScheduleService,
} from '../retainer.service';

// ── nextDueDate ────────────────────────────────────────────────────────────

describe('nextDueDate()', () => {
  it('advances by 7 days for weekly cadence', () => {
    const from = new Date('2026-07-14T00:00:00Z');
    const next = nextDueDate(from, 'weekly');
    expect(next.toISOString().slice(0, 10)).toBe('2026-07-21');
  });

  it('advances by 14 days for biweekly cadence', () => {
    const from = new Date('2026-07-01T00:00:00Z');
    const next = nextDueDate(from, 'biweekly');
    expect(next.toISOString().slice(0, 10)).toBe('2026-07-15');
  });

  it('advances by 1 month for monthly cadence', () => {
    const from = new Date('2026-01-15T00:00:00Z');
    const next = nextDueDate(from, 'monthly', 15);
    expect(next.toISOString().slice(0, 10)).toBe('2026-02-15');
  });

  it('clamps to last day of February on month-end overflow', () => {
    const from = new Date('2026-01-31T00:00:00Z');
    const next = nextDueDate(from, 'monthly', 31);
    // Feb 2026 has 28 days
    expect(next.toISOString().slice(0, 10)).toBe('2026-02-28');
  });

  it('handles leap year February correctly (Feb 29 2028)', () => {
    const from = new Date('2028-01-31T00:00:00Z');
    const next = nextDueDate(from, 'monthly', 31);
    // 2028 is a leap year — Feb has 29 days
    expect(next.toISOString().slice(0, 10)).toBe('2028-02-29');
  });

  it('advances by 30 days fallback for custom cadence', () => {
    const from = new Date('2026-07-01T00:00:00Z');
    const next = nextDueDate(from, 'custom');
    expect(next.toISOString().slice(0, 10)).toBe('2026-07-31');
  });

  it('handles end-of-year month boundary', () => {
    const from = new Date('2026-12-15T00:00:00Z');
    const next = nextDueDate(from, 'monthly', 15);
    expect(next.toISOString().slice(0, 10)).toBe('2027-01-15');
  });
});

// ── isWithinWindow ─────────────────────────────────────────────────────────

describe('isWithinWindow()', () => {
  const dueAt = new Date('2026-07-01T00:00:00Z');
  const gracePeriodEnd = new Date('2026-07-04T00:00:00Z');

  it('returns true for payment on the due date', () => {
    expect(isWithinWindow(dueAt, gracePeriodEnd, new Date('2026-07-01T12:00:00Z'))).toBe(true);
  });

  it('returns true for payment within grace period', () => {
    expect(isWithinWindow(dueAt, gracePeriodEnd, new Date('2026-07-03T18:00:00Z'))).toBe(true);
  });

  it('returns true for payment on the last day of grace period', () => {
    expect(isWithinWindow(dueAt, gracePeriodEnd, new Date('2026-07-04T00:00:00Z'))).toBe(true);
  });

  it('returns false for payment before due date', () => {
    expect(isWithinWindow(dueAt, gracePeriodEnd, new Date('2026-06-30T23:59:59Z'))).toBe(false);
  });

  it('returns false for payment after grace period', () => {
    expect(isWithinWindow(dueAt, gracePeriodEnd, new Date('2026-07-05T00:00:00Z'))).toBe(false);
  });
});

// ── matchPaymentToCycle ────────────────────────────────────────────────────

describe('matchPaymentToCycle()', () => {
  const schedule = {
    clientAddress: 'GCLIENT1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    asset: 'USDC',
    assetIssuer: 'GISSUER1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    expectedAmount: '1000',
    amountTolerance: '50',
    memoMatch: null,
  };

  const makePayment = (overrides: Partial<typeof schedule & { amount: string; memo: string | null }> = {}) => ({
    fromAddress: schedule.clientAddress,
    amount: '1000',
    asset: 'USDC',
    assetIssuer: schedule.assetIssuer,
    memo: null,
    ...overrides,
  });

  it('returns "paid" for exact amount', () => {
    expect(matchPaymentToCycle(makePayment(), schedule)).toBe('paid');
  });

  it('returns "paid" within positive tolerance', () => {
    expect(matchPaymentToCycle(makePayment({ amount: '1050' }), schedule)).toBe('paid');
  });

  it('returns "paid" within negative tolerance', () => {
    expect(matchPaymentToCycle(makePayment({ amount: '950' }), schedule)).toBe('paid');
  });

  it('returns "partial" for amount below lower tolerance bound', () => {
    expect(matchPaymentToCycle(makePayment({ amount: '800' }), schedule)).toBe('partial');
  });

  it('returns null for wrong sender address', () => {
    expect(matchPaymentToCycle(makePayment({ fromAddress: 'GWRONG' }), schedule)).toBeNull();
  });

  it('returns null for wrong asset', () => {
    expect(matchPaymentToCycle(makePayment({ asset: 'XLM' }), schedule)).toBeNull();
  });

  it('returns null for wrong issuer', () => {
    expect(matchPaymentToCycle(makePayment({ assetIssuer: 'GWRONGISSUER' }), schedule)).toBeNull();
  });

  it('returns null when memoMatch required but memo does not contain substring', () => {
    const s = { ...schedule, memoMatch: 'RETAINER-JAN' };
    expect(matchPaymentToCycle(makePayment({ memo: 'SOMETHING-ELSE' }), s)).toBeNull();
  });

  it('returns "paid" when memoMatch required and memo contains substring', () => {
    const s = { ...schedule, memoMatch: 'RETAINER' };
    expect(matchPaymentToCycle(makePayment({ memo: 'RETAINER-JAN-2026' }), s)).toBe('paid');
  });
});

// ── computeReliabilityScore ────────────────────────────────────────────────

describe('computeReliabilityScore()', () => {
  const CLIENT = 'GCLIENT1';

  it('returns 100% when all cycles are paid', () => {
    const cycles = Array.from({ length: 6 }, () => ({ status: 'paid' as const }));
    const score = computeReliabilityScore(CLIENT, cycles);
    expect(score.onTimePercentage).toBe(100);
    expect(score.paidOnTime).toBe(6);
  });

  it('returns 0% when all cycles are overdue', () => {
    const cycles = Array.from({ length: 4 }, () => ({ status: 'overdue' as const }));
    const score = computeReliabilityScore(CLIENT, cycles);
    expect(score.onTimePercentage).toBe(0);
    expect(score.overdue).toBe(4);
  });

  it('computes mixed reliability correctly', () => {
    const cycles = [
      { status: 'paid' as const },
      { status: 'paid' as const },
      { status: 'paid' as const },
      { status: 'overdue' as const },
    ];
    const score = computeReliabilityScore(CLIENT, cycles);
    expect(score.onTimePercentage).toBe(75);
    expect(score.totalCycles).toBe(4);
  });

  it('returns 0% for empty cycle history', () => {
    const score = computeReliabilityScore(CLIENT, []);
    expect(score.onTimePercentage).toBe(0);
    expect(score.totalCycles).toBe(0);
  });
});

// ── RetainerScheduleService.markOverdueCycles ─────────────────────────────

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));

describe('RetainerScheduleService.markOverdueCycles()', () => {
  it('calls updateMany with status pending and gracePeriodEnd < now', async () => {
    const { prisma: p } = require('../../../lib/prisma');
    const mockUpdate = vi.fn().mockResolvedValue({ count: 3 });
    (p as any).retainerCycle = { updateMany: mockUpdate };

    const service = new RetainerScheduleService();
    const count = await service.markOverdueCycles();

    expect(count).toBe(3);
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { status: 'pending', gracePeriodEnd: { lt: expect.any(Date) } },
      data: { status: 'overdue' },
    });
  });
});
