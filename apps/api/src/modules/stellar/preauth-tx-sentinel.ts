import { StrKey } from 'stellar-sdk';

/**
 * PreAuthTxSentinel (#1032).
 *
 * A pre-authorized transaction signer (`SIGNER_KEY_TYPE_PRE_AUTH_TX`, a `T...` StrKey that
 * is the hash of a future transaction) lets an account pre-approve one specific transaction.
 * It is consumed automatically when that transaction applies, but it becomes unexecutable
 * without warning when:
 *
 * - the account's sequence number is advanced past the transaction's sequence by another
 *   transaction or a `bump_sequence` operation (the pre-auth tx can never apply again);
 * - the signer is removed with `set_options` before it is consumed;
 * - its timebound `maxTime` passes.
 *
 * This module is pure state plus alert generation. The caller feeds it decoded
 * `set_options` / transaction records and the current time. It does no network I/O.
 */

/** Warn this many seconds before a registered pre-auth transaction's `maxTime`. */
export const PRE_AUTH_EXPIRY_WARNING_SECONDS = 3600;

export type PreAuthAlertType =
  | 'signer_added'
  | 'signer_removed'
  | 'consumed'
  | 'invalidated_by_sequence_bump'
  | 'expiry_warning'
  | 'expired';

export type PreAuthAlertSeverity = 'info' | 'warning' | 'critical';

export interface PreAuthAlert {
  type: PreAuthAlertType;
  severity: PreAuthAlertSeverity;
  accountId: string;
  preAuthKey: string;
  txHash: string | null;
  message: string;
}

export type PreAuthStatus = 'pending' | 'consumed' | 'invalidated' | 'removed' | 'expired';

export interface PreAuthTracker {
  accountId: string;
  preAuthKey: string;
  /** Hex hash of the registered transaction; null when only the signer was seen. */
  txHash: string | null;
  /** Sequence number the registered transaction was built with, as a decimal string. */
  txSequence: string | null;
  /** Unix seconds; 0 means unbounded. */
  minTime: number;
  maxTime: number;
  status: PreAuthStatus;
  warnedOneHour: boolean;
}

export interface RegisterPreAuthTxParams {
  accountId: string;
  txHash: string;
  txSequence: string;
  minTime?: number;
  maxTime?: number;
}

/** The fields of a `set_options` record that matter here. Horizon names are accepted too. */
export interface SetOptionsSignerInput {
  signer_key?: string;
  signer_weight?: number;
  signerKey?: string;
  signerWeight?: number;
}

const HEX_HASH = /^[0-9a-fA-F]{64}$/;

/** True for a well-formed pre-authorized transaction StrKey (`T...`). */
export function isPreAuthTxStrKey(key: string): boolean {
  if (typeof key !== 'string' || !key.startsWith('T')) return false;
  try {
    StrKey.decodePreAuthTx(key);
    return true;
  } catch {
    return false;
  }
}

/** Encodes a 32-byte transaction hash (hex) as its `T...` pre-auth signer key. */
export function preAuthKeyFromTxHash(txHash: string): string {
  if (!HEX_HASH.test(txHash)) throw new Error('txHash must be 32 bytes of hex');
  return StrKey.encodePreAuthTx(Buffer.from(txHash, 'hex'));
}

/**
 * Extracts a pre-auth signer from a `set_options` record. Returns null for ordinary `G...`
 * signers, ed25519/hash(x) signers, or malformed keys, so callers can pass every record through.
 */
export function extractPreAuthSigner(
  operation: SetOptionsSignerInput,
): { preAuthKey: string; weight: number } | null {
  const key = operation.signer_key ?? operation.signerKey;
  const rawWeight = operation.signer_weight ?? operation.signerWeight;
  if (typeof key !== 'string' || !isPreAuthTxStrKey(key)) return null;
  const weight = typeof rawWeight === 'number' ? rawWeight : Number(rawWeight);
  if (!Number.isInteger(weight) || weight < 0) return null;
  return { preAuthKey: key, weight };
}

export class PreAuthTxSentinel {
  private readonly trackers = new Map<string, PreAuthTracker>();

  private key(accountId: string, preAuthKey: string): string {
    return `${accountId}:${preAuthKey}`;
  }

  private alert(
    tracker: PreAuthTracker,
    type: PreAuthAlertType,
    severity: PreAuthAlertSeverity,
    message: string,
  ): PreAuthAlert {
    return {
      type,
      severity,
      accountId: tracker.accountId,
      preAuthKey: tracker.preAuthKey,
      txHash: tracker.txHash,
      message,
    };
  }

  /** The pending trackers for an account, in insertion order. */
  pending(accountId: string): PreAuthTracker[] {
    return [...this.trackers.values()].filter((t) => t.accountId === accountId && t.status === 'pending');
  }

  get(accountId: string, preAuthKey: string): PreAuthTracker | undefined {
    return this.trackers.get(this.key(accountId, preAuthKey));
  }

