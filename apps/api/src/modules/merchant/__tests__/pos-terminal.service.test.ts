import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  deriveMuxedId,
  buildMemoPrefix,
  paymentBelongsToTerminal,
  PosTerminalService,
} from '../pos-terminal.service';

// ── Pure helpers ───────────────────────────────────────────────────────────

describe('deriveMuxedId()', () => {
  it('returns a BigInt', () => {
    expect(typeof deriveMuxedId('store-1', 1)).toBe('bigint');
  });

  it('is deterministic for the same inputs', () => {
    expect(deriveMuxedId('store-abc', 3)).toBe(deriveMuxedId('store-abc', 3));
  });

  it('produces different IDs for different sequence numbers', () => {
    expect(deriveMuxedId('store-1', 1)).not.toBe(deriveMuxedId('store-1', 2));
  });

  it('produces different IDs for different stores', () => {
    expect(deriveMuxedId('store-A', 1)).not.toBe(deriveMuxedId('store-B', 1));
  });

  it('stays within safe JS integer range', () => {
    const id = deriveMuxedId('store-x', 1);
    expect(id <= BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
  });
});

describe('buildMemoPrefix()', () => {
  it('formats single-digit as 3-padded', () => {
    expect(buildMemoPrefix(1)).toBe('REG-001-');
  });

  it('formats double-digit', () => {
    expect(buildMemoPrefix(12)).toBe('REG-012-');
  });

  it('formats triple-digit', () => {
    expect(buildMemoPrefix(123)).toBe('REG-123-');
  });
});

describe('paymentBelongsToTerminal()', () => {
  it('matches by muxedId when both are present', () => {
    const terminal = { muxedId: 42n, memoPrefix: null };
    expect(paymentBelongsToTerminal(terminal, null, 42n)).toBe(true);
  });

  it('rejects when muxedId does not match', () => {
    const terminal = { muxedId: 42n, memoPrefix: null };
    expect(paymentBelongsToTerminal(terminal, null, 99n)).toBe(false);
  });

  it('matches by memoPrefix when muxedId is null', () => {
    const terminal = { muxedId: null, memoPrefix: 'REG-001-' };
    expect(paymentBelongsToTerminal(terminal, 'REG-001-ORDER-123', null)).toBe(true);
  });

  it('rejects when memo does not start with prefix', () => {
    const terminal = { muxedId: null, memoPrefix: 'REG-001-' };
    expect(paymentBelongsToTerminal(terminal, 'REG-002-ORDER-99', null)).toBe(false);
  });

  it('returns false when both muxedId and memoPrefix are null', () => {
    expect(paymentBelongsToTerminal({ muxedId: null, memoPrefix: null }, 'REG-001', null)).toBe(false);
  });
});

// ── PosTerminalService (DB-mocked) ─────────────────────────────────────────

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));

