/**
 * Ledger sequence gap detection and bounded backfill planning (issue #1128).
 *
 * The indexer records the ledgers it has committed. A dropped stream chunk or a
 * cursor jump leaves holes in that sequence. `findLedgerGaps` reports each hole
 * as an inclusive range. `planBackfillPages` splits the holes into pages small
 * enough to fetch and commit one at a time. Backfilled rows are written with
 * `ON CONFLICT (txHash) DO NOTHING`, so re-fetching a page never duplicates
 * an alert.
 */

export interface LedgerRange {
  from: number;
  to: number; // inclusive
}

/**
 * Missing ledgers between the checkpoints. The input is any iterable of
 * committed ledger sequences; it is sorted and de-duplicated here. Ledgers
 * before `startAt` (the first ledger the indexer is responsible for) are ignored.
 */
export function findLedgerGaps(committed: Iterable<number>, startAt = 0): LedgerRange[] {
  const seqs = [...new Set(committed)]
    .filter((n) => Number.isInteger(n) && n >= startAt)
    .sort((a, b) => a - b);

  const gaps: LedgerRange[] = [];
  for (let i = 1; i < seqs.length; i++) {
    const prev = seqs[i - 1];
    const next = seqs[i];
    if (next - prev > 1) gaps.push({ from: prev + 1, to: next - 1 });
  }
  return gaps;
}

/**
 * Split gaps into pages of at most `pageSize` ledgers, in ascending order. A page
 * never spans two gaps. Caps the work of one backfill run.
 */
export function planBackfillPages(gaps: LedgerRange[], pageSize: number): LedgerRange[] {
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    throw new Error('pageSize must be a positive integer');
  }
  const pages: LedgerRange[] = [];
  for (const gap of gaps) {
    for (let from = gap.from; from <= gap.to; from += pageSize) {
      pages.push({ from, to: Math.min(gap.to, from + pageSize - 1) });
    }
  }
  return pages;
}

export interface GapHealth {
  status: 'healthy' | 'gapped';
  gapCount: number;
  missingLedgers: number;
  oldestGap: LedgerRange | null;
}

/** Summary for `/admin/health`. */
export function summarizeGaps(gaps: LedgerRange[]): GapHealth {
  const missing = gaps.reduce((sum, g) => sum + (g.to - g.from + 1), 0);
  return {
    status: gaps.length === 0 ? 'healthy' : 'gapped',
    gapCount: gaps.length,
    missingLedgers: missing,
    oldestGap: gaps[0] ?? null,
  };
}
