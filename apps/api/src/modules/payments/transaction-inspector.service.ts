import { prisma, prismaRead } from '../../lib/prisma';
import { stellar } from '../../lib/stellar';
import { NotFoundError } from '../../lib/errors';

type HorizonRecord = Record<string, unknown>;

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function normalizeOperation(record: HorizonRecord, fallbackIndex: number) {
  const operationIndex = Number(record.operation_index);
  const rawMetadata = Object.fromEntries(Object.entries(record).filter(([key]) => key !== '_links'));
  return {
    operationIndex: Number.isInteger(operationIndex) && operationIndex >= 0 ? operationIndex : fallbackIndex,
    type: stringOrNull(record.type) ?? 'unknown',
    sourceAccount: stringOrNull(record.source_account),
    from: stringOrNull(record.from) ?? stringOrNull(record.funder),
    to: stringOrNull(record.to) ?? stringOrNull(record.account),
    amount: stringOrNull(record.amount) ?? stringOrNull(record.starting_balance) ?? stringOrNull(record.source_amount) ?? stringOrNull(record.destination_amount),
    assetCode: stringOrNull(record.asset_code) ?? stringOrNull(record.source_asset_code) ?? stringOrNull(record.destination_asset_code) ?? (record.asset_type === 'native' ? 'XLM' : null),
    assetIssuer: stringOrNull(record.asset_issuer) ?? stringOrNull(record.source_asset_issuer) ?? stringOrNull(record.destination_asset_issuer),
    rawMetadata,
  };
}

export class TransactionInspectorService {
  async getTransactionDetail(userId: string, txHash: string, workspaceId?: string) {
    const workspaces = await prisma.workspace.findMany({
      where: { ownerId: userId, ...(workspaceId ? { id: workspaceId } : {}) },
      orderBy: { createdAt: 'asc' },
      select: { id: true, subscriptions: { select: { publicKey: true } } },
    });
    const visibleKeys = [...new Set(workspaces.flatMap((workspace) => workspace.subscriptions.map((item) => item.publicKey)))];
    if (workspaces.length === 0 || visibleKeys.length === 0) throw new NotFoundError('Transaction not found');

    const payment = await prismaRead.payment.findFirst({
      where: { txHash, wallet: { userId, publicKey: { in: visibleKeys } } },
      select: {
        id: true, txHash: true, fromAddress: true, amount: true, asset: true, assetIssuer: true,
        receivedAt: true, wallet: { select: { publicKey: true } },
      },
    });
    if (!payment) throw new NotFoundError('Transaction not found');

    const authorizedWorkspace = workspaces.find((workspace) =>
      workspace.subscriptions.some((item) => item.publicKey === payment.wallet.publicKey),
    );
    if (!authorizedWorkspace) throw new NotFoundError('Transaction not found');

    const [dispatchLogs, horizonTransaction, horizonOperations] = await Promise.all([
      prisma.alertRuleDispatchLog.findMany({ where: { paymentId: payment.id } }),
      stellar.server.transactions().transaction(txHash).call().catch(() => null),
      stellar.server.operations().forTransaction(txHash).order('asc').limit(200).call().catch(() => ({ records: [] })),
    ]);
    const operations = (horizonOperations.records as HorizonRecord[])
      .map((record, index) => normalizeOperation(record, index))
      .sort((left, right) => left.operationIndex - right.operationIndex);

    if (operations.length === 0) {
      operations.push({
        operationIndex: 0, type: 'payment', sourceAccount: payment.fromAddress,
        from: payment.fromAddress, to: payment.wallet.publicKey, amount: payment.amount.toString(),
        assetCode: payment.asset, assetIssuer: payment.assetIssuer,
        rawMetadata: { type: 'payment', txHash: payment.txHash, indexedLocally: true, detail: 'Full Horizon operation metadata is unavailable.' },
      });
    }

    const matchedRuleIds = [...new Set(dispatchLogs.flatMap((log) =>
      Array.isArray(log.matchedRuleIds) ? log.matchedRuleIds.filter((id): id is string => typeof id === 'string') : [],
    ))];
    const alertRules = matchedRuleIds.length
      ? await prisma.alertRule.findMany({ where: { id: { in: matchedRuleIds }, userId }, select: { id: true, name: true } })
      : [];

    return {
      workspaceId: authorizedWorkspace.id,
      txHash: payment.txHash,
      ledger: typeof horizonTransaction?.ledger === 'number' ? horizonTransaction.ledger : null,
      closeTime: stringOrNull(horizonTransaction?.created_at) ?? payment.receivedAt.toISOString(),
      sourceAccount: stringOrNull(horizonTransaction?.source_account),
      feePayer: stringOrNull(horizonTransaction?.fee_account),
      feeCharged: stringOrNull(horizonTransaction?.fee_charged),
      operationCount: operations.length,
      operations,
      alerts: alertRules.map((rule) => ({ id: rule.id, name: rule.name, href: `/settings?alertRuleId=${encodeURIComponent(rule.id)}` })),
      payment: {
        amount: payment.amount.toString(), asset: payment.asset, assetIssuer: payment.assetIssuer,
        fromAddress: payment.fromAddress, toAddress: payment.wallet.publicKey,
      },
    };
  }
}

export const transactionInspectorService = new TransactionInspectorService();
