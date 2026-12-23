/**
 * Exact slippage in basis points for cross-currency settlements (issue #1110).
 *
 * Amounts are Stellar decimals with up to 7 places. They are scaled to
 * integers so the calculation is exact and not subject to float rounding.
 */

const SCALE = 10_000_000n; // 7 decimal places
const BPS = 10_000n;

/** Parse a decimal string into an integer scaled by 1e7. Throws on bad input. */
export function toScaled(value: string): bigint {
  const trimmed = value.trim();
  if (!/^\d+(\.\d{1,7})?$/.test(trimmed)) {
    throw new Error(`invalid Stellar amount: ${value}`);
  }
  const [whole, frac = ''] = trimmed.split('.');
  return BigInt(whole) * SCALE + BigInt(frac.padEnd(7, '0'));
}

export interface SlippageResult {
  /** Positive means the settlement received less than the reference. */
  slippageBps: number;
  exceeded: boolean;
}

/**
 * Compare what a path payment delivered with the reference rate.
 *
 * @param sourceAmount  amount sent (source asset)
 * @param destAmount    amount received (destination asset)
 * @param referenceRate reference price, destination units per one source unit
 * @param thresholdBps  alert when the loss is strictly greater than this
 */
export function computeSlippage(
  sourceAmount: string,
  destAmount: string,
  referenceRate: string,
  thresholdBps: number,
): SlippageResult {
  const src = toScaled(sourceAmount);
  const dst = toScaled(destAmount);
  const rate = toScaled(referenceRate);
  if (src === 0n || rate === 0n) throw new Error('source amount and reference rate must be positive');

  // expected destination (scaled): src * rate / SCALE
  const expected = (src * rate) / SCALE;
  const loss = expected - dst;
  // Compare the exact loss with the threshold. Flooring to whole bps first
  // would let a loss just above the threshold report as equal to it.
  const exceeded = expected > 0n && loss * BPS > BigInt(thresholdBps) * expected;
  const slippageBps = expected === 0n ? 0 : Number((loss * BPS) / expected);
  return { slippageBps, exceeded };
}
