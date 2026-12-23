import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../../../generated/prisma/client';
import { allocateMemo, reconcileSettlement } from '../checkout-correlation.service';

const decimal = (value: string) => new Prisma.Decimal(value);

function setup() {
  let sequence = 0n;
  const records = new Map<string, ReturnType<typeof intent>>();
  const operations = new Set<string>();
  const tx = {
    $queryRaw: vi.fn(async () => [{ memo: ++sequence }]),
    expectedSettlement: {
      findUnique: vi.fn(async ({ where }) => {
        const key = where.walletId_kind_memo_asset_issuer;
        return records.get([key.kind, key.memo, key.asset, key.issuer].join(':'));
      }),
      update: vi.fn(async ({ where, data }) => Object.assign(records.get(where.id)!, data)),
    },
    settlementOperation: { createMany: vi.fn(async ({ data }) => {
      const token = data[0].pagingToken;
      if (operations.has(token)) return { count: 0 };
      operations.add(token);
      return { count: 1 };
    }) },
    settlementDiscrepancy: { create: vi.fn() },
  };
  return { tx: tx as unknown as Prisma.TransactionClient, records };
}

function intent(id: string) {
  return {
    id, workspaceId: 'workspace', amount: decimal('25'), received: decimal('0'),
    tolerance: decimal('0'), status: 'pending', createdAt: new Date(0), expiresAt: new Date(10_000),
    wallet: { workspaceId: 'workspace', deletedAt: null },
  };
}

const payment = {
  walletId: 'wallet', asset: 'USDC', assetIssuer: 'issuer', amount: '25',
  receivedAt: new Date(5000), memoType: 'id',
};

describe('checkout and invoice reconciliation', () => {
  it('correlates twenty concurrent identical orders by their allocated memos', async () => {
    const { tx, records } = setup();
    const memos = await Promise.all(Array.from({ length: 20 }, () => allocateMemo(tx)));
    expect(new Set(memos).size).toBe(20);
    memos.forEach((memo) => {
      const key = `checkout:${memo}:USDC:issuer`;
      records.set(key, intent(key));
    });
    const events = await Promise.all([...memos].reverse().map((memo) =>
      reconcileSettlement(tx, { ...payment, memo, pagingToken: memo })));
    expect(events.map((event) => event?.settlementId)).toEqual([...memos].reverse().map((memo) => `checkout:${memo}:USDC:issuer`));
    expect(events.every((event) => event?.type === 'checkout.completed')).toBe(true);
  });

  it('matches invoices by normalized memo and issuer, rejects replays and accumulates top-ups', async () => {
    const { tx, records } = setup();
    const key = 'invoice:café:USDC:issuer';
    const row = intent(key);
    records.set(key, row);
    const part = { ...payment, memo: ' cafe\u0301 ', memoType: 'text', pagingToken: '1', amount: '12.0000001' };
    expect(await reconcileSettlement(tx, { ...part, assetIssuer: 'different' })).toBeNull();
    expect(row.status).toBe('pending');
    expect(await reconcileSettlement(tx, part)).toBeNull();
    expect(row.status).toBe('partial');
    expect(await reconcileSettlement(tx, part)).toBeNull();
    expect(row.received.toString()).toBe('12.0000001');
    expect(await reconcileSettlement(tx, { ...part, pagingToken: '2', amount: '12.9999999' }))
      .toMatchObject({ type: 'invoice.paid', settlementId: key });
    expect(row.received.toString()).toBe('25');
  });

  it('marks a single exact invoice payment as paid', async () => {
    const { tx, records } = setup();
    const key = 'invoice:full:USDC:issuer';
    records.set(key, intent(key));
    expect(await reconcileSettlement(tx, { ...payment, memo: 'full', memoType: 'text', pagingToken: '1' }))
      .toMatchObject({ type: 'invoice.paid', settlementId: key });
  });
});
