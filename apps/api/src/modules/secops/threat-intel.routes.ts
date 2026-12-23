import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateHook } from '../../middleware/auth.middleware';
import { requirePlatformRole } from '../../middleware/workspace-auth.middleware';
import { AppError, ValidationError } from '../../lib/errors';
import { threatIntelService as defaultService, type ThreatIntelService } from './threat-intel.service';
import { THREAT_INDICATOR_TYPES, THREAT_SEVERITIES } from './threat-intel.parsers';

export interface ThreatIntelRoutesOptions {
  service?: ThreatIntelService;
  enqueueSync?: () => Promise<boolean>;
}

const listQuerySchema = z.object({
  type: z.enum(THREAT_INDICATOR_TYPES as unknown as [string, ...string[]]).optional(),
  severity: z.enum(THREAT_SEVERITIES as unknown as [string, ...string[]]).optional(),
  active: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => (value === undefined ? undefined : value === 'true')),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const lookupQuerySchema = z.object({
  value: z.string().trim().min(1).max(512),
  type: z.enum(THREAT_INDICATOR_TYPES as unknown as [string, ...string[]]).optional(),
});

/**
 * Internal threat-intel endpoints (#1159), platform staff only: inspect
 * indicators, look up a value, and trigger an immediate feed sync.
 */
export async function threatIntelRoutes(app: FastifyInstance, opts: ThreatIntelRoutesOptions = {}) {
  const service = opts.service ?? defaultService;
  const enqueueSync =
    opts.enqueueSync ?? (async () => (await import('./threat-intel.queue')).enqueueFeedSync());

  app.addHook('preHandler', authenticateHook);
  app.addHook('preHandler', requirePlatformRole(['secops', 'platform_admin']));

  app.get('/secops/threat-intel/indicators', async (request, reply) => {
    const parsed = listQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) throw new ValidationError('Invalid query', parsed.error.flatten());
    const indicators = await service.listIndicators(parsed.data);
    return reply.send({ success: true, indicators });
  });

  app.get('/secops/threat-intel/lookup', async (request, reply) => {
    const parsed = lookupQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) throw new ValidationError('Invalid query', parsed.error.flatten());
    const match = await service.lookup(parsed.data.value, parsed.data.type);
    return reply.send({ success: true, listed: Boolean(match), match });
  });

  app.post('/secops/threat-intel/sync', async (_request, reply) => {
    if (!(await enqueueSync())) {
      throw new AppError(503, 'THREAT_INTEL_QUEUE_UNAVAILABLE', 'Threat-intel queue is unavailable.');
    }
    return reply.status(202).send({ success: true, queued: true });
  });
}
