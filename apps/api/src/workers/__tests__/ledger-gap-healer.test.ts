import { describe, expect, it } from 'vitest';
import { findLedgerGaps, planBackfillPages, summarizeGaps } from '../ledger-gap-healer';

describe('ledger gap healer', () => {
  it('finds the 16-ledger hole from the issue example', () => {
    const committed = [54_100_199, 54_100_200, 54_100_216, 54_100_217];
    expect(findLedgerGaps(committed)).toEqual([{ from: 54_100_201, to: 54_100_215 }]);
  });

  it('reports nothing for a contiguous run and ignores duplicates and order', () => {
    expect(findLedgerGaps([3, 1, 2, 2, 3])).toEqual([]);
  });

  it('ignores ledgers before the indexer start point', () => {
    expect(findLedgerGaps([5, 6, 9], 6)).toEqual([{ from: 7, to: 8 }]);
  });

  it('pages large gaps into bounded ranges without spanning two gaps', () => {
    const pages = planBackfillPages(
      [{ from: 1, to: 10 }, { from: 20, to: 22 }],
      4,
    );
    expect(pages).toEqual([
      { from: 1, to: 4 },
      { from: 5, to: 8 },
      { from: 9, to: 10 },
      { from: 20, to: 22 },
    ]);
  });

  it('rejects a non-positive page size', () => {
    expect(() => planBackfillPages([{ from: 1, to: 2 }], 0)).toThrow();
  });

  it('summarises gaps for the health endpoint', () => {
    expect(summarizeGaps([])).toEqual({ status: 'healthy', gapCount: 0, missingLedgers: 0, oldestGap: null });
    expect(summarizeGaps([{ from: 5, to: 7 }, { from: 10, to: 10 }])).toMatchObject({
      status: 'gapped',
      gapCount: 2,
      missingLedgers: 4,
      oldestGap: { from: 5, to: 7 },
    });
  });
});