  /**
   * Registers a specific pre-auth transaction, so its sequence and timebounds can be checked.
   * The signer key is derived from the transaction hash.
   */
  registerPreAuthTx(params: RegisterPreAuthTxParams): PreAuthTracker {
    const preAuthKey = preAuthKeyFromTxHash(params.txHash);
    if (!/^\d+$/.test(params.txSequence)) throw new Error('txSequence must be a decimal string');
    const id = this.key(params.accountId, preAuthKey);
    const existing = this.trackers.get(id);
    const tracker: PreAuthTracker = {
      accountId: params.accountId,
      preAuthKey,
      txHash: params.txHash.toLowerCase(),
      txSequence: params.txSequence,
      minTime: params.minTime ?? 0,
      maxTime: params.maxTime ?? 0,
      status: existing?.status ?? 'pending',
      warnedOneHour: existing?.warnedOneHour ?? false,
    };
    this.trackers.set(id, tracker);
    return tracker;
  }

  /**
   * Applies a `set_options` record. An added pre-auth signer starts tracking; a removal (weight 0)
   * of a still-pending signer raises a warning, since the transaction can no longer be executed.
   */
  observeSetOptions(accountId: string, operation: SetOptionsSignerInput): PreAuthAlert[] {
    const signer = extractPreAuthSigner(operation);
    if (!signer) return [];
    const id = this.key(accountId, signer.preAuthKey);
    const existing = this.trackers.get(id);

    if (signer.weight > 0) {
      const tracker: PreAuthTracker = existing ?? {
        accountId,
        preAuthKey: signer.preAuthKey,
        txHash: null,
        txSequence: null,
        minTime: 0,
        maxTime: 0,
        status: 'pending',
        warnedOneHour: false,
      };
      tracker.status = 'pending';
      this.trackers.set(id, tracker);
      return [this.alert(tracker, 'signer_added', 'info', 'Pre-authorized transaction signer added')];
    }

    if (!existing || existing.status !== 'pending') return [];
    existing.status = 'removed';
    return [
      this.alert(
        existing,
        'signer_removed',
        'warning',
        'Pre-authorized transaction signer removed before execution',
      ),
    ];
  }

  /**
   * Applies an applied transaction from a monitored account. A transaction whose hash matches a
   * registered pre-auth transaction consumes it. Any other transaction whose sequence number is at
   * or beyond a pending pre-auth transaction's sequence invalidates it.
   */
  observeTransaction(input: { accountId: string; txHash: string; sequence: string }): PreAuthAlert[] {
    const hash = input.txHash.toLowerCase();
    const alerts: PreAuthAlert[] = [];
    for (const tracker of this.pending(input.accountId)) {
      if (tracker.txHash === hash) {
        tracker.status = 'consumed';
        alerts.push(this.alert(tracker, 'consumed', 'info', 'Pre-authorized transaction executed'));
        continue;
      }
      if (tracker.txSequence !== null && BigInt(input.sequence) >= BigInt(tracker.txSequence)) {
        tracker.status = 'invalidated';
        alerts.push(this.invalidationAlert(tracker, hash, input.sequence));
      }
    }
    return alerts;
  }

  /** Applies a `bump_sequence` operation: sets the account sequence to `bumpTo`. */
  observeBumpSequence(accountId: string, bumpTo: string): PreAuthAlert[] {
    const alerts: PreAuthAlert[] = [];
    for (const tracker of this.pending(accountId)) {
      if (tracker.txSequence !== null && BigInt(bumpTo) >= BigInt(tracker.txSequence)) {
        tracker.status = 'invalidated';
        alerts.push(this.invalidationAlert(tracker, null, bumpTo));
      }
    }
    return alerts;
  }

  private invalidationAlert(tracker: PreAuthTracker, byHash: string | null, sequence: string): PreAuthAlert {
    const by = byHash ? `transaction ${byHash}` : 'bump_sequence';
    return this.alert(
      tracker,
      'invalidated_by_sequence_bump',
      'critical',
      `Account sequence advanced to ${sequence} by ${by}; pre-authorized transaction can no longer apply`,
    );
  }

  /**
   * Checks registered timebounds at `nowUnix` (seconds). Emits a single warning once the transaction
   * is within one hour of `maxTime`, and an expiry alert once `maxTime` has passed.
   */
  checkTimebounds(nowUnix: number): PreAuthAlert[] {
    const alerts: PreAuthAlert[] = [];
    for (const tracker of this.trackers.values()) {
      if (tracker.status !== 'pending' || tracker.maxTime <= 0) continue;
      if (nowUnix >= tracker.maxTime) {
        tracker.status = 'expired';
        alerts.push(this.alert(tracker, 'expired', 'warning', 'Pre-authorized transaction timebound has expired'));
        continue;
      }
      if (!tracker.warnedOneHour && tracker.maxTime - nowUnix <= PRE_AUTH_EXPIRY_WARNING_SECONDS) {
        tracker.warnedOneHour = true;
        alerts.push(
          this.alert(
            tracker,
            'expiry_warning',
            'warning',
            `Pre-authorized transaction expires in under ${PRE_AUTH_EXPIRY_WARNING_SECONDS / 60} minutes`,
          ),
        );
      }
    }
    return alerts;
  }

  clear(): void {
    this.trackers.clear();
  }
}
