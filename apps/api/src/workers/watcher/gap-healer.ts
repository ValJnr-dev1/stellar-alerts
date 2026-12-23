/**
 * Ledger gap self-healing for a wallet's ingestion cursor (#740).
 *
 * When the stream resumes from a stale cursor, or the worker was down, the
 * persisted paging token can trail the network head by many ledgers. GapHealer:
 *
 *  1. Reads the persisted cursor and the current Horizon head ledger. A gap is
 *     reported when the head is at least `gapThresholdLedgers` ahead of the
 *     cursor's ledger (a normal 1-ledger lag is ignored).
 *  2. Splits the missing range `[cursorLedger, headLedger]` into chunks of
 *     `chunkLedgers` ledgers using `planBackfillPages` from `ledger-gap-healer`.
 *  3. Fetches the chunks in parallel (at most `concurrency` at once). Each chunk
 *     pages through Horizon with `limit` (default 200) and keeps only records
 *     whose ledger lies inside the chunk. Horizon paging tokens encode the
 *     ledger in their high bits, so a chunk starts at `ledger << 32`.
 *  4. Ingests every fetched record in ascending paging-token order through the
 *     caller's `ingest` function. The caller is expected to be idempotent per
 *     transaction (the watcher uses its existing txHash duplicate check), so
 *     re-running a heal never produces a second alert for the same transaction.
 *  5. Advances the cursor only after every chunk fetched and every record was
 *     ingested. Any error leaves the cursor where it was, so the next run retries
 *     the same range.
 *
 * This module has no Prisma or Horizon imports. The watcher wires it to the
 * database and the Horizon client, so it can be tested with in-memory fakes.
 */
import { ledgerSeqFromPagingToken } from '../../lib/cursor-recovery';
import { planBackfillPages, type LedgerRange } from '../ledger-gap-healer';

export const HEAL_DEFAULTS = {
  /** Horizon page size for each chunk request. */
  limit: 200,
  /** Ledgers per chunk. */
  chunkLedgers: 50,
  /** Chunks fetched at the same time. */
  concurrency: 4,
  /** Head-minus-cursor distance (in ledgers) that counts as a gap. */
  gapThresholdLedgers: 2,
  /** Upper bound on Horizon pages read for one chunk, so one chunk cannot run forever. */
  maxPagesPerChunk: 100,
} as const;

export interface GapHealerSource<R> {
  /** Persisted paging token for the wallet, or null when no cursor exists yet. */
  readCursor(): Promise<string | null>;
  /** Latest closed ledger on the network. */
  headLedger(): Promise<number>;
  /** One ascending page of records strictly after `cursor`. */
  fetchPage(cursor: string, limit: number): Promise<R[]>;
  pagingToken(record: R): string;
  /** Processes one record. Must be idempotent per transaction. */
  ingest(record: R): Promise<void>;
  /** Persists the cursor. Called only after a fully successful heal. */
  saveCursor(pagingToken: string): Promise<void>;
}

export interface GapHealOptions {
  limit?: number;
  chunkLedgers?: number;
  concurrency?: number;
  gapThresholdLedgers?: number;
  maxPagesPerChunk?: number;
}

export type GapHealResult =
  | { status: 'no-cursor' | 'unparseable-cursor' | 'healthy'; gap: null; ingested: 0; cursor: string | null }
  | { status: 'healed'; gap: LedgerRange; chunks: number; fetched: number; ingested: number; cursor: string };

/** Returns the missing ledger range when the head is far enough ahead of the cursor. */
export function detectGap(
  cursorPagingToken: string,
  headLedger: number,
  gapThresholdLedgers: number = HEAL_DEFAULTS.gapThresholdLedgers,
): LedgerRange | null {
  const cursorLedger = ledgerSeqFromPagingToken(cursorPagingToken);
  if (cursorLedger === null) return null;
  if (headLedger - cursorLedger < gapThresholdLedgers) return null;
  // The range starts at the cursor's own ledger. Its already-processed operations are
  // skipped by the cursor itself (Horizon returns only records after the token), so
  // unprocessed operations in that ledger are still recovered.
  return { from: cursorLedger, to: headLedger };
}

