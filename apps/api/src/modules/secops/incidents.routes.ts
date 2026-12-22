import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateHook } from '../../middleware/auth.middleware';
import { requirePlatformRole } from '../../middleware/platform-role.middleware';
import { ValidationError } from '../../lib/errors';
import { secOpsIncidentsService, IncidentStatus } from './incidents.service';

const createSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(4000),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  assigneeId: z.string().min(1).optional(),
});

const transitionSchema = z.object({
  status: z.enum(['open', 'investigating', 'mitigated', 'resolved']),
  note: z.string().max(2000).optional(),
});

const noteSchema = z.object({
  note: z.string().min(1).max(2000),
});

export async function secOpsIncidentsRoutes(app: FastifyInstance) {
  const gate = [
    authenticateHook,
    requirePlatformRole(['secops', 'platform_admin']),
  ];

  for (const prefix of ['/internal/incidents', '/secops/incidents']) {
    app.get(prefix, { preHandler: gate }, async (request) => {
      const query = request.query as { status?: IncidentStatus };
      return secOpsIncidentsService.listIncidents(query?.status);
    });

    app.post(prefix, { preHandler: gate }, async (request, reply) => {
      const parsed = createSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid incident payload.', parsed.error.flatten());
      }
      const user = request.user as { id: string; platformRole?: string };
      const created = await secOpsIncidentsService.createIncident(
        { id: user.id, role: user.platformRole ?? 'secops' },
        parsed.data
      );
      return reply.code(201).send(created);
    });

    app.patch(`${prefix}/:id/status`, { preHandler: gate }, async (request) => {
      const { id } = request.params as { id: string };
      const parsed = transitionSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid status transition payload.', parsed.error.flatten());
      }
      const user = request.user as { id: string; platformRole?: string };
      return secOpsIncidentsService.transitionStatus(
        { id: user.id, role: user.platformRole ?? 'secops' },
        id,
        parsed.data.status,
        parsed.data.note
      );
    });

    app.post(`${prefix}/:id/notes`, { preHandler: gate }, async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = noteSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid timeline note payload.', parsed.error.flatten());
      }
      const user = request.user as { id: string; platformRole?: string };
      const entry = await secOpsIncidentsService.addTimelineNote(
        { id: user.id, role: user.platformRole ?? 'secops' },
        id,
        parsed.data.note
      );
      return reply.code(201).send(entry);
    });
  }
}
