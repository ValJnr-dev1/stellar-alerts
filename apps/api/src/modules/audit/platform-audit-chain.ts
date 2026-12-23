import { createHash } from 'node:crypto';

/**
 * Tamper-evident hash chain for PlatformAuditLog entries (nester-style issue #1106).
 *
 * Each entry commits to the previous entry's hash:
 *   entryHash = SHA-256(prevHash || canonicalJson(payload))
 * Mutating or deleting a row breaks the link at that position, and every
 * later link after it. The genesis entry uses an empty prevHash.
 */

export const GENESIS_PREV_HASH = '';

export interface ChainedAuditEntry {
  sequence: number;
  payload: unknown;
  prevHash: string;
  entryHash: string;
}

/** Deterministic JSON: object keys sorted recursively, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function computeEntryHash(prevHash: string, payload: unknown): string {
  return createHash('sha256').update(prevHash).update(canonicalJson(payload)).digest('hex');
}

/** Build the next chained entry after `prev` (or the genesis entry if null). */
export function appendEntry(
  prev: ChainedAuditEntry | null,
  payload: unknown,
): ChainedAuditEntry {
  const prevHash = prev ? prev.entryHash : GENESIS_PREV_HASH;
  return {
    sequence: prev ? prev.sequence + 1 : 1,
    payload,
    prevHash,
    entryHash: computeEntryHash(prevHash, payload),
  };
}

export type ChainVerification =
  | { valid: true; checked: number }
  | { valid: false; checked: number; brokenAt: number; reason: 'hash_mismatch' | 'prev_link_mismatch' | 'sequence_gap' };

/**
 * Verify a contiguous run of entries sorted by sequence. Reports the first
 * broken position. `expectedPrevHash` is the entryHash of the entry just
 * before the run (empty for a run starting at genesis).
 */
export function verifyChain(
  entries: ChainedAuditEntry[],
  expectedPrevHash: string = GENESIS_PREV_HASH,
): ChainVerification {
  let prevHash = expectedPrevHash;
  let prevSeq: number | null = null;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (prevSeq !== null && e.sequence !== prevSeq + 1) {
      return { valid: false, checked: i, brokenAt: e.sequence, reason: 'sequence_gap' };
    }
    if (e.prevHash !== prevHash) {
      return { valid: false, checked: i, brokenAt: e.sequence, reason: 'prev_link_mismatch' };
    }
    if (computeEntryHash(e.prevHash, e.payload) !== e.entryHash) {
      return { valid: false, checked: i, brokenAt: e.sequence, reason: 'hash_mismatch' };
    }
    prevHash = e.entryHash;
    prevSeq = e.sequence;
  }
  return { valid: true, checked: entries.length };
}
