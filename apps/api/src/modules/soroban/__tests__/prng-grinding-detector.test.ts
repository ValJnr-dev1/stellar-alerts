import { describe, it, expect, beforeEach } from 'vitest';
import { PrngGrindingDetector, type PrngInvocationRecord } from '../prng-grinding-detector';

function record(overrides: Partial<PrngInvocationRecord> = {}): PrngInvocationRecord {
  return {
    txHash: `tx-${Math.random().toString(36).slice(2)}`,
    ledgerSeq: 1,
    sourceAccount: 'GATTACKER',
    wrapperContractId: 'CWRAPPER',
    targetContractId: 'CRAFFLE',
    usedPrng: true,
    success: false,
    ...overrides,
  };
}

describe('PrngGrindingDetector (#1029)', () => {
  let detector: PrngGrindingDetector;

  beforeEach(() => {
    detector = new PrngGrindingDetector();
  });

  it('does not alert on a single revert followed by a win', () => {
    expect(detector.recordInvocation(record({ txHash: 'tx-1', success: false }))).toBeNull();
    expect(detector.recordInvocation(record({ txHash: 'tx-2', success: true }))).toBeNull();
  });

  it('does not alert on exactly two consecutive reverts before a win', () => {
    detector.recordInvocation(record({ txHash: 'tx-1', success: false }));
    detector.recordInvocation(record({ txHash: 'tx-2', success: false }));
    expect(detector.recordInvocation(record({ txHash: 'tx-3', success: true }))).toBeNull();
  });

  it('alerts on 3 consecutive reverts followed by a win', () => {
    detector.recordInvocation(record({ txHash: 'tx-1', success: false }));
    detector.recordInvocation(record({ txHash: 'tx-2', success: false }));
    detector.recordInvocation(record({ txHash: 'tx-3', success: false }));
    const alert = detector.recordInvocation(record({ txHash: 'tx-4', success: true }));

    expect(alert).not.toBeNull();
    expect(alert).toMatchObject({
      type: 'PRNG_GRINDING',
      severity: 'HIGH',
      attackerAddress: 'GATTACKER',
      wrapperContractId: 'CWRAPPER',
      targetContractId: 'CRAFFLE',
      precedingReverts: 3,
    });
    expect(alert!.txHashes).toEqual(['tx-1', 'tx-2', 'tx-3', 'tx-4']);
    expect(alert!.winRateAnomalyScore).toBeGreaterThan(0);
  });

  it('counts only the reverts immediately preceding the win, not an earlier unrelated win', () => {
    detector.recordInvocation(record({ txHash: 'tx-1', success: false }));
    detector.recordInvocation(record({ txHash: 'tx-2', success: false }));
    detector.recordInvocation(record({ txHash: 'tx-3', success: false }));
    detector.recordInvocation(record({ txHash: 'tx-4', success: true }));

    // A single later revert then a win should not inherit the earlier streak.
    detector.recordInvocation(record({ txHash: 'tx-5', success: false }));
    const alert = detector.recordInvocation(record({ txHash: 'tx-6', success: true }));
    expect(alert).toBeNull();
  });

  it('ignores invocations that never reached the PRNG-dependent path', () => {
    const detectorResult = detector.recordInvocation(record({ usedPrng: false, success: false }));
    expect(detectorResult).toBeNull();
    detector.recordInvocation(record({ usedPrng: false, success: false }));
    detector.recordInvocation(record({ usedPrng: false, success: false }));
    const alert = detector.recordInvocation(record({ usedPrng: false, success: true }));
    expect(alert).toBeNull();
  });

  it('tracks (caller, wrapper, target) independently: a different attacker is unaffected', () => {
    detector.recordInvocation(record({ sourceAccount: 'GATTACKER', success: false }));
    detector.recordInvocation(record({ sourceAccount: 'GATTACKER', success: false }));
    detector.recordInvocation(record({ sourceAccount: 'GATTACKER', success: false }));

    // A different, legitimate user's single retry on the same contracts
    // must not be swept into the attacker's streak.
    const alert = detector.recordInvocation(
      record({ sourceAccount: 'GLEGITUSER', success: true, txHash: 'tx-legit' }),
    );
    expect(alert).toBeNull();
  });

  it('resets the sequence after a win so the next attempt starts fresh', () => {
    detector.recordInvocation(record({ txHash: 'tx-1', success: false }));
    detector.recordInvocation(record({ txHash: 'tx-2', success: false }));
    detector.recordInvocation(record({ txHash: 'tx-3', success: false }));
    const firstAlert = detector.recordInvocation(record({ txHash: 'tx-4', success: true }));
    expect(firstAlert).not.toBeNull();

    // One revert, one win right after a prior alert should not re-alert.
    detector.recordInvocation(record({ txHash: 'tx-5', success: false }));
    const secondAlert = detector.recordInvocation(record({ txHash: 'tx-6', success: true }));
    expect(secondAlert).toBeNull();
  });

  it('a higher revert streak produces a higher anomaly score, capped at 1', () => {
    const run = (reverts: number) => {
      const d = new PrngGrindingDetector();
      for (let i = 0; i < reverts; i++) {
        d.recordInvocation(record({ txHash: `r-${i}`, success: false }));
      }
      return d.recordInvocation(record({ txHash: 'win', success: true }))!;
    };

    const shortStreak = run(3).winRateAnomalyScore;
    const longStreak = run(9).winRateAnomalyScore;
    expect(longStreak).toBeGreaterThan(shortStreak);
    expect(longStreak).toBeLessThanOrEqual(1);
  });

  it('reset() clears all tracked state', () => {
    detector.recordInvocation(record({ txHash: 'tx-1', success: false }));
    detector.recordInvocation(record({ txHash: 'tx-2', success: false }));
    detector.recordInvocation(record({ txHash: 'tx-3', success: false }));
    detector.reset();
    const alert = detector.recordInvocation(record({ txHash: 'tx-4', success: true }));
    expect(alert).toBeNull();
  });
});
