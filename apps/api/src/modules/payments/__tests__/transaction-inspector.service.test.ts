import { beforeEach, describe, expect, it, vi } from 'vitest';

const { workspaceFindMany, paymentFindFirst, dispatchFindMany, alertRuleFindMany, txCall, opsCall } = vi.hoisted(() => ({
  workspaceFindMany: vi.fn(),
  paymentFindFirst: vi.fn(),
  dispatchFindMany: vi.fn(),
  alertRuleFindMany: vi.fn(),
  txCall: vi.fn(),
  opsCall: vi.fn(),
}));

vi.mock('../../../lib/prisma', () => ({
  prisma: {
    workspace: { findMany: workspaceFindMany },
    alertRuleDispatchLog: { findMany: dispatchFindMany },
    alertRule: { findMany: alertRuleFindMany },
  },
  prismaRead: { payment: { findFirst: paymentFindFirst } },
}));

vi.mock('../../../lib/stellar', () => ({
  stellar: {
    server: {
      transactions: () => ({ transaction: () => ({ call: txCall }) }),
      operations: () => ({ forTransaction: () => ({ order: () => ({ limit: () => ({ call: opsCall }) }) }) }),
    },
  },
}));

import { TransactionInspectorService } from '../transaction-inspector.service';

describe('TransactionInspectorService', () => {
  let service: TransactionInspectorService;

  beforeEach(() => {
    service = new TransactionInspectorService();
    vi.clearAllMocks();
    workspaceFindMany.mockResolvedValue([{ id: 'workspace-a', subscriptions: [{ publicKey: 'GWORKSPACE' }] }]);
    paymentFindFirst.mockResolvedValue({
      id: 'payment-1', txHash: 'a'.repeat(64), fromAddress: 'GSENDER', amount: { toString: () => '5' },
      asset: 'XLM', assetIssuer: null, receivedAt: new Date('2026-12-20T12:00:00Z'),
      wallet: { publicKey: 'GWORKSPACE' },
    });
    dispatchFindMany.mockResolvedValue([{ matchedRuleIds: ['rule-1'] }]);
    alertRuleFindMany.mockResolvedValue([{ id: 'rule-1', name: 'Large payment' }]);
    txCall.mockResolvedValue({ ledger: 900, created_at: '2026-12-20T11:59:00Z', source_account: 'GTX_SOURCE', fee_account: 'GFEE_PAYER', fee_charged: '200' });
    opsCall.mockResolvedValue({ records: [
      { operation_index: 1, type: 'manage_data_future', source_account: 'GSECOND', custom_value: 'retained', _links: { self: { href: 'https://private-link.invalid' } } },
      { operation_index: 0, type: 'payment', source_account: 'GOP_SOURCE', from: 'GOP_SOURCE', to: 'GWORKSPACE', amount: '5', asset_type: 'native' },
    ] });
  });

  it('returns stable multi-operation details with fee-bump payer and keeps unknown raw fields', async () => {
    const detail = await service.getTransactionDetail('user-1', 'a'.repeat(64), 'workspace-a');
    expect(workspaceFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { ownerId: 'user-1', id: 'workspace-a' } }));
    expect(paymentFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { txHash: 'a'.repeat(64), wallet: { userId: 'user-1', publicKey: { in: ['GWORKSPACE'] } } },
    }));
    expect(detail).toMatchObject({ sourceAccount: 'GTX_SOURCE', feePayer: 'GFEE_PAYER', ledger: 900, operationCount: 2 });
    expect(detail.operations.map((operation) => operation.operationIndex)).toEqual([0, 1]);
    expect(detail.operations[1].type).toBe('manage_data_future');
    expect(detail.operations[1].rawMetadata).toMatchObject({ custom_value: 'retained' });
    expect(detail.operations[1].rawMetadata).not.toHaveProperty('_links');
    expect(detail.alerts).toEqual([{ id: 'rule-1', name: 'Large payment', href: '/settings?alertRuleId=rule-1' }]);
  });

  it('does not query payments when the requested workspace is not owned by the user', async () => {
    workspaceFindMany.mockResolvedValueOnce([]);
    await expect(service.getTransactionDetail('user-1', 'a'.repeat(64), 'workspace-other')).rejects.toThrow('Transaction not found');
    expect(paymentFindFirst).not.toHaveBeenCalled();
    expect(txCall).not.toHaveBeenCalled();
  });

  it('uses locally indexed payment details when Horizon metadata is missing', async () => {
    txCall.mockRejectedValueOnce(new Error('Horizon unavailable'));
    opsCall.mockRejectedValueOnce(new Error('Horizon unavailable'));
    const detail = await service.getTransactionDetail('user-1', 'a'.repeat(64), 'workspace-a');
    expect(detail.sourceAccount).toBeNull();
    expect(detail.feePayer).toBeNull();
    expect(detail.operations).toHaveLength(1);
    expect(detail.operations[0]).toMatchObject({ type: 'payment', sourceAccount: 'GSENDER', amount: '5' });
  });

  it('hides records that are not linked to an address subscribed by the workspace', async () => {
    paymentFindFirst.mockResolvedValueOnce(null);
    await expect(service.getTransactionDetail('user-1', 'b'.repeat(64), 'workspace-a')).rejects.toThrow('Transaction not found');
  });
});
