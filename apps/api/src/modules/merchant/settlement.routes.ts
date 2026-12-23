import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Networks, StrKey } from 'stellar-sdk';
import { stellarNetwork } from '../../config/network';
import { z } from 'zod';
import { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError, zodValidationError } from '../../lib/errors';
import { authenticateHook } from '../../middleware/auth.middleware';
import { requireWorkspacePermission, resolveWorkspaceContext } from '../../middleware/workspace-auth.middleware';
import { allocateMemo, normalizeInvoiceMemo } from './checkout-correlation.service';

const decimal = z.string().regex(/^(0|[1-9]\d{0,11})(\.\d{1,7})?$/);
const publicKey = z.string().refine(StrKey.isValidEd25519PublicKey);
const common = z.object({
  walletId: z.string().min(1),
  amount: decimal.refine((value) => Number(value) > 0),
  asset: z.string().regex(/^[A-Za-z0-9]{1,12}$/),
  issuer: publicKey.optional(),
});
const checkout = common.extend({ ttlMinutes: z.number().int().min(15).max(60).default(30), tolerance: decimal.default('0') });
const invoice = common.extend({
  memo: z.string().transform(normalizeInvoiceMemo).refine((value) => value.length > 0 && Buffer.byteLength(value) <= 28),
  dueAt: z.string().datetime().refine((value) => Date.parse(value) > Date.now()),
});

function paymentUrl(destination: string, amount: string, memo: string, asset: string, issuer: string, merchant: boolean) {
  const params = new URLSearchParams({ destination, amount, memo, memo_type: merchant ? 'MEMO_ID' : 'MEMO_TEXT' });
  if (stellarNetwork.networkPassphrase !== Networks.PUBLIC) {
    params.set('network_passphrase', stellarNetwork.networkPassphrase);
  }
  if (issuer) {
    params.set('asset_code', asset);
    params.set('asset_issuer', issuer);
  }
  return `web+stellar:pay?${params.toString().replace(/\+/g, '%20')}`;
}

export async function settlementRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticateHook);
  for (const kind of ['checkout', 'invoice'] as const) {
    const merchant = kind === 'checkout';
    const path = merchant ? '/merchant/checkouts' : '/invoices';
    const guard = async (request: FastifyRequest) => {
      if (request.authMethod !== 'jwt') throw new AuthorizationError('A user session is required.');
      await resolveWorkspaceContext(request);
      const context = request.workspaceContext!;
      if (!merchant && !context.grantedExperiences.includes('freelancer')) {
        throw new AuthorizationError('The freelancer experience is required.');
      }
      if (merchant && (context.workspaceType !== 'business' || !context.grantedExperiences.includes('merchant'))) {
        throw new AuthorizationError('The merchant experience is required in a business workspace.');
      }
    };
    app.get(path, { preHandler: [guard, requireWorkspacePermission('payments:read')] }, async (request) => {
      const now = new Date();
      const settlements = await prisma.expectedSettlement.findMany({
        where: { workspaceId: request.workspaceContext!.workspaceId, kind },
        include: { wallet: { select: { publicKey: true } }, discrepancies: { orderBy: { receivedAt: 'desc' }, take: 100 } },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      const wallets = await prisma.wallet.findMany({
        where: { workspaceId: request.workspaceContext!.workspaceId, deletedAt: null },
        select: { id: true, publicKey: true, label: true },
        orderBy: { createdAt: 'desc' },
      });
      return {
        wallets: wallets.filter((wallet) => StrKey.isValidEd25519PublicKey(wallet.publicKey)),
        settlements: settlements.map((item) => ({
          ...item,
          paymentUrl: paymentUrl(item.wallet.publicKey, item.amount.toString(), item.memo, item.asset, item.issuer, merchant),
          status: item.status !== 'paid' && item.expiresAt <= now ? (merchant ? 'expired' : 'overdue') : item.status,
        })),
      };
    });
    app.post(path, { preHandler: [guard, requireWorkspacePermission('payments:read', 'wallets:manage')] }, async (request, reply) => {
      const parsed = (merchant ? checkout : invoice).safeParse(request.body);
      if (!parsed.success) throw zodValidationError(parsed);
      const data = parsed.data;
      const workspaceId = request.workspaceContext!.workspaceId;
      if (!data.issuer && data.asset !== 'XLM') throw new ValidationError('An issuer is required for credit assets.');
      const tolerance = 'tolerance' in data ? new Prisma.Decimal(data.tolerance) : new Prisma.Decimal(0);
      if (tolerance.gte(data.amount)) throw new ValidationError('Tolerance must be smaller than the amount.');
      try {
        const result = await prisma.$transaction(async (tx) => {
          const wallet = await tx.wallet.findFirst({
            where: { id: data.walletId, workspaceId, deletedAt: null },
          });
          if (!wallet || !StrKey.isValidEd25519PublicKey(wallet.publicKey)) throw new NotFoundError('Watched Stellar wallet not found.');
          const memo = 'memo' in data ? data.memo : await allocateMemo(tx);
          const expiresAt = 'dueAt' in data ? new Date(data.dueAt) : new Date(Date.now() + data.ttlMinutes * 60_000);
          const settlement = await tx.expectedSettlement.create({ data: {
            walletId: wallet.id, workspaceId, kind, memo, amount: data.amount,
            asset: data.asset, issuer: data.issuer ?? '', tolerance, expiresAt,
          } });
          return { settlement, paymentUrl: paymentUrl(wallet.publicKey, data.amount, memo, data.asset, data.issuer ?? '', merchant) };
        });
        return reply.code(201).send(result);
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw new ConflictError('This wallet, memo and asset are already registered.');
        }
        throw error;
      }
    });
  }
}
