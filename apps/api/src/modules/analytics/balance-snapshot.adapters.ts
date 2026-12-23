/**
 * Concrete providers and stores for balance snapshots (#1209). The service in
 * balance-snapshot.service.ts stays free of I/O; this file binds it to Horizon
 * (through the shared pool, so provider exclusion from #1213 applies) and Prisma.
 */
import { horizonPool, HorizonPool } from '../../lib/horizon-pool';
import { prisma } from '../../lib/prisma';
import {
  BalanceHistoryQuery,
  BalanceHistoryReader,
  BalanceHistoryRow,
  BalanceProvider,
  BalanceSnapshotStore,
  NATIVE_ASSET,
  ProviderAccountRead,
  SnapshotRow,
} from './balance-snapshot.service';

interface HorizonBalanceLike {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
}

/** Reads the latest closed ledger and account balances through the active Horizon provider. */
export function horizonBalanceProvider(pool: HorizonPool = horizonPool): BalanceProvider {
  return {
    async latestClosedLedger() {
      const response = await pool.getActiveServer().ledgers().order('desc').limit(1).call();
      const sequence = response.records?.[0]?.sequence;
      if (!sequence) throw new Error('Horizon returned no closed ledger');
      return Number(sequence);
    },
    async readAccount(publicKey: string): Promise<ProviderAccountRead> {
      const account = await pool.getActiveServer().accounts().accountId(publicKey).call();
      const balances = (account.balances as HorizonBalanceLike[]).map((balance) => ({
        asset: balance.asset_type === 'native'
          ? NATIVE_ASSET
          : `${balance.asset_code ?? ''}:${balance.asset_issuer ?? ''}`,
        amount: balance.balance,
      }));
      const lastModified = (account as unknown as { last_modified_ledger?: number }).last_modified_ledger;
      return { balances, lastModifiedLedger: typeof lastModified === 'number' ? lastModified : undefined };
    },
  };
}

/** Idempotent insert: the (walletId, network, asset, ledgerSequence) unique key turns duplicate deliveries into no-ops. */
export function prismaBalanceSnapshotStore(): BalanceSnapshotStore {
  return {
    async insertIgnoringDuplicates(rows: SnapshotRow[]) {
      if (rows.length === 0) return 0;
      const result = await prisma.balanceSnapshot.createMany({
        data: rows.map((row) => ({ ...row })),
        skipDuplicates: true,
      });
      return result.count;
    },
  };
}

/** Workspace- and owner-scoped, time-bounded history. The wallet relation carries the authorisation filter. */
export function prismaBalanceHistoryReader(): BalanceHistoryReader {
  return {
    async findInRange(query: BalanceHistoryQuery & { take: number }): Promise<BalanceHistoryRow[]> {
      return prisma.balanceSnapshot.findMany({
        where: {
          walletId: query.walletId,
          network: query.network,
          observedAt: { gte: query.from, lte: query.to },
          wallet: {
            userId: query.userId,
            deletedAt: null,
            ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
          },
        },
        orderBy: [{ observedAt: 'asc' }, { id: 'asc' }],
        take: query.take,
        ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
        select: {
          id: true,
          walletId: true,
          network: true,
          asset: true,
          status: true,
          amount: true,
          ledgerSequence: true,
          observedAt: true,
        },
      }) as Promise<BalanceHistoryRow[]>;
    },
  };
}
