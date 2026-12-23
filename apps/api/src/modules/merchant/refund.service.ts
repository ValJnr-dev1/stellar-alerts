import * as crypto from 'crypto';
import { MerchantCheckoutStatus, Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { createLogger } from '../../lib/logger';
import { NotFoundError, ValidationError } from '../../lib/errors';

const log = createLogger({ module: 'MerchantRefundService' });

const ZERO = new Prisma.Decimal(0);
const STELLAR_MEMO_MAX_BYTES = 28;

export interface CreateCheckoutInput {
  workspaceId?: string | null;
  merchantUserId: string;
  externalOrderId?: string | null;
  customerWallet: string;
  merchantWallet: string;
  asset: string;
  assetIssuer?: string | null;
  originalAmount: string | number | Prisma.Decimal;
  referenceMemo?: string | null;
  metadata?: Record<string, unknown>;
}

export interface OutboundRefundInput {
  merchantUserId: string;
  workspaceId?: string | null;
  txHash: string;
  destinationWallet: string;
  amount: string | number | Prisma.Decimal;
  asset: string;
  assetIssuer?: string | null;
  refundMemo?: string | null;
  checkoutId?: string | null;
  refundedAt?: Date;
}

export interface RefundCorrelationResult {
  matched: boolean;
  correlationMethod: 'memo_tag' | 'counterparty_amount' | 'manual' | 'unmatched';
  checkoutId: string | null;
  checkoutStatus: MerchantCheckoutStatus | null;
  refund: Awaited<ReturnType<typeof prisma.merchantRefund.create>> | null;
  doubleRefundAlert: Awaited<ReturnType<typeof prisma.merchantRefundAlert.create>> | null;
  netSettledAmount: string | null;
  cumulativeRefunded: string | null;
  emittedEvent: string;
}

function toDecimal(value: string | number | Prisma.Decimal, label: string): Prisma.Decimal {
  try {
    const dec = value instanceof Prisma.Decimal ? value : new Prisma.Decimal(value);
    if (!dec.isFinite()) throw new ValidationError(`${label} must be a finite decimal number`);
    return dec;
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError(`${label} must be a valid decimal number`);
  }
}

/**
 * Generates a deterministic, Stellar-safe (<=28 byte text memo) refund reference tag
 * tied to an original checkout invoice ID.
 */
export function generateRefundMemo(checkoutId: string, sequence?: number): string {
  const digest = crypto
    .createHash('sha256')
    .update(`stellar-alerts:refund:${checkoutId}`)
    .digest('hex')
    .slice(0, 12)
    .toUpperCase();

  const suffix = sequence !== undefined && sequence > 0 ? `-${sequence}` : '';
  const memo = `RFD-${digest}${suffix}`;
  return memo.slice(0, STELLAR_MEMO_MAX_BYTES);
}

/**
 * Returns the base refund memo prefix shared across all partial refunds for a checkout.
 */
export function getRefundMemoPrefix(checkoutId: string): string {
  return generateRefundMemo(checkoutId);
}

/**
 * Checks whether a Stellar memo matches a generated refund tag format.
 */
export function isRefundMemoTag(memo: string | null | undefined): boolean {
  if (!memo) return false;
  return /^RFD-[A-F0-9]{12}(-\d+)?$/i.test(memo.trim());
}

/**
 * Computes updated refund status and net settled total using high-precision Decimal math.
 */
export function calculateRefundTotals(
  settledAmount: Prisma.Decimal,
  previouslyRefunded: Prisma.Decimal,
  newRefundAmount: Prisma.Decimal
): {
  cumulativeRefunded: Prisma.Decimal;
  netSettledAmount: Prisma.Decimal;
  isPartial: boolean;
  exceedsOriginal: boolean;
  overpaymentAmount: Prisma.Decimal;
  nextStatus: MerchantCheckoutStatus;
} {
  const cumulativeRefunded = previouslyRefunded.add(newRefundAmount);
  const netSettledAmount = settledAmount.sub(cumulativeRefunded);
  const exceedsOriginal = cumulativeRefunded.gt(settledAmount);
  const overpaymentAmount = exceedsOriginal ? cumulativeRefunded.sub(settledAmount) : ZERO;
  const isPartial = cumulativeRefunded.lt(settledAmount);
  const nextStatus: MerchantCheckoutStatus = isPartial
    ? MerchantCheckoutStatus.PARTIALLY_REFUNDED
    : MerchantCheckoutStatus.REFUNDED;

  return {
    cumulativeRefunded,
    netSettledAmount,
    isPartial,
    exceedsOriginal,
    overpaymentAmount,
    nextStatus,
  };
}

export class MerchantRefundService {
  /**
   * Creates a merchant checkout invoice with a deterministic reference memo if omitted.
   */
  async createCheckout(input: CreateCheckoutInput) {
    const originalAmount = toDecimal(input.originalAmount, 'originalAmount');
    if (originalAmount.lte(ZERO)) {
      throw new ValidationError('originalAmount must be greater than zero');
    }

    const created = await prisma.merchantCheckout.create({
      data: {
        workspaceId: input.workspaceId ?? null,
        merchantUserId: input.merchantUserId,
        externalOrderId: input.externalOrderId ?? null,
        customerWallet: input.customerWallet,
        merchantWallet: input.merchantWallet,
        asset: input.asset.trim().toUpperCase(),
        assetIssuer: input.assetIssuer ?? null,
        originalAmount,
        settledAmount: ZERO,
        refundedAmount: ZERO,
        netSettledAmount: ZERO,
        referenceMemo: input.referenceMemo ?? null,
        status: MerchantCheckoutStatus.PENDING,
        metadata: (input.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });

    if (!created.referenceMemo) {
      return prisma.merchantCheckout.update({
        where: { id: created.id },
        data: { referenceMemo: generateRefundMemo(created.id) },
      });
    }

    return created;
  }

  /**
   * Marks a checkout invoice as settled after customer payment confirmation.
   */
  async markCheckoutSettled(params: {
    checkoutId: string;
    merchantUserId: string;
    settlementTxHash: string;
    settledAmount?: string | number | Prisma.Decimal;
    settledAt?: Date;
  }) {
    const checkout = await prisma.merchantCheckout.findFirst({
      where: { id: params.checkoutId, merchantUserId: params.merchantUserId },
    });
    if (!checkout) {
      throw new NotFoundError('Merchant checkout invoice not found');
    }

    const settledAmount =
      params.settledAmount !== undefined
        ? toDecimal(params.settledAmount, 'settledAmount')
        : checkout.originalAmount;

    if (settledAmount.lte(ZERO)) {
      throw new ValidationError('settledAmount must be greater than zero');
    }

    return prisma.merchantCheckout.update({
      where: { id: checkout.id },
      data: {
        settlementTxHash: params.settlementTxHash,
        settledAmount,
        netSettledAmount: settledAmount.sub(checkout.refundedAmount),
        status: MerchantCheckoutStatus.SETTLED,
        settledAt: params.settledAt ?? new Date(),
      },
    });
  }

  /**
   * Generates the next deterministic refund reference memo for a settled checkout.
   */
  async getRefundReferenceForCheckout(merchantUserId: string, checkoutId: string) {
    const checkout = await prisma.merchantCheckout.findFirst({
      where: { id: checkoutId, merchantUserId },
      include: { refunds: { select: { id: true } } },
    });
    if (!checkout) {
      throw new NotFoundError('Merchant checkout invoice not found');
    }

    const baseMemo = generateRefundMemo(checkout.id);
    const nextSequence = checkout.refunds.length + 1;
    return {
      checkoutId: checkout.id,
      baseRefundMemo: baseMemo,
      nextRefundMemo: generateRefundMemo(checkout.id, nextSequence),
      refundCount: checkout.refunds.length,
      settledAmount: checkout.settledAmount.toFixed(7),
      refundedAmount: checkout.refundedAmount.toFixed(7),
      remainingRefundable: Prisma.Decimal.max(
        ZERO,
        checkout.settledAmount.sub(checkout.refundedAmount)
      ).toFixed(7),
    };
  }

  /**
   * Correlates an outbound merchant refund payment to its original checkout invoice.
   *
   * Correlation precedence:
   *  1. Explicit checkoutId (`manual`)
   *  2. Deterministic refund memo tag matching (`memo_tag`)
   *  3. Counterparty wallet + asset + refundable balance matching (`counterparty_amount`)
   *
   * Guards against double-refunds (>100% cumulative refunded) by immediately raising a
   * CRITICAL MerchantRefundAlert and emitting an outbox webhook event.
   */
  async correlateOutboundRefund(input: OutboundRefundInput): Promise<RefundCorrelationResult> {
    const amount = toDecimal(input.amount, 'amount');
    if (amount.lte(ZERO)) {
      throw new ValidationError('Refund amount must be greater than zero');
    }

    const asset = input.asset.trim().toUpperCase();
    const refundedAt = input.refundedAt ?? new Date();
    const normalizedMemo = input.refundMemo?.trim() || null;

    // Idempotency: return existing correlated refund if this txHash was already processed.
    const existingRefund = await prisma.merchantRefund.findUnique({
      where: { txHash: input.txHash },
      include: { checkout: true },
    });
    if (existingRefund) {
      return {
        matched: true,
        correlationMethod: existingRefund.correlationMethod as 'memo_tag' | 'counterparty_amount' | 'manual',
        checkoutId: existingRefund.checkoutId,
        checkoutStatus: existingRefund.checkout.status,
        refund: existingRefund,
        doubleRefundAlert: null,
        netSettledAmount: existingRefund.netAmountAfter.toFixed(7),
        cumulativeRefunded: existingRefund.cumulativeRefunded.toFixed(7),
        emittedEvent: existingRefund.isPartial ? 'merchant.refund.partial' : 'merchant.refund.full',
      };
    }

    const candidates = await prisma.merchantCheckout.findMany({
      where: {
        merchantUserId: input.merchantUserId,
        status: {
          in: [
            MerchantCheckoutStatus.SETTLED,
            MerchantCheckoutStatus.PARTIALLY_REFUNDED,
            MerchantCheckoutStatus.REFUNDED,
          ],
        },
        ...(input.checkoutId ? { id: input.checkoutId } : {}),
      },
      orderBy: { settledAt: 'desc' },
    });

    let matchedCheckout: (typeof candidates)[number] | null = null;
    let correlationMethod: 'memo_tag' | 'counterparty_amount' | 'manual' | 'unmatched' = 'unmatched';
    let confidenceScore = new Prisma.Decimal('0');

    if (input.checkoutId && candidates.length > 0) {
      matchedCheckout = candidates[0];
      correlationMethod = 'manual';
      confidenceScore = new Prisma.Decimal('1.00');
    } else if (normalizedMemo) {
      const upperMemo = normalizedMemo.toUpperCase();
      for (const candidate of candidates) {
        const expectedPrefix = getRefundMemoPrefix(candidate.id);
        const storedMemo = candidate.referenceMemo?.toUpperCase() ?? null;
        if (
          upperMemo === expectedPrefix ||
          upperMemo.startsWith(`${expectedPrefix}-`) ||
          (storedMemo && (upperMemo === storedMemo || upperMemo.startsWith(`${storedMemo}-`))) ||
          normalizedMemo === candidate.id
        ) {
          matchedCheckout = candidate;
          correlationMethod = 'memo_tag';
          confidenceScore = new Prisma.Decimal('0.99');
          break;
        }
      }
    }

    if (!matchedCheckout) {
      const counterpartyMatches = candidates.filter(
        (c) =>
          c.customerWallet === input.destinationWallet &&
          c.asset === asset &&
          (c.assetIssuer ?? null) === (input.assetIssuer ?? null)
      );

      if (counterpartyMatches.length > 0) {
        // Prefer an exact match to remaining refundable balance first, then smallest remaining >= amount, else most recent.
        const exactRemaining = counterpartyMatches.find((c) => {
          const remaining = c.settledAmount.sub(c.refundedAmount);
          return remaining.gt(ZERO) && remaining.eq(amount);
        });
        const covering = counterpartyMatches.find((c) =>
          c.settledAmount.sub(c.refundedAmount).gte(amount)
        );
        matchedCheckout = exactRemaining ?? covering ?? counterpartyMatches[0];
        correlationMethod = 'counterparty_amount';
        confidenceScore = exactRemaining
          ? new Prisma.Decimal('0.90')
          : covering
          ? new Prisma.Decimal('0.75')
          : new Prisma.Decimal('0.50');
      }
    }

    if (!matchedCheckout) {
      await prisma.outboxEvent.create({
        data: {
          eventType: 'merchant.refund.unmatched',
          aggregateId: input.txHash,
          idempotencyKey: `merchant-refund-unmatched:${input.txHash}`,
          payload: {
            merchantUserId: input.merchantUserId,
            workspaceId: input.workspaceId ?? null,
            txHash: input.txHash,
            destinationWallet: input.destinationWallet,
            amount: amount.toFixed(7),
            asset,
            refundMemo: normalizedMemo,
            refundedAt: refundedAt.toISOString(),
          },
        },
      });

      return {
        matched: false,
        correlationMethod: 'unmatched',
        checkoutId: null,
        checkoutStatus: null,
        refund: null,
        doubleRefundAlert: null,
        netSettledAmount: null,
        cumulativeRefunded: null,
        emittedEvent: 'merchant.refund.unmatched',
      };
    }

    const baseAmount = matchedCheckout.settledAmount.gt(ZERO)
      ? matchedCheckout.settledAmount
      : matchedCheckout.originalAmount;

    const totals = calculateRefundTotals(baseAmount, matchedCheckout.refundedAmount, amount);

    const { refund, updatedCheckout, doubleRefundAlert } = await prisma.$transaction(async (tx) => {
      const createdRefund = await tx.merchantRefund.create({
        data: {
          checkoutId: matchedCheckout!.id,
          txHash: input.txHash,
          destinationWallet: input.destinationWallet,
          amount,
          asset,
          assetIssuer: input.assetIssuer ?? null,
          refundMemo: normalizedMemo,
          correlationMethod,
          confidenceScore,
          isPartial: totals.isPartial,
          exceedsOriginal: totals.exceedsOriginal,
          cumulativeRefunded: totals.cumulativeRefunded,
          netAmountAfter: totals.netSettledAmount,
          refundedAt,
        },
      });

      const checkoutUpdate = await tx.merchantCheckout.update({
        where: { id: matchedCheckout!.id },
        data: {
          refundedAmount: totals.cumulativeRefunded,
          netSettledAmount: totals.netSettledAmount,
          status: totals.nextStatus,
        },
      });

      let alert = null;
      if (totals.exceedsOriginal) {
        const message =
          `Double-refund guard triggered for checkout ${matchedCheckout!.id}: ` +
          `cumulative refunds (${totals.cumulativeRefunded.toFixed(7)} ${asset}) exceed ` +
          `original settled amount (${baseAmount.toFixed(7)} ${asset}) by ${totals.overpaymentAmount.toFixed(7)} ${asset}`;

        alert = await tx.merchantRefundAlert.create({
          data: {
            checkoutId: matchedCheckout!.id,
            merchantUserId: input.merchantUserId,
            alertType: 'DOUBLE_REFUND_OVERPAY',
            severity: 'CRITICAL',
            originalAmount: baseAmount,
            cumulativeRefunded: totals.cumulativeRefunded,
            overpaymentAmount: totals.overpaymentAmount,
            triggerTxHash: input.txHash,
            message,
          },
        });

        await tx.outboxEvent.create({
          data: {
            eventType: 'merchant.refund.double_refund_alert',
            aggregateId: matchedCheckout!.id,
            idempotencyKey: `merchant-double-refund:${input.txHash}`,
            payload: {
              alertId: alert.id,
              checkoutId: matchedCheckout!.id,
              merchantUserId: input.merchantUserId,
              txHash: input.txHash,
              asset,
              originalSettledAmount: baseAmount.toFixed(7),
              cumulativeRefunded: totals.cumulativeRefunded.toFixed(7),
              overpaymentAmount: totals.overpaymentAmount.toFixed(7),
              severity: 'CRITICAL',
              message,
            },
          },
        });

        log.warn({ alertId: alert.id, checkoutId: matchedCheckout!.id, txHash: input.txHash }, message);
      }

      const eventType = totals.isPartial ? 'merchant.refund.partial' : 'merchant.refund.full';
      await tx.outboxEvent.create({
        data: {
          eventType,
          aggregateId: matchedCheckout!.id,
          idempotencyKey: `merchant-refund:${input.txHash}`,
          payload: {
            refundId: createdRefund.id,
            checkoutId: matchedCheckout!.id,
            externalOrderId: matchedCheckout!.externalOrderId,
            merchantUserId: input.merchantUserId,
            workspaceId: matchedCheckout!.workspaceId,
            txHash: input.txHash,
            correlationMethod,
            refundAmount: amount.toFixed(7),
            cumulativeRefunded: totals.cumulativeRefunded.toFixed(7),
            originalSettledAmount: baseAmount.toFixed(7),
            netSettledAmount: totals.netSettledAmount.toFixed(7),
            asset,
            checkoutStatus: totals.nextStatus,
            isPartial: totals.isPartial,
            exceedsOriginal: totals.exceedsOriginal,
            refundedAt: refundedAt.toISOString(),
          },
        },
      });

      return { refund: createdRefund, updatedCheckout: checkoutUpdate, doubleRefundAlert: alert };
    });

    return {
      matched: true,
      correlationMethod,
      checkoutId: updatedCheckout.id,
      checkoutStatus: updatedCheckout.status,
      refund,
      doubleRefundAlert,
      netSettledAmount: updatedCheckout.netSettledAmount.toFixed(7),
      cumulativeRefunded: updatedCheckout.refundedAmount.toFixed(7),
      emittedEvent: totals.isPartial ? 'merchant.refund.partial' : 'merchant.refund.full',
    };
  }

  /**
   * Computes merchant net-revenue summary adjusted for all correlated full and partial refunds.
   */
  async getNetRevenueSummary(merchantUserId: string, asset?: string) {
    const checkouts = await prisma.merchantCheckout.findMany({
      where: {
        merchantUserId,
        status: {
          in: [
            MerchantCheckoutStatus.SETTLED,
            MerchantCheckoutStatus.PARTIALLY_REFUNDED,
            MerchantCheckoutStatus.REFUNDED,
          ],
        },
        ...(asset ? { asset: asset.trim().toUpperCase() } : {}),
      },
      include: { refunds: true },
    });

    const byAsset = new Map<
      string,
      {
        grossSettled: Prisma.Decimal;
        totalRefunded: Prisma.Decimal;
        netRevenue: Prisma.Decimal;
        checkoutCount: number;
        partiallyRefundedCount: number;
        fullyRefundedCount: number;
        refundTxCount: number;
      }
    >();

    for (const checkout of checkouts) {
      const bucket = byAsset.get(checkout.asset) ?? {
        grossSettled: ZERO,
        totalRefunded: ZERO,
        netRevenue: ZERO,
        checkoutCount: 0,
        partiallyRefundedCount: 0,
        fullyRefundedCount: 0,
        refundTxCount: 0,
      };
      bucket.grossSettled = bucket.grossSettled.add(checkout.settledAmount);
      bucket.totalRefunded = bucket.totalRefunded.add(checkout.refundedAmount);
      bucket.netRevenue = bucket.netRevenue.add(checkout.netSettledAmount);
      bucket.checkoutCount += 1;
      bucket.refundTxCount += checkout.refunds.length;
      if (checkout.status === MerchantCheckoutStatus.PARTIALLY_REFUNDED) {
        bucket.partiallyRefundedCount += 1;
      } else if (checkout.status === MerchantCheckoutStatus.REFUNDED) {
        bucket.fullyRefundedCount += 1;
      }
      byAsset.set(checkout.asset, bucket);
    }

    return Array.from(byAsset.entries()).map(([currency, stats]) => ({
      asset: currency,
      grossSettled: stats.grossSettled.toFixed(7),
      totalRefunded: stats.totalRefunded.toFixed(7),
      netRevenue: stats.netRevenue.toFixed(7),
      checkoutCount: stats.checkoutCount,
      partiallyRefundedCount: stats.partiallyRefundedCount,
      fullyRefundedCount: stats.fullyRefundedCount,
      refundTxCount: stats.refundTxCount,
    }));
  }

  async listCheckouts(merchantUserId: string, status?: MerchantCheckoutStatus) {
    return prisma.merchantCheckout.findMany({
      where: {
        merchantUserId,
        ...(status ? { status } : {}),
      },
      include: {
        refunds: { orderBy: { refundedAt: 'desc' } },
        alerts: { orderBy: { createdAt: 'desc' } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async listRefundAlerts(merchantUserId: string, acknowledged?: boolean) {
    return prisma.merchantRefundAlert.findMany({
      where: {
        merchantUserId,
        ...(acknowledged !== undefined ? { acknowledged } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async acknowledgeAlert(merchantUserId: string, alertId: string) {
    const existing = await prisma.merchantRefundAlert.findFirst({
      where: { id: alertId, merchantUserId },
    });
    if (!existing) {
      throw new NotFoundError('Merchant refund alert not found');
    }
    return prisma.merchantRefundAlert.update({
      where: { id: alertId },
      data: { acknowledged: true, acknowledgedAt: new Date() },
    });
  }
}

export const merchantRefundService = new MerchantRefundService();
