import { describe, expect, it } from 'vitest';
import { computeSlippage, toScaled } from './sep38-slippage';

describe('SEP-38 slippage', () => {
  it('parses decimals exactly to 7 places', () => {
    expect(toScaled('1.5')).toBe(15_000_000n);
    expect(toScaled('0.0000001')).toBe(1n);
    expect(() => toScaled('1.00000001')).toThrow();
    expect(() => toScaled('-1')).toThrow();
  });

  it('reports zero slippage at the reference rate', () => {
    expect(computeSlippage('100', '110', '1.1', 75)).toEqual({ slippageBps: 0, exceeded: false });
  });

  it('computes a 100 bps loss exactly', () => {
    // expected 110.0000000, received 108.9000000 => loss 1.1 => 1.1/110 = 100 bps
    expect(computeSlippage('100', '108.9', '1.1', 75)).toEqual({ slippageBps: 100, exceeded: true });
  });

  it('does not alert at exactly the threshold', () => {
    // 75 bps of 110 = 0.825 loss
    expect(computeSlippage('100', '109.175', '1.1', 75).exceeded).toBe(false);
    expect(computeSlippage('100', '109.1749999', '1.1', 75).exceeded).toBe(true);
  });

  it('rejects non-positive inputs', () => {
    expect(() => computeSlippage('0', '1', '1', 75)).toThrow();
  });
});
