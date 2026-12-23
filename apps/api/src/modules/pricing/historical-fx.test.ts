import { describe, expect, it } from 'vitest';
import { resolveUsdValuation, sdexMidPrice, usdValueAtSettlement } from './historical-fx';

const at = new Date('2026-12-18T10:00:00Z');

describe('historical FX valuation', () => {
  it('treats USDC as a 1:1 USD peg without calling any feed', async () => {
    let called = false;
    const v = await resolveUsdValuation('usdc', at, {
      external: async () => { called = true; return 9; },
    });
    expect(v).toEqual({ usdRate: 1, source: 'peg', settledAt: at });
    expect(called).toBe(false);
  });

  it('uses the SDEX mid-price when the external feed times out', async () => {
    const v = await resolveUsdValuation('XLM', at, {
      external: () => new Promise(() => {}), // never resolves
      externalTimeoutMs: 10,
      sdexBook: async () => ({ bid: '0.10', ask: '0.12' }),
    });
    expect(v?.source).toBe('sdex_mid');
    expect(v?.usdRate).toBeCloseTo(0.11, 10);
  });

  it('falls back when the external feed throws', async () => {
    const v = await resolveUsdValuation('XLM', at, {
      external: async () => { throw new Error('502'); },
      sdexBook: async () => ({ bid: '0.2', ask: '0.2' }),
    });
    expect(v?.source).toBe('sdex_mid');
  });

  it('returns null rather than guessing when no source answers', async () => {
    const v = await resolveUsdValuation('XLM', at, {
      external: async () => null,
      sdexBook: async () => ({ bid: null, ask: '0.2' }),
    });
    expect(v).toBeNull();
  });

  it('computes mid-price only from a complete, positive book', () => {
    expect(sdexMidPrice({ bid: '1', ask: '3' })).toBe(2);
    expect(sdexMidPrice({ bid: '0', ask: '3' })).toBeNull();
    expect(sdexMidPrice(null)).toBeNull();
  });

  it('formats the USD value at 7 decimals', () => {
    expect(usdValueAtSettlement('10', { usdRate: 0.11, source: 'sdex_mid', settledAt: at })).toBe('1.1000000');
  });
});
