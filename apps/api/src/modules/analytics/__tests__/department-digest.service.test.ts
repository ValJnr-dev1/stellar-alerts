import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Decimal } from '@prisma/client/runtime/client';

const db = vi.hoisted(() => ({ wallet: { findMany: vi.fn() }, payment: { groupBy: vi.fn() } }));
vi.mock('../../../lib/prisma', () => ({ getReadClient: () => db }));
import { DepartmentDigestService } from '../department-digest.service';

const service = new DepartmentDigestService();
const now = new Date('2026-12-20T12:00:00Z');
const group = (walletId: string, amount: string, asset = 'USDC', assetIssuer: string | null = 'issuer-a', count = 1) =>
  ({ walletId, asset, assetIssuer, _sum: { amount: new Decimal(amount) }, _count: { _all: count } });

beforeEach(() => { vi.clearAllMocks(); db.wallet.findMany.mockResolvedValue([]); db.payment.groupBy.mockResolvedValue([]); });

describe('DepartmentDigestService', () => {
  it('sums decimal strings exactly across wallets, keeps issuers/assets separate and avoids multi-tag double counting', async () => {
    db.wallet.findMany.mockResolvedValue([{ id: 'a', tags: ['POS', 'POS', 'Retail'] }, { id: 'b', tags: ['POS'] }, { id: 'c', tags: [] }]);
    db.payment.groupBy.mockResolvedValue([
      group('a', '9007199254740993.1234567'), group('b', '0.0000001'),
      group('a', '0.1', 'EURC'), group('b', '0.2', 'EURC'),
      group('c', '7', 'XLM', null, 2), group('b', '3', 'USDC', 'issuer-b'),
    ]);
    const digest = await service.build('workspace-a', '24h', now);
    expect(digest.assets.find(row => row.asset === 'USDC' && row.assetIssuer === 'issuer-a')?.grossVolume).toBe('9007199254740993.1234568');
    expect(digest.assets.find(row => row.asset === 'EURC')?.grossVolume).toBe('0.3');
    expect(digest.assets).toHaveLength(4);
    expect(digest.departments.find(row => row.tag === 'POS' && row.asset === 'USDC' && row.assetIssuer === 'issuer-a')?.paymentCount).toBe(2);
    expect(digest.departments.find(row => row.tag === null)?.grossVolume).toBe('7');
    expect(digest.paymentCount).toBe(7);
    expect(db.payment.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: { walletId: { in: ['a', 'b', 'c'] }, wallet: { workspaceId: 'workspace-a', deletedAt: null }, receivedAt: { gte: new Date('2026-12-19T12:00:00Z'), lt: now } },
    }));
  });

  it('scopes both database reads to the requested workspace and excludes other-tenant payments', async () => {
    const wallets = [{ id: 'a', tags: ['Store'], workspaceId: 'workspace-a', deletedAt: null }, { id: 'b', tags: ['Store'], workspaceId: 'workspace-b', deletedAt: null }];
    db.wallet.findMany.mockImplementation(({ where }) => wallets.filter(w => w.workspaceId === where.workspaceId && w.deletedAt === where.deletedAt));
    db.payment.groupBy.mockImplementation(({ where }) => [group('a', '1.25'), group('b', '999')].filter(p =>
      where.walletId.in.includes(p.walletId) && wallets.some(w => w.id === p.walletId && w.workspaceId === where.wallet.workspaceId)));
    const digest = await service.build('workspace-a', '24h', now);
    expect(db.wallet.findMany).toHaveBeenCalledWith({ where: { workspaceId: 'workspace-a', deletedAt: null }, select: { id: true, tags: true } });
    expect(digest.assets[0].grossVolume).toBe('1.25');
    expect(digest.paymentCount).toBe(1);
  });

  it.each([['24h', 1], ['7d', 7], ['30d', 30]] as const)('uses a bounded, half-open %s window', async (period, days) => {
    const digest = await service.build('workspace-a', period, now);
    expect(Date.parse(digest.windowEnd) - Date.parse(digest.windowStart)).toBe(days * 86400000);
    expect(digest.departments).toEqual([]);
    expect(db.payment.groupBy).not.toHaveBeenCalled();
  });

  it('builds a UTC daily window across a year boundary', async () => {
    const digest = await service.buildDaily('workspace-a', '2025-12-31');
    expect(digest.windowStart).toBe('2025-12-31T00:00:00.000Z');
    expect(digest.windowEnd).toBe('2026-01-01T00:00:00.000Z');
  });

  it.each(['2026-02-30', 'not-a-date', '2026-1-1'])('rejects invalid daily date %s before querying', async day => {
    await expect(service.buildDaily('workspace-a', day)).rejects.toThrow('valid UTC date');
    expect(db.wallet.findMany).not.toHaveBeenCalled();
  });

  it('fails closed for missing workspace identity', async () => {
    await expect(service.build('', '24h', now)).rejects.toThrow('workspace');
    expect(db.wallet.findMany).not.toHaveBeenCalled();
  });
});
