import { describe, expect, it, vi } from 'vitest';
import { RwaVaultSentinel, type RwaVaultAlert } from '../rwa-vault-sentinel';

const BASE = { contractId: 'CRWA', ledgerSeq: 1000, txHash: 'tx1', timestampMs: 1_700_000_000_000 };

describe('RwaVaultSentinel', () => {
  describe('calculateSharePrice', () => {
    it('divides total assets by total supply', () => {
      const sentinel = new RwaVaultSentinel();
      expect(sentinel.calculateSharePrice(1_000_000, 1_000_000)).toBe(1);
      expect(sentinel.calculateSharePrice(1_050_000, 1_000_000)).toBe(1.05);
    });

    it('rejects a non-positive total supply', () => {
      const sentinel = new RwaVaultSentinel();
      expect(() => sentinel.calculateSharePrice(100, 0)).toThrow();
      expect(() => sentinel.calculateSharePrice(100, -5)).toThrow();
    });

    it('rejects negative total assets', () => {
      const sentinel = new RwaVaultSentinel();
      expect(() => sentinel.calculateSharePrice(-1, 100)).toThrow();
    });
  });

  describe('calculateNavDriftBps / classifyNavDrift', () => {
    const sentinel = new RwaVaultSentinel();

    it('reports 0 bps for an unchanged price', () => {
      expect(sentinel.calculateNavDriftBps(1, 1)).toBe(0);
    });

    it('reports a positive drift for an increase, classified as INFO', () => {
      const drift = sentinel.calculateNavDriftBps(1, 1.05);
      expect(drift).toBeCloseTo(500, 5);
      expect(sentinel.classifyNavDrift(drift)).toBe('INFO');
    });

    it('classifies a small drop below the warning threshold as INFO', () => {
      const drift = sentinel.calculateNavDriftBps(1, 0.997); // -30 bps
      expect(sentinel.classifyNavDrift(drift)).toBe('INFO');
    });

    it('classifies a drop at/above the warning threshold as WARNING', () => {
      const drift = sentinel.calculateNavDriftBps(1, 0.994); // -60 bps
      expect(sentinel.classifyNavDrift(drift)).toBe('WARNING');
    });

    it('classifies a drop at/above the critical threshold as CRITICAL', () => {
      const drift = sentinel.calculateNavDriftBps(1, 0.97); // -300 bps
      expect(sentinel.classifyNavDrift(drift)).toBe('CRITICAL');
    });

    it('rejects a non-positive previous price', () => {
      expect(() => sentinel.calculateNavDriftBps(0, 1)).toThrow();
    });
  });

  describe('redemptionLiquidityRatio / classifyRedemptionLiquidity', () => {
    const sentinel = new RwaVaultSentinel();

    it('calculates the ratio of queued redemptions to liquid reserve', () => {
      expect(sentinel.redemptionLiquidityRatio(50, 100)).toBe(0.5);
      expect(sentinel.classifyRedemptionLiquidity(0.5)).toBe('INFO');
    });

    it('classifies a ratio at/above the warning threshold as WARNING', () => {
      expect(sentinel.classifyRedemptionLiquidity(0.85)).toBe('WARNING');
    });

    it('classifies a ratio at/above the critical threshold as CRITICAL', () => {
      expect(sentinel.classifyRedemptionLiquidity(1.2)).toBe('CRITICAL');
    });

    it('reports Infinity, not a throw, when liquid reserve is zero with a nonzero queue', () => {
      const ratio = sentinel.redemptionLiquidityRatio(10, 0);
      expect(ratio).toBe(Infinity);
      expect(sentinel.classifyRedemptionLiquidity(ratio)).toBe('CRITICAL');
    });

    it('reports 0 when both queue and reserve are zero', () => {
      expect(sentinel.redemptionLiquidityRatio(0, 0)).toBe(0);
    });

    it('rejects negative inputs', () => {
      expect(() => sentinel.redemptionLiquidityRatio(-1, 10)).toThrow();
      expect(() => sentinel.redemptionLiquidityRatio(1, -10)).toThrow();
    });
  });

  describe('processEvent: nav_update', () => {
    it('raises no alert on the first observation (nothing to compare against)', async () => {
      const sentinel = new RwaVaultSentinel();
      const alerts = await sentinel.processEvent({
        ...BASE,
        kind: 'nav_update',
        totalAssets: 1_000_000,
        totalSupply: 1_000_000,
      });
      expect(alerts).toEqual([]);
      expect(sentinel.getLastSharePrice('CRWA')).toBe(1);
    });

    it('raises a WARNING alert on a moderate NAV drop between observations', async () => {
      const sentinel = new RwaVaultSentinel();
      await sentinel.processEvent({ ...BASE, kind: 'nav_update', totalAssets: 1_000_000, totalSupply: 1_000_000 });
      const alerts = await sentinel.processEvent({
        ...BASE,
        ledgerSeq: 1001,
        kind: 'nav_update',
        totalAssets: 994_000,
        totalSupply: 1_000_000,
      });
      expect(alerts).toHaveLength(1);
      expect(alerts[0].type).toBe('NAV_DRIFT');
      expect(alerts[0].severity).toBe('WARNING');
      expect(alerts[0].driftBps).toBeLessThan(0);
    });

    it('raises no alert when the price rises', async () => {
      const sentinel = new RwaVaultSentinel();
      await sentinel.processEvent({ ...BASE, kind: 'nav_update', totalAssets: 1_000_000, totalSupply: 1_000_000 });
      const alerts = await sentinel.processEvent({
        ...BASE,
        ledgerSeq: 1001,
        kind: 'nav_update',
        totalAssets: 1_050_000,
        totalSupply: 1_000_000,
      });
      expect(alerts).toEqual([]);
    });
  });

  describe('processEvent: redemption_queue_update', () => {
    it('raises a CRITICAL alert when queued redemptions meet/exceed liquid reserve', async () => {
      const sentinel = new RwaVaultSentinel();
      const alerts = await sentinel.processEvent({
        ...BASE,
        kind: 'redemption_queue_update',
        queuedRedemptions: 120,
        liquidReserve: 100,
      });
      expect(alerts).toHaveLength(1);
      expect(alerts[0].type).toBe('REDEMPTION_LIQUIDITY');
      expect(alerts[0].severity).toBe('CRITICAL');
    });

    it('raises no alert when the queue is comfortably below the reserve', async () => {
      const sentinel = new RwaVaultSentinel();
      const alerts = await sentinel.processEvent({
        ...BASE,
        kind: 'redemption_queue_update',
        queuedRedemptions: 10,
        liquidReserve: 100,
      });
      expect(alerts).toEqual([]);
    });
  });

  describe('processEvent: compliance_freeze', () => {
    it('raises a WARNING alert instantly when an address is frozen', async () => {
      const sentinel = new RwaVaultSentinel();
      const alerts = await sentinel.processEvent({
        ...BASE,
        kind: 'compliance_freeze',
        address: 'GFROZEN',
        frozen: true,
      });
      expect(alerts).toHaveLength(1);
      expect(alerts[0].type).toBe('COMPLIANCE_FREEZE');
      expect(alerts[0].severity).toBe('WARNING');
      expect(alerts[0].address).toBe('GFROZEN');
    });

    it('raises an INFO alert when an address is unfrozen', async () => {
      const sentinel = new RwaVaultSentinel();
      const alerts = await sentinel.processEvent({
        ...BASE,
        kind: 'compliance_freeze',
        address: 'GUNFROZEN',
        frozen: false,
      });
      expect(alerts).toHaveLength(1);
      expect(alerts[0].severity).toBe('INFO');
    });
  });

  describe('subscribe', () => {
    it('notifies subscribers for every alert raised and unsubscribe stops further calls', async () => {
      const sentinel = new RwaVaultSentinel();
      const handler = vi.fn();
      const unsubscribe = sentinel.subscribe(handler);

      await sentinel.processEvent({
        ...BASE,
        kind: 'compliance_freeze',
        address: 'G1',
        frozen: true,
      });
      expect(handler).toHaveBeenCalledTimes(1);
      const alert: RwaVaultAlert = handler.mock.calls[0][0];
      expect(alert.contractId).toBe('CRWA');

      unsubscribe();
      await sentinel.processEvent({
        ...BASE,
        kind: 'compliance_freeze',
        address: 'G2',
        frozen: true,
      });
      expect(handler).toHaveBeenCalledTimes(1);
    });
  });
});
