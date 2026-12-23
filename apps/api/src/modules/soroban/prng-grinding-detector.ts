import { createLogger } from '../../lib/logger';

const logger = createLogger({ module: 'PrngGrindingDetector' });

/**
 * Soroban PRNG grinding detector (#1029).
 *
 * `env.prng()` is seeded per transaction/ledger, so a contract that uses it
 * for a randomized outcome (a raffle draw, a loot-box mint, a randomized fee
 * tier) can be gamed by a caller who wraps the call in a router contract
 * that reverts whenever the outcome is unfavorable: the revert makes the
 * whole transaction a no-op, so the attacker pays only the fee for each
 * failed roll and keeps retrying until one succeeds. A single revert proves
 * nothing — legitimate retries after a fee bump or a transient RPC error
 * look the same from here — but a run of several straight reverts from the
 * same caller, through the same wrapper, against the same randomized
 * contract, immediately followed by a success, is exactly the shape that
 * pattern produces and an ordinary retry essentially never does.
 */

export interface PrngInvocationRecord {
  txHash: string;
  ledgerSeq: number;
  /** The account that submitted the transaction. */
  sourceAccount: string;
  /** The intermediary contract the caller invoked directly. */
  wrapperContractId: string;
  /** The contract whose PRNG-dependent outcome is being gamed. */
  targetContractId: string;
  /** Whether this invocation actually reached `targetContractId`'s
   * PRNG-dependent logic. Invocations the caller never routed through the
   * randomized path do not count toward a grinding sequence, so an
   * unrelated failed call against the same wrapper does not get swept in. */
  usedPrng: boolean;
  /** Whether the outer transaction succeeded. */
  success: boolean;
}

export type PrngGrindingSeverity = 'HIGH';

export interface PrngGrindingAlert {
  type: 'PRNG_GRINDING';
  severity: PrngGrindingSeverity;
  attackerAddress: string;
  wrapperContractId: string;
  targetContractId: string;
  /** Count of consecutive reverting attempts immediately before the win. */
  precedingReverts: number;
  /** 0–1; grows with how many reverts were discarded before the win, since
   * a caller re-rolling a true 50/50 outcome and winning on attempt 10
   * would need to lose nine times running — vanishingly unlikely by
   * chance, and a strong anomaly signal on its own. */
  winRateAnomalyScore: number;
  txHashes: string[];
  summary: string;
  timestamp: string;
}

/** Consecutive reverts required, immediately before a success, to alert. */
const REVERT_THRESHOLD = 3;

/** Bounds memory per tracked (caller, wrapper, target) key: old attempts
 * that never resolved in a win eventually age out rather than accumulating
 * forever for an account this detector never alerts on. */
const MAX_WINDOW_SIZE = 50;

export class PrngGrindingDetector {
  private readonly windows = new Map<string, PrngInvocationRecord[]>();

  private key(input: Pick<PrngInvocationRecord, 'sourceAccount' | 'wrapperContractId' | 'targetContractId'>): string {
    return `${input.sourceAccount}:${input.wrapperContractId}:${input.targetContractId}`;
  }

  /**
   * Records one invocation and, if it completes a grinding sequence,
   * returns the alert. Call this for every invocation that reaches a
   * PRNG-dependent target through a wrapper, in the order they land on
   * chain — the sequence is ledger order, not wall-clock arrival order.
   */
  recordInvocation(input: PrngInvocationRecord): PrngGrindingAlert | null {
    if (!input.usedPrng) {
      return null;
    }

    const key = this.key(input);
    const window = this.windows.get(key) ?? [];
    window.push(input);
    if (window.length > MAX_WINDOW_SIZE) {
      window.shift();
    }
    this.windows.set(key, window);

    if (!input.success) {
      return null;
    }

    // Count consecutive reverts immediately preceding this success, which
    // is now the last entry in `window`.
    let precedingReverts = 0;
    for (let i = window.length - 2; i >= 0; i--) {
      if (window[i].success) {
        break;
      }
      precedingReverts++;
    }

    // Either way, this account's attempt against this (wrapper, target)
    // pair just resolved: the next attempt starts a fresh sequence rather
    // than inheriting an already-resolved win or a too-short loss streak.
    this.windows.delete(key);

    if (precedingReverts < REVERT_THRESHOLD) {
      return null;
    }

    const sequence = window.slice(-(precedingReverts + 1));
    const alert: PrngGrindingAlert = {
      type: 'PRNG_GRINDING',
      severity: 'HIGH',
      attackerAddress: input.sourceAccount,
      wrapperContractId: input.wrapperContractId,
      targetContractId: input.targetContractId,
      precedingReverts,
      winRateAnomalyScore: Math.min(1, precedingReverts / 10),
      txHashes: sequence.map((r) => r.txHash),
      summary: `${input.sourceAccount} submitted ${precedingReverts} consecutive reverting calls to ${input.targetContractId} via wrapper ${input.wrapperContractId} before a successful PRNG-dependent invocation`,
      timestamp: new Date().toISOString(),
    };

    logger.warn(
      { attackerAddress: alert.attackerAddress, wrapperContractId: alert.wrapperContractId, precedingReverts },
      'Detected PRNG grinding pattern',
    );

    return alert;
  }

  /** Clears all tracked windows. Exposed for tests and for a worker restart. */
  reset(): void {
    this.windows.clear();
  }
}

export const prngGrindingDetector = new PrngGrindingDetector();
