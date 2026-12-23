/**
 * Ledger-referenced balance snapshots (#1209).
 *
 * A snapshot records, for one wallet, network and asset, the balance observed
 * at a closed ledger. Each row is keyed by (wallet, network, asset, ledger), so
 * replaying the same observation is a no-op. Assets are never inferred from
 * payment history: an asset that is configured but not reported by the provider
 * is stored as `unavailable`, and an asset the provider reports but the service
 * does not support is stored as `unsupported`.
 */

export const SNAPSHOT_STATUS = {
  observed: 'observed',
  unavailable: 'unavailable',
  unsupported: 'unsupported',
} as const;

export type SnapshotStatus = (typeof SNAPSHOT_STATUS)[keyof typeof SNAPSHOT_STATUS];

export const NATIVE_ASSET = 'native';

export interface ProviderBalance {
  /** "native" or "CODE:ISSUER", using the same keys as SnapshotRow.asset. */
  asset: string;
  amount: string;
}

export interface ProviderAccountRead {
  /** Balances the provider reported for the account at the ledger it was read against. */
  balances: ProviderBalance[];
  /** Ledger that last modified the account, when the provider reports it. */
  lastModifiedLedger?: number;
}

/** Raised when the account changed after the ledger the snapshot is labelled with. Callers retry. */
export class SnapshotLedgerRaceError extends Error {
  constructor(publicKey: string, ledgerSequence: number, lastModifiedLedger: number) {
    super(`account ${publicKey} modified at ledger ${lastModifiedLedger}, after snapshot ledger ${ledgerSequence}`);
    this.name = 'SnapshotLedgerRaceError';
  }
}

export interface BalanceProvider {
  /** Latest closed ledger sequence the provider can serve. */
  latestClosedLedger(): Promise<number>;
  /** Account balances, read after `ledgerSequence` was observed as closed. */
  readAccount(publicKey: string): Promise<ProviderAccountRead>;
}

export interface SnapshotRow {
  walletId: string;
  network: string;
  asset: string;
  status: SnapshotStatus;
  amount: string | null;
  ledgerSequence: number;
  observedAt: Date;
}

export interface BalanceSnapshotStore {
  /** Inserts rows, skipping any whose (wallet, network, asset, ledger) already exists. Returns the number inserted. */
  insertIgnoringDuplicates(rows: SnapshotRow[]): Promise<number>;
}

export interface SnapshotWalletInput {
  id: string;
  publicKey: string;
}

export interface SnapshotOptions {
  network: string;
  /** Assets that must be recorded every cycle, including the native asset. */
  supportedAssets: readonly string[];
  now?: () => Date;
}

export interface SnapshotResult {
  walletId: string;
  ledgerSequence: number;
  inserted: number;
  rows: SnapshotRow[];
}

/** Builds snapshot rows for one wallet from a provider read. Pure: no I/O. */
export function buildSnapshotRows(
  wallet: { id: string },
  read: ProviderAccountRead,
  ledgerSequence: number,
  options: Pick<SnapshotOptions, 'network' | 'supportedAssets'> & { observedAt: Date },
): SnapshotRow[] {
  const supported = new Set(options.supportedAssets);
  const reported = new Map<string, string>();
  for (const balance of read.balances) {
    reported.set(balance.asset, balance.amount);
  }

  const rows: SnapshotRow[] = [];
  for (const asset of options.supportedAssets) {
    const amount = reported.get(asset);
    rows.push({
      walletId: wallet.id,
      network: options.network,
      asset,
      status: amount === undefined ? SNAPSHOT_STATUS.unavailable : SNAPSHOT_STATUS.observed,
      amount: amount ?? null,
      ledgerSequence,
      observedAt: options.observedAt,
    });
  }
  for (const [asset] of reported) {
    if (supported.has(asset)) continue;
    rows.push({
      walletId: wallet.id,
      network: options.network,
      asset,
      status: SNAPSHOT_STATUS.unsupported,
      amount: null,
      ledgerSequence,
      observedAt: options.observedAt,
    });
  }
  return rows;
}

/**
 * Reads one wallet at the latest closed ledger and persists it. The ledger is
 * read before the account; if the account reports a modification after that
 * ledger, the read is rejected so the caller can retry rather than store a
 * state that does not belong to the recorded ledger.
 */
export async function snapshotWallet(
  wallet: SnapshotWalletInput,
  deps: { provider: BalanceProvider; store: BalanceSnapshotStore },
  options: SnapshotOptions,
): Promise<SnapshotResult> {
  const ledgerSequence = await deps.provider.latestClosedLedger();
  const read = await deps.provider.readAccount(wallet.publicKey);
  if (read.lastModifiedLedger !== undefined && read.lastModifiedLedger > ledgerSequence) {
    throw new SnapshotLedgerRaceError(wallet.publicKey, ledgerSequence, read.lastModifiedLedger);
  }
  const observedAt = (options.now ?? (() => new Date()))();
  const rows = buildSnapshotRows({ id: wallet.id }, read, ledgerSequence, {
    network: options.network,
    supportedAssets: options.supportedAssets,
    observedAt,
  });
  const inserted = await deps.store.insertIgnoringDuplicates(rows);
  return { walletId: wallet.id, ledgerSequence, inserted, rows };
}

export interface BalanceHistoryQuery {
  walletId: string;
  workspaceId?: string;
  userId: string;
  network: string;
  from: Date;
  to: Date;
  /** Opaque cursor: the id of the last row on the previous page. */
  cursor?: string;
  limit: number;
}

export interface BalanceHistoryRow {
  id: string;
  walletId: string;
  network: string;
  asset: string;
  status: SnapshotStatus;
  amount: string | null;
  ledgerSequence: number;
  observedAt: Date;
}

export interface BalanceHistoryReader {
  /** Rows ordered by observedAt then id, restricted to the wallet owner and optional workspace. */
  findInRange(query: BalanceHistoryQuery & { take: number }): Promise<BalanceHistoryRow[]>;
}

export const MAX_HISTORY_PAGE_SIZE = 500;

export interface BalanceHistoryItem extends Omit<BalanceHistoryRow, 'observedAt'> {
  observedAt: string;
}

export interface BalanceHistoryPage {
  items: BalanceHistoryItem[];
  nextCursor: string | null;
}

/** Paginated, time-bounded balance history. Missing or unsupported assets stay visible with their status. */
export async function queryBalanceHistory(
  reader: BalanceHistoryReader,
  query: BalanceHistoryQuery,
): Promise<BalanceHistoryPage> {
  const limit = Math.min(Math.max(1, query.limit), MAX_HISTORY_PAGE_SIZE);
  const rows = await reader.findInRange({ ...query, limit, take: limit + 1 });
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    items: page.map((row) => ({ ...row, observedAt: row.observedAt.toISOString() })),
    nextCursor: hasMore ? page[page.length - 1].id : null,
  };
}