/** Paging token that sorts before every operation in `ledger` (the start of the ledger). */
export function ledgerStartToken(ledger: number): string {
  return (BigInt(ledger) << 32n).toString();
}

function comparePagingTokens(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Runs `worker` over `items` with at most `concurrency` calls in flight. Results keep input order. */
async function mapWithConcurrency<T, U>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<U>,
): Promise<U[]> {
  const results = new Array<U>(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(lanes);
  return results;
}

export async function healLedgerGap<R>(
  source: GapHealerSource<R>,
  options: GapHealOptions = {},
): Promise<GapHealResult> {
  const limit = options.limit ?? HEAL_DEFAULTS.limit;
  const chunkLedgers = options.chunkLedgers ?? HEAL_DEFAULTS.chunkLedgers;
  const concurrency = options.concurrency ?? HEAL_DEFAULTS.concurrency;
  const maxPages = options.maxPagesPerChunk ?? HEAL_DEFAULTS.maxPagesPerChunk;
  const threshold = options.gapThresholdLedgers ?? HEAL_DEFAULTS.gapThresholdLedgers;

  const cursor = await source.readCursor();
  if (cursor === null) return { status: 'no-cursor', gap: null, ingested: 0, cursor: null };
  if (ledgerSeqFromPagingToken(cursor) === null) {
    return { status: 'unparseable-cursor', gap: null, ingested: 0, cursor };
  }

  const head = await source.headLedger();
  const gap = detectGap(cursor, head, threshold);
  if (!gap) return { status: 'healthy', gap: null, ingested: 0, cursor };

  const chunks = planBackfillPages([gap], chunkLedgers);
  const fetchedPerChunk = await mapWithConcurrency(chunks, concurrency, async (chunk, index) => {
    // The first chunk starts at the persisted cursor so operations already
    // processed in the cursor's ledger are not refetched.
    const start = index === 0 ? cursor : ledgerStartToken(chunk.from);
    return fetchChunk(source, chunk, start, limit, maxPages);
  });

  const records = fetchedPerChunk.flat();
  records.sort((a, b) => comparePagingTokens(source.pagingToken(a), source.pagingToken(b)));

  let ingested = 0;
  for (const record of records) {
    await source.ingest(record);
    ingested += 1;
  }

  const cursorAfter = records.length > 0 ? source.pagingToken(records[records.length - 1]) : ledgerStartToken(head + 1);
  await source.saveCursor(cursorAfter);

  return {
    status: 'healed',
    gap,
    chunks: chunks.length,
    fetched: records.length,
    ingested,
    cursor: cursorAfter,
  };
}

/** Pages through one chunk and keeps records whose ledger lies inside it. */
async function fetchChunk<R>(
  source: GapHealerSource<R>,
  chunk: LedgerRange,
  startCursor: string,
  limit: number,
  maxPages: number,
): Promise<R[]> {
  const kept: R[] = [];
  let cursor = startCursor;
  for (let page = 0; page < maxPages; page++) {
    const batch = await source.fetchPage(cursor, limit);
    if (batch.length === 0) return kept;

    let pastChunk = false;
    for (const record of batch) {
      const ledger = ledgerSeqFromPagingToken(source.pagingToken(record));
      if (ledger === null) continue;
      if (ledger > chunk.to) {
        pastChunk = true;
        break;
      }
      if (ledger >= chunk.from) kept.push(record);
    }

    if (pastChunk || batch.length < limit) return kept;
    cursor = source.pagingToken(batch[batch.length - 1]);
  }
  throw new Error(`GapHealer: chunk ${chunk.from}-${chunk.to} exceeded ${maxPages} pages`);
}
