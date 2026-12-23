import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MerchantCheckoutStatus } from '../../../generated/prisma/client';
import { authenticateHook } from '../../middleware/auth.middleware';
import { zodValidationError } from '../../lib/errors';
import { merchantRefundService } from './refund.service';

const createCheckoutSchema = z.object({
  workspaceId: z.string().min(1).optional(),
  externalOrderId: z.string().min(1).max(128).optional(),
  customerWallet: z.string().min(10).max(128),
  merchantWallet: z.string().min(10).max(128),
  asset: z.string().min(1).max(16),
  assetIssuer: z.string().min(10).max(128).optional(),
  originalAmount: z.union([z.string().min(1), z.number().positive()]),
  referenceMemo: z.string().min(1).max(28).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const settleCheckoutSchema = z.object({
  settlementTxHash: z.string().min(8).max(128),
  settledAmount: z.union([z.string().min(1), z.number().positive()]).optional(),
  settledAt: z.string().datetime().optional(),
});

const correlateRefundSchema = z.object({
  workspaceId: z.string().min(1).optional(),
  txHash: z.string().min(8).max(128),
  destinationWallet: z.string().min(10).max(128),
  amount: z.union([z.string().min(1), z.number().positive()]),
  asset: z.string().min(1).max(16),
  assetIssuer: z.string().min(10).max(128).optional(),
  refundMemo: z.string().max(64).optional(),
  checkoutId: z.string().min(1).optional(),
  refundedAt: z.string().datetime().optional(),
});

export async function merchantRefundRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticateHook);

  app.post('/merchant/checkouts', async (request, reply) => {
    const parsed = createCheckoutSchema.safeParse(request.body);
    if (!parsed.success) throw zodValidationError(parsed);

    const checkout = await merchantRefundService.createCheckout({
      ...parsed.data,
      merchantUserId: request.user!.id,
    });
    return reply.code(201).send(checkout);
  });

  app.get('/merchant/checkouts', async (request, reply) => {
    const query = request.query as { status?: string };
    const status = query.status
      ? (MerchantCheckoutStatus as Record<string, MerchantCheckoutStatus>)[query.status]
      : undefined;
    const checkouts = await merchantRefundService.listCheckouts(request.user!.id, status);
    return reply.send({ checkouts });
  });

  app.post('/merchant/checkouts/:checkoutId/settle', async (request, reply) => {
    const { checkoutId } = request.params as { checkoutId: string };
    const parsed = settleCheckoutSchema.safeParse(request.body);
    if (!parsed.success) throw zodValidationError(parsed);

    const checkout = await merchantRefundService.markCheckoutSettled({
      checkoutId,
      merchantUserId: request.user!.id,
      settlementTxHash: parsed.data.settlementTxHash,
      settledAmount: parsed.data.settledAmount,
      settledAt: parsed.data.settledAt ? new Date(parsed.data.settledAt) : undefined,
    });
    return reply.send(checkout);
  });

  app.get('/merchant/checkouts/:checkoutId/refund-reference', async (request, reply) => {
    const { checkoutId } = request.params as { checkoutId: string };
    const reference = await merchantRefundService.getRefundReferenceForCheckout(
      request.user!.id,
      checkoutId
    );
    return reply.send(reference);
  });

  app.post('/merchant/refunds/correlate', async (request, reply) => {
    const parsed = correlateRefundSchema.safeParse(request.body);
    if (!parsed.success) throw zodValidationError(parsed);

    const result = await merchantRefundService.correlateOutboundRefund({
      ...parsed.data,
      merchantUserId: request.user!.id,
      refundedAt: parsed.data.refundedAt ? new Date(parsed.data.refundedAt) : undefined,
    });
    return reply.code(result.matched ? 201 : 202).send(result);
  });

  app.get('/merchant/refunds/summary', async (request, reply) => {
    const query = request.query as { asset?: string };
    const summary = await merchantRefundService.getNetRevenueSummary(
      request.user!.id,
      query.asset
    );
    return reply.send({ summary });
  });

  app.get('/merchant/refunds/alerts', async (request, reply) => {
    const query = request.query as { acknowledged?: string };
    const acknowledged =
      query.acknowledged === 'true' ? true : query.acknowledged === 'false' ? false : undefined;
    const alerts = await merchantRefundService.listRefundAlerts(request.user!.id, acknowledged);
    return reply.send({ alerts });
  });

  app.post('/merchant/refunds/alerts/:alertId/acknowledge', async (request, reply) => {
    const { alertId } = request.params as { alertId: string };
    const alert = await merchantRefundService.acknowledgeAlert(request.user!.id, alertId);
    return reply.send(alert);
  });
}
