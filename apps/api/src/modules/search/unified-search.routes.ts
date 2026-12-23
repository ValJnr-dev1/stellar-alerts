import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateHook } from '../../middleware/auth.middleware';
import { unifiedSearchService } from './unified-search.service';

const searchQuerySchema = z.object({
  q:               z.string().max(200).optional(),
  kinds:           z.string().optional(), // comma-separated: "payment,soroban_event"
  asset:           z.string().optional(),
  walletPublicKey: z.string().optional(),
  contractId:      z.string().optional(),
  fromDate:        z.string().optional(),
  toDate:          z.string().optional(),
  fromLedger:      z.coerce.number().int().positive().optional(),
  toLedger:        z.coerce.number().int().positive().optional(),
  cursor:          z.string().optional(),
  limit:           z.coerce.number().int().min(1).max(100).default(50),
});

export async function unifiedSearchRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticateHook);

  /**
   * GET /search
   * Unified search across payments and Soroban events, workspace-scoped.
   */
  app.get('/search', async (request, reply) => {
    const parsed = searchQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid query', details: parsed.error.format() });
    }

    const q = parsed.data;
    const kinds = q.kinds
      ? (q.kinds.split(',').filter((k) => ['payment', 'soroban_event'].includes(k)) as any[])
      : undefined;

    const page = await unifiedSearchService.search(request.user!.id, {
      q:               q.q,
      kinds,
      asset:           q.asset,
      walletPublicKey: q.walletPublicKey,
      contractId:      q.contractId,
      fromDate:        q.fromDate,
      toDate:          q.toDate,
      fromLedger:      q.fromLedger,
      toLedger:        q.toLedger,
      cursor:          q.cursor,
      limit:           q.limit,
    });

    return reply.send({ success: true, ...page });
  });
}