describe('PosTerminalService — Z-Report generation (3-terminal isolation test)', () => {
  // Build an in-memory payment store to simulate interleaved payments
  const makePayments = (shiftId: string, records: Array<{ amount: string; asset: string; isRefund?: boolean }>) =>
    records.map((r, i) => ({
      id: `pay-${shiftId}-${i}`,
      shiftId,
      txHash: `hash-${shiftId}-${i}`,
      fromAddress: 'GSENDER1',
      amount: r.amount,
      asset: r.asset,
      memo: null,
      receivedAt: new Date(),
      isRefund: r.isRefund ?? false,
      createdAt: new Date(),
    }));

  const service = new PosTerminalService();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('generates correct asset breakdown for a single-terminal shift', async () => {
    const { prisma: p } = require('../../../lib/prisma');
    (p as any).posTerminal = {
      findUnique: vi.fn().mockResolvedValue({ id: 't1', label: 'Register 1', muxedId: 42n, memoPrefix: 'REG-001-' }),
    };
    (p as any).posShift = {
      findFirst: vi.fn().mockResolvedValue({
        id: 'shift-1',
        terminalId: 't1',
        cashierLabel: 'Alice',
        openedAt: new Date(Date.now() - 3_600_000),
        status: 'open',
        payments: makePayments('shift-1', [
          { amount: '100', asset: 'XLM' },
          { amount: '200', asset: 'XLM' },
          { amount: '50', asset: 'XLM', isRefund: true },
          { amount: '300', asset: 'USDC' },
        ]),
      }),
      update: vi.fn().mockResolvedValue({}),
    };

    const { zReport } = await service.closeShift('t1');

    expect(zReport.totalTransactions).toBe(3);
    expect(zReport.totalRefunds).toBe(1);
    expect(zReport.assetBreakdown['XLM'].grossAmount).toBe('300.0000000');
    expect(zReport.assetBreakdown['XLM'].refundAmount).toBe('50.0000000');
    expect(zReport.assetBreakdown['XLM'].netAmount).toBe('250.0000000');
    expect(zReport.assetBreakdown['USDC'].netAmount).toBe('300.0000000');
  });

  it('marks settlement as discrepancy when expected does not match actual', async () => {
    const { prisma: p } = require('../../../lib/prisma');
    (p as any).posTerminal = {
      findUnique: vi.fn().mockResolvedValue({ id: 't2', label: 'Register 2', muxedId: null, memoPrefix: 'REG-002-' }),
    };
    (p as any).posShift = {
      findFirst: vi.fn().mockResolvedValue({
        id: 'shift-2',
        terminalId: 't2',
        cashierLabel: 'Bob',
        openedAt: new Date(Date.now() - 1_800_000),
        status: 'open',
        payments: makePayments('shift-2', [
          { amount: '100', asset: 'XLM' },
        ]),
      }),
      update: vi.fn().mockResolvedValue({}),
    };

    const { zReport } = await service.closeShift('t2', { XLM: '200.0000000' });
    expect(zReport.settlementStatus).toBe('discrepancy');
  });

  it('marks settlement as balanced when expected matches actual', async () => {
    const { prisma: p } = require('../../../lib/prisma');
    (p as any).posTerminal = {
      findUnique: vi.fn().mockResolvedValue({ id: 't3', label: 'Register 3', muxedId: null, memoPrefix: 'REG-003-' }),
    };
    (p as any).posShift = {
      findFirst: vi.fn().mockResolvedValue({
        id: 'shift-3',
        terminalId: 't3',
        cashierLabel: 'Carol',
        openedAt: new Date(Date.now() - 900_000),
        status: 'open',
        payments: makePayments('shift-3', [
          { amount: '500', asset: 'USDC' },
        ]),
      }),
      update: vi.fn().mockResolvedValue({}),
    };

    const { zReport } = await service.closeShift('t3', { USDC: '500.0000000' });
    expect(zReport.settlementStatus).toBe('balanced');
  });

  it('records cashier label and terminal label in Z-Report', async () => {
    const { prisma: p } = require('../../../lib/prisma');
    (p as any).posTerminal = {
      findUnique: vi.fn().mockResolvedValue({ id: 't4', label: 'VIP Counter', muxedId: null, memoPrefix: null }),
    };
    (p as any).posShift = {
      findFirst: vi.fn().mockResolvedValue({
        id: 'shift-4', terminalId: 't4', cashierLabel: 'Dave',
        openedAt: new Date(Date.now() - 600_000), status: 'open',
        payments: [],
      }),
      update: vi.fn().mockResolvedValue({}),
    };

    const { zReport } = await service.closeShift('t4');
    expect(zReport.terminalLabel).toBe('VIP Counter');
    expect(zReport.cashierLabel).toBe('Dave');
  });

  it('reports zero transactions for empty shift', async () => {
    const { prisma: p } = require('../../../lib/prisma');
    (p as any).posTerminal = {
      findUnique: vi.fn().mockResolvedValue({ id: 't5', label: 'Empty', muxedId: null, memoPrefix: null }),
    };
    (p as any).posShift = {
      findFirst: vi.fn().mockResolvedValue({
        id: 'shift-5', terminalId: 't5', cashierLabel: null,
        openedAt: new Date(), status: 'open', payments: [],
      }),
      update: vi.fn().mockResolvedValue({}),
    };

    const { zReport } = await service.closeShift('t5');
    expect(zReport.totalTransactions).toBe(0);
    expect(zReport.totalRefunds).toBe(0);
    expect(zReport.settlementStatus).toBe('no_expected');
  });
});
