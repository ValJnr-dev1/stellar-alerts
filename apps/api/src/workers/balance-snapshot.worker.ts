/**
 * Balance snapshot worker (#1209). Each cycle walks active wallets in id order,
 * snapshots each at the latest closed ledger and records failures without
 * stopping the cycle. Started from server.ts only when BALANCE_SNAPSHOT_ENABLED=true.
 */
import { createLogger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { stellarNetwork } from '../config/network';
import {
  BalanceProvider,
  BalanceSnapshotStore,
  SnapshotWalletInput,
  snapshotWallet,
} from '../modules/analytics/balance-snapshot.service';
import { horizonBalanceProvider, prismaBalanceSnapshotStore } from '../modules/analytics/balance-snapshot.adapters';

const log = createLogger({ module: 'BalanceSnapshotWorker' });

export const DEFAULT_SNAPSHOT_INTERVAL_MS = 300_000;
export const DEFAULT_SNAPSHOT_BATCH_SIZE = 200;

export interface SnapshotCycleDeps {
  provider: BalanceProvider;
  store: BalanceSnapshotStore;
  listWallets(afterId: string | undefined, take: number): Promise<SnapshotWalletInput[]>;
}

export interface SnapshotCycleOptions {
  network: string;
  supportedAssets: readonly string[];
  batchSize: number;
  now?: () => Date;
}

export interface SnapshotCycleSummary {
  processed: number;
  inserted: number;
  failed: number;
}

/** One pass over every wallet. Per-wallet failures (for example a provider outage) are counted and skipped. */
export async function runBalanceSnapshotCycle(
  deps: SnapshotCycleDeps,
  options: SnapshotCycleOptions,
): Promise<SnapshotCycleSummary> {
  const summary: SnapshotCycleSummary = { processed: 0, inserted: 0, failed: 0 };
  let afterId: string | undefined;
  for (;;) {
    const batch = await deps.listWallets(afterId, options.batchSize);
    if (batch.length === 0) break;
    for (const wallet of batch) {
      summary.processed += 1;
      try {
        const result = await snapshotWallet(wallet, deps, options);
        summary.inserted += result.inserted;
      } catch (err: unknown) {
        summary.failed += 1;
        log.warn(
          { walletId: wallet.id, error: err instanceof Error ? err.message : String(err) },
          'Balance snapshot failed for wallet',
        );
      }
    }
    afterId = batch[batch.length - 1].id;
    if (batch.length < options.batchSize) break;
  }
  return summary;
}

function parseSupportedAssets(raw: string | undefined): string[] {
  const parsed = (raw ?? 'native')
    .split(',')
    .map((asset) => asset.trim())
    .filter(Boolean);
  return parsed.length > 0 ? Array.from(new Set(parsed)) : ['native'];
}

/** Starts the interval loop. Cycles never overlap; the returned function stops it. */
export function startBalanceSnapshotWorker(env: NodeJS.ProcessEnv = process.env): () => void {
  const intervalMs = Number(env.BALANCE_SNAPSHOT_INTERVAL_MS) || DEFAULT_SNAPSHOT_INTERVAL_MS;
  const batchSize = Number(env.BALANCE_SNAPSHOT_BATCH_SIZE) || DEFAULT_SNAPSHOT_BATCH_SIZE;
  const supportedAssets = parseSupportedAssets(env.BALANCE_SNAPSHOT_ASSETS);
  const deps: SnapshotCycleDeps = {
    provider: horizonBalanceProvider(),
    store: prismaBalanceSnapshotStore(),
    listWallets: (afterId, take) =>
      prisma.wallet.findMany({
        where: { deletedAt: null, ...(afterId ? { id: { gt: afterId } } : {}) },
        select: { id: true, publicKey: true },
        orderBy: { id: 'asc' },
        take,
      }),
  };
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await runBalanceSnapshotCycle(deps, {
        network: stellarNetwork.profile,
        supportedAssets,
        batchSize,
      });
      log.info(summary, 'Balance snapshot cycle complete');
    } catch (err: unknown) {
      log.error({ error: err instanceof Error ? err.message : String(err) }, 'Balance snapshot cycle failed');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  void tick();
  return () => clearInterval(timer);
}
