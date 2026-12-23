import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as StellarSdk from 'stellar-sdk';
import Decimal from 'decimal.js';
import {
  computeBaseReserve,
  evaluateSweep,
  buildUnsignedSweepXdr,
  BASE_RESERVE_XLM,
  TreasurySweepService,
} from '../treasury-sweep.service';

// ── computeBaseReserve ─────────────────────────────────────────────────────

describe('computeBaseReserve()', () => {
  it('returns 1.0 XLM for 0 subentries (2 × 0.5)', () => {
    expect(computeBaseReserve(0).toFixed(1)).toBe('1.0');
  });

  it('returns 1.5 XLM for 1 subentry (3 × 0.5)', () => {
    expect(computeBaseReserve(1).toFixed(1)).toBe('1.5');
  });

  it('returns 3.0 XLM for 4 subentries (6 × 0.5)', () => {
    expect(computeBaseReserve(4).toFixed(1)).toBe('3.0');
  });

  it('scales linearly with subentry count', () => {
    for (let n = 0; n <= 10; n++) {
      const expected = BASE_RESERVE_XLM.mul(2 + n);
      expect(computeBaseReserve(n).toFixed(7)).toBe(expected.toFixed(7));
    }
  });
});

// ── evaluateSweep ──────────────────────────────────────────────────────────

describe('evaluateSweep()', () => {
  const isXlm = true;

  it('does not trigger when balance is at or below max-exposure', () => {
    const result = evaluateSweep('500', '500', '10', 0, '0.00001', isXlm);
    expect(result.triggersMet).toBe(false);
    expect(result.sweepable.isZero()).toBe(true);
  });

  it('does not trigger when balance is below max-exposure', () => {
    const result = evaluateSweep('400', '500', '10', 0, '0.00001', isXlm);
    expect(result.triggersMet).toBe(false);
  });

  it('triggers when balance exceeds max-exposure', () => {
    const result = evaluateSweep('1000', '500', '10', 0, '0.00001', isXlm);
    expect(result.triggersMet).toBe(true);
  });

  it('computes correct sweepable amount: balance − reserve − float − fee', () => {
    // balance=1000, maxExp=500, minFloat=10, subentries=0 → reserve=1.0, fee=0.00001
    // sweepable = 1000 − 1.0 − 10 − 0.00001 = 988.99999
    const result = evaluateSweep('1000', '500', '10', 0, '0.00001', isXlm);
    expect(result.sweepable.toFixed(5)).toBe('988.99999');
  });

  it('accounts for subentry count in base reserve', () => {
    // subentries=4 → reserve = 6 × 0.5 = 3.0
    // sweepable = 1000 − 3.0 − 10 − 0.00001 = 986.99999
    const result = evaluateSweep('1000', '500', '10', 4, '0.00001', isXlm);
    expect(result.sweepable.toFixed(5)).toBe('986.99999');
  });

  it('does not deduct XLM reserve for non-XLM assets', () => {
    // USDC: balance=1000, maxExp=500, minFloat=10, no reserve
    // sweepable = 1000 − 10 = 990
    const result = evaluateSweep('1000', '500', '10', 0, '0.00001', false);
    expect(result.sweepable.toFixed(0)).toBe('990');
  });

  it('does not trigger when sweepable after reserves is zero or negative', () => {
    // balance=12, maxExp=5, minFloat=10, reserve=1 → sweepable = 12−1−10−fee ≈ 0.99999 > 0
    // but let's test balance barely above max with tiny surplus
    const result = evaluateSweep('11', '10', '10', 0, '0.00001', isXlm);
    // sweepable = 11 - 1 - 10 - 0.00001 = -0.00001 → no trigger
    expect(result.triggersMet).toBe(false);
  });

  it('reports triggersMet=false for invalid balance string', () => {
    const result = evaluateSweep('not-a-number', '100', '10', 0, '0.00001', isXlm);
    expect(result.triggersMet).toBe(false);
  });
});

// ── buildUnsignedSweepXdr ──────────────────────────────────────────────────

