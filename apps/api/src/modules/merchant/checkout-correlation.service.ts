import { Prisma } from '../../../generated/prisma/client';
import { classifySettlement } from './settlement-anomaly.service';

export async function allocateMemo(tx: Prisma.TransactionClient) {
  const [row] = await tx.$queryRaw<Array<{ memo: bigint }>>`SELECT nextval('"MerchantMemoId"') AS memo`;
  return row.memo.toString();
}

export function normalizeInvoiceMemo(memo: string) {
  return memo.normalize('NFC').trim();
}

interface IncomingSettlement {
  pagingToken: string;
  walletId: string;
  asset: string;
  assetIssuer: string | null;
  amount: string;
  memo: string;
  memoType: string;
  receivedAt: Date;
}

export async function reconcileSettlement(tx: Prisma.TransactionClient, payment: IncomingSettlement) {
  if (payment.memoType !== 'id' && payment.memoType !== 'text') return null;
  const kind = payment.memoType === 'id' ? 'checkout' : 'invoice';
  const memo = kind === 'checkout' ? payment.memo : normalizeInvoiceMemo(payment.memo);
  const intent = await tx.expectedSettlement.findUnique({
    where: { walletId_kind_memo_asset_issuer: {
      walletId: payment.walletId, kind, memo, asset: payment.asset, issuer: payment.assetIssuer ?? '',
    } },
    include: { wallet: { select: { workspaceId: true, deletedAt: true } } },
  });
  if (!intent || intent.wallet.deletedAt || intent.wallet.workspaceId !== intent.workspaceId
      || payment.receivedAt < intent.createdAt || (kind === 'invoice' && intent.status === 'paid')) return null;

  // Horizon may replay operations or include multiple transfers in one transaction.
  const claim = await tx.settlementOperation.createMany({
    data: [{ walletId: payment.walletId, pagingToken: payment.pagingToken }],
    skipDuplicates: true,
  });
  if (!claim.count) return null;

  const result = classifySettlement(
    intent.amount, intent.received, new Prisma.Decimal(payment.amount), intent.tolerance,
    intent.status === 'paid', kind === 'checkout' && payment.receivedAt >= intent.expiresAt,
  );
  if (kind === 'checkout' && result.code) {
    await tx.settlementDiscrepancy.create({
      data: { settlementId: intent.id, pagingToken: payment.pagingToken, code: result.code, delta: result.delta, receivedAt: payment.receivedAt },
    });
  }
  if (result.total.equals(intent.received)) {
    return result.code === 'DUPLICATE_MEMO' ? {
      type: 'checkout.anomaly' as const, settlementId: intent.id, workspaceId: intent.workspaceId,
      anomaly: result.code, priority: 'high',
    } : null;
  }

  await tx.expectedSettlement.update({
    where: { id: intent.id },
    data: { received: result.total, status: result.paid ? 'paid' : 'partial' },
  });
  if (!result.paid) return null;
  return {
    type: kind === 'checkout' ? 'checkout.completed' as const : 'invoice.paid' as const,
    settlementId: intent.id,
    workspaceId: intent.workspaceId,
  };
}
