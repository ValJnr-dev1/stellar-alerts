import { Decimal } from '@prisma/client/runtime/client';
import type { DepartmentAssetTotal, DepartmentDigest, DepartmentPeriod } from '@stellar-alerts/shared';
import { getReadClient } from '../../lib/prisma';
import { ValidationError } from '../../lib/errors';

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEPARTMENT_PERIODS: Record<DepartmentPeriod, number> = {
  '24h': DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS,
};
// PostgreSQL Decimal is numeric(65,30). Leave headroom for sums across wallets
// without changing Decimal's global precision for other application code.
const ExactDecimal = Decimal.clone({ precision: 100 });

export function departmentDayWindow(day: string): { start: Date; end: Date } {
  const start = new Date(`${day}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(start.getTime()) || start.toISOString().slice(0, 10) !== day) {
    throw new ValidationError('day must be a valid UTC date (YYYY-MM-DD).');
  }
  return { start, end: new Date(start.getTime() + DAY_MS) };
}

export class DepartmentDigestService {
  async build(workspaceId: string, period: DepartmentPeriod = '24h', now = new Date()): Promise<DepartmentDigest> {
    const duration = DEPARTMENT_PERIODS[period];
    if (!duration) throw new ValidationError('period must be 24h, 7d, or 30d.');
    return this.aggregate(workspaceId, new Date(now.getTime() - duration), now);
  }

  async buildDaily(workspaceId: string, day: string): Promise<DepartmentDigest> {
    const { start, end } = departmentDayWindow(day);
    return this.aggregate(workspaceId, start, end);
  }

  private async aggregate(workspaceId: string, start: Date, end: Date): Promise<DepartmentDigest> {
    if (!workspaceId.trim()) throw new ValidationError('A workspace is required.');
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) {
      throw new ValidationError('Invalid digest window.');
    }
    const db = getReadClient();
    const wallets = await db.wallet.findMany({
      where: { workspaceId, deletedAt: null },
      select: { id: true, tags: true },
    });
    const tagsByWallet = new Map(wallets.map(wallet => [wallet.id, [...new Set(wallet.tags.filter(tag => tag.trim()))]]));
    // Sum in PostgreSQL first: memory grows with wallet/asset groups, not payments.
    // Repeat the tenant predicate so a wallet moved since the first query cannot leak.
    const groups = wallets.length === 0 ? [] : await db.payment.groupBy({
      by: ['walletId', 'asset', 'assetIssuer'],
      where: {
        walletId: { in: wallets.map(wallet => wallet.id) },
        wallet: { workspaceId, deletedAt: null },
        receivedAt: { gte: start, lt: end },
      },
      _sum: { amount: true },
      _count: { _all: true },
    });
    const assets = new Map<string, DepartmentAssetTotal>();
    const departments = new Map<string, DepartmentAssetTotal & { tag: string | null }>();
    let paymentCount = 0;
    for (const group of groups) {
      const tags = tagsByWallet.get(group.walletId);
      if (!tags) continue;
      const volume = group._sum.amount?.toFixed() ?? '0';
      const count = group._count._all;
      paymentCount += count;
      const assetKey = JSON.stringify([group.asset, group.assetIssuer]);
      const total = assets.get(assetKey) ?? { asset: group.asset, assetIssuer: group.assetIssuer, paymentCount: 0, grossVolume: '0' };
      total.paymentCount += count;
      total.grossVolume = new ExactDecimal(total.grossVolume).plus(volume).toFixed();
      assets.set(assetKey, total);
      for (const tag of tags.length ? tags : [null]) {
        const key = JSON.stringify([tag, group.asset, group.assetIssuer]);
        const entry = departments.get(key) ?? { tag, asset: group.asset, assetIssuer: group.assetIssuer, paymentCount: 0, grossVolume: '0' };
        entry.paymentCount += count;
        entry.grossVolume = new ExactDecimal(entry.grossVolume).plus(volume).toFixed();
        departments.set(key, entry);
      }
    }
    const compareAssets = (a: DepartmentAssetTotal, b: DepartmentAssetTotal) =>
      a.asset.localeCompare(b.asset) || (a.assetIssuer ?? '').localeCompare(b.assetIssuer ?? '');
    return {
      workspaceId, windowStart: start.toISOString(), windowEnd: end.toISOString(), paymentCount,
      assets: [...assets.values()].sort(compareAssets),
      departments: [...departments.values()].sort((a, b) => (a.tag ?? '').localeCompare(b.tag ?? '') || compareAssets(a, b)),
    };
  }
}

export const departmentDigestService = new DepartmentDigestService();