describe('buildUnsignedSweepXdr()', () => {
  const SOURCE = 'GABC1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const DEST = 'GBCD2BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
  const NETWORK = StellarSdk.Networks.TESTNET;

  it('produces a valid base64-encoded XDR string', () => {
    const xdr = buildUnsignedSweepXdr(
      SOURCE, DEST, new Decimal('100.0000000'),
      StellarSdk.Asset.native(), NETWORK,
    );
    expect(typeof xdr).toBe('string');
    expect(xdr.length).toBeGreaterThan(50);
    // Should be decodable
    expect(() => StellarSdk.TransactionBuilder.fromXDR(xdr, NETWORK)).not.toThrow();
  });

  it('sets destination to cold wallet address', () => {
    const xdr = buildUnsignedSweepXdr(
      SOURCE, DEST, new Decimal('50.0000000'),
      StellarSdk.Asset.native(), NETWORK,
    );
    const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, NETWORK) as StellarSdk.Transaction;
    const op = tx.operations[0] as StellarSdk.Operation.Payment;
    expect(op.destination).toBe(DEST);
  });

  it('sets payment amount correctly', () => {
    const amount = new Decimal('999.1234567');
    const xdr = buildUnsignedSweepXdr(SOURCE, DEST, amount, StellarSdk.Asset.native(), NETWORK);
    const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, NETWORK) as StellarSdk.Transaction;
    const op = tx.operations[0] as StellarSdk.Operation.Payment;
    expect(op.amount).toBe('999.1234567');
  });

  it('produces an unsigned transaction (no signatures)', () => {
    const xdr = buildUnsignedSweepXdr(SOURCE, DEST, new Decimal('10'), StellarSdk.Asset.native(), NETWORK);
    const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, NETWORK) as StellarSdk.Transaction;
    expect(tx.signatures).toHaveLength(0);
  });

  it('uses native XLM asset for XLM sweeps', () => {
    const xdr = buildUnsignedSweepXdr(SOURCE, DEST, new Decimal('10'), StellarSdk.Asset.native(), NETWORK);
    const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, NETWORK) as StellarSdk.Transaction;
    const op = tx.operations[0] as StellarSdk.Operation.Payment;
    expect(op.asset.isNative()).toBe(true);
  });

  it('uses non-native asset for USDC sweeps', () => {
    const issuer = 'GISSUER1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const usdc = new StellarSdk.Asset('USDC', issuer);
    const xdr = buildUnsignedSweepXdr(SOURCE, DEST, new Decimal('200'), usdc, NETWORK);
    const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, NETWORK) as StellarSdk.Transaction;
    const op = tx.operations[0] as StellarSdk.Operation.Payment;
    expect(op.asset.getCode()).toBe('USDC');
    expect(op.asset.getIssuer()).toBe(issuer);
  });

  it('adds a "sweep" memo to the transaction', () => {
    const xdr = buildUnsignedSweepXdr(SOURCE, DEST, new Decimal('1'), StellarSdk.Asset.native(), NETWORK);
    const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, NETWORK) as StellarSdk.Transaction;
    expect(tx.memo.type).toBe('text');
    expect((tx.memo as any).value).toBe('sweep');
  });
});

// ── TreasurySweepService (DB-mocked) ──────────────────────────────────────

vi.mock('../../../lib/prisma', () => ({
  prisma: {
    $transaction: vi.fn(),
  },
}));

describe('TreasurySweepService.evaluateAndPropose()', () => {
  const mockConfig = {
    id: 'cfg-1',
    userId: 'usr-1',
    hotWalletKey: 'GABC1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    coldWalletKey: 'GBCD2BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    asset: 'XLM',
    assetIssuer: null,
    maxExposure: '500',
    minFloat: '10',
    subentryCount: 0,
    feeBufferXlm: '0.00001',
    networkPassphrase: StellarSdk.Networks.TESTNET,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    const { prisma: p } = require('../../../lib/prisma');
    // Dynamically mock the model accessors used by the service
    (p as any).treasurySweepConfig = {
      findUnique: vi.fn().mockResolvedValue(mockConfig),
    };
    (p as any).treasurySweepProposal = {
      create: vi.fn().mockImplementation(async ({ data }: any) => ({ id: 'prop-1', ...data })),
    };
  });

  it('returns no proposal when balance does not exceed ceiling', async () => {
    const service = new TreasurySweepService();
    const { evaluation, proposal } = await service.evaluateAndPropose('cfg-1', '400', '0');
    expect(evaluation.triggersMet).toBe(false);
    expect(proposal).toBeNull();
  });

  it('creates a proposal when balance exceeds ceiling', async () => {
    const service = new TreasurySweepService();
    const { evaluation, proposal } = await service.evaluateAndPropose('cfg-1', '1000', '0');
    expect(evaluation.triggersMet).toBe(true);
    expect(proposal).not.toBeNull();
    expect(proposal!.unsignedXdr.length).toBeGreaterThan(50);
  });

  it('proposal XDR destination is the cold wallet key', async () => {
    const service = new TreasurySweepService();
    const { proposal } = await service.evaluateAndPropose('cfg-1', '1000', '0');
    const tx = StellarSdk.TransactionBuilder.fromXDR(
      proposal!.unsignedXdr,
      StellarSdk.Networks.TESTNET,
    ) as StellarSdk.Transaction;
    const op = tx.operations[0] as StellarSdk.Operation.Payment;
    expect(op.destination).toBe(mockConfig.coldWalletKey);
  });
});
