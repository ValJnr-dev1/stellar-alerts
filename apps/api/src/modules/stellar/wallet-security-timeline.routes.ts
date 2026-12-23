import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateHook } from '../../middleware/auth.middleware';
import { walletSecurityTimelineService, SECURITY_EVENT_TYPES } from './wallet-security-timeline.service';

const EVENT_TYPES = Object.values(SECURITY_EVENT_TYPES);

const timelineQuerySchema = z.object({
  walletId:    z.string().optional(),
  eventType:   z.string().optional(),
  severity:    z.enum(['info', 'warning', 'critical']).optional(),
  fromLedger:  z.coerce.number().int().positive().optional(),
  toLedger:    z.coerce.number().int().positive().optional(),
  fromDate:    z.string().optional(),
  toDate:      z.string().optional(),
  afterId:     z.string().optional(),
  limit:       z.coerce.number().int().min(1).max(200).default(50),
});

export async function walletSecurityTimelineRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticateHook);

  /**
   * GET /security/timeline
   * Returns the workspace-scoped security event timeline with optional filters.
   */
  app.get('/security/timeline', async (request, reply) => {
    const parsed = timelineQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid query', details: parsed.error.format() });
    }

    const userId = request.user!.id;
    const q = parsed.data;

    const eventTypes = q.eventType
      ? q.eventType.split(',').filter((t) => EVENT_TYPES.includes(t as any))
      : undefined;

    const page = await walletSecurityTimelineService.getTimeline(userId, {
      walletId:   q.walletId,
      eventType:  eventTypes?.length === 1 ? (eventTypes[0] as any) : (eventTypes as any),
      severity:   q.severity,
      fromLedger: q.fromLedger,
      toLedger:   q.toLedger,
      fromDate:   q.fromDate ? new Date(q.fromDate) : undefined,
      toDate:     q.toDate   ? new Date(q.toDate)   : undefined,
      afterId:    q.afterId,
      limit:      q.limit,
    });

    return reply.send({ success: true, ...page });
  });

  /**
   * GET /security/timeline/:id
   * Returns a single security event by ID (workspace-scoped).
   */
  app.get('/security/timeline/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const event = await walletSecurityTimelineService.getEvent(request.user!.id, id);
    if (!event) return reply.status(404).send({ error: 'Not Found' });
    return reply.send({ success: true, event });
  });
}
