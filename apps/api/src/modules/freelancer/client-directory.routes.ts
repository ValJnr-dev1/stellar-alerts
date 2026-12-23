import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateHook } from '../../middleware/auth.middleware';
import { zodValidationError } from '../../lib/errors';
import { clientDirectoryService } from './client-directory.service';

const memoPatternSchema = z.object({
  pattern: z.string().min(1).max(128),
  matchType: z.enum(['prefix', 'exact', 'regex']).optional().default('prefix'),
  label: z.string().max(100).optional(),
});

const addressSchema = z.object({
  address: z.string().min(3).max(128),
  label: z.string().max(100).optional(),
  verified: z.boolean().optional(),
});

const createClientSchema = z.object({
  name: z.string().min(1).max(120),
  tag: z.string().min(1).max(64),
  company: z.string().max(120).optional(),
  email: z.string().email().optional(),
  notes: z.string().max(2000).optional(),
  defaultCurrency: z.string().length(3).optional(),
  addresses: z.array(addressSchema).optional(),
  memoPatterns: z.array(memoPatternSchema).optional(),
});

const updateClientSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  tag: z.string().min(1).max(64).optional(),
  company: z.string().max(120).nullable().optional(),
  email: z.string().email().nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  defaultCurrency: z.string().length(3).optional(),
  isActive: z.boolean().optional(),
});

const resolveSchema = z.object({
  fromAddress: z.string().min(1),
  memo: z.string().nullable().optional(),
});

export async function clientDirectoryRoutes(app: FastifyInstance) {
  app.register(async (authed) => {
    authed.addHook('preHandler', authenticateHook);

    authed.get('/workspaces/:workspaceId/clients', async (request, reply) => {
      const { workspaceId } = request.params as { workspaceId: string };
      const { search, includeInactive, includeStats } = (request.query ?? {}) as {
        search?: string;
        includeInactive?: string;
        includeStats?: string;
      };

      const data =
        includeStats === 'true'
          ? await clientDirectoryService.listClientsWithStats(workspaceId)
          : await clientDirectoryService.listClients(workspaceId, {
              search,
              activeOnly: includeInactive !== 'true',
            });

      return reply.send({ data });
    });

    authed.post('/workspaces/:workspaceId/clients', async (request, reply) => {
      const { workspaceId } = request.params as { workspaceId: string };
      const parsed = createClientSchema.safeParse(request.body);
      if (!parsed.success) throw zodValidationError(parsed);

      const client = await clientDirectoryService.createClient({
        workspaceId,
        ...parsed.data,
      });
      return reply.code(201).send({ data: client });
    });

    authed.get('/workspaces/:workspaceId/clients/:clientId', async (request, reply) => {
      const { workspaceId, clientId } = request.params as { workspaceId: string; clientId: string };
      const client = await clientDirectoryService.getClient(workspaceId, clientId);
      return reply.send({ data: client });
    });

    authed.patch('/workspaces/:workspaceId/clients/:clientId', async (request, reply) => {
      const { workspaceId, clientId } = request.params as { workspaceId: string; clientId: string };
      const parsed = updateClientSchema.safeParse(request.body);
      if (!parsed.success) throw zodValidationError(parsed);

      const client = await clientDirectoryService.updateClient(workspaceId, clientId, parsed.data);
      return reply.send({ data: client });
    });

    authed.delete('/workspaces/:workspaceId/clients/:clientId', async (request, reply) => {
      const { workspaceId, clientId } = request.params as { workspaceId: string; clientId: string };
      const result = await clientDirectoryService.deleteClient(workspaceId, clientId);
      return reply.send({ data: result });
    });

    authed.post('/workspaces/:workspaceId/clients/:clientId/addresses', async (request, reply) => {
      const { workspaceId, clientId } = request.params as { workspaceId: string; clientId: string };
      const parsed = addressSchema.safeParse(request.body);
      if (!parsed.success) throw zodValidationError(parsed);

      const record = await clientDirectoryService.addAddress(workspaceId, clientId, parsed.data);
      return reply.code(201).send({ data: record });
    });

    authed.delete(
      '/workspaces/:workspaceId/clients/:clientId/addresses/:addressId',
      async (request, reply) => {
        const { workspaceId, clientId, addressId } = request.params as {
          workspaceId: string;
          clientId: string;
          addressId: string;
        };
        const result = await clientDirectoryService.removeAddress(workspaceId, clientId, addressId);
        return reply.send({ data: result });
      },
    );

    authed.post('/workspaces/:workspaceId/clients/:clientId/memo-patterns', async (request, reply) => {
      const { workspaceId, clientId } = request.params as { workspaceId: string; clientId: string };
      const parsed = memoPatternSchema.safeParse(request.body);
      if (!parsed.success) throw zodValidationError(parsed);

      const record = await clientDirectoryService.addMemoPattern(workspaceId, clientId, parsed.data);
      return reply.code(201).send({ data: record });
    });

    authed.delete(
      '/workspaces/:workspaceId/clients/:clientId/memo-patterns/:patternId',
      async (request, reply) => {
        const { workspaceId, clientId, patternId } = request.params as {
          workspaceId: string;
          clientId: string;
          patternId: string;
        };
        const result = await clientDirectoryService.removeMemoPattern(workspaceId, clientId, patternId);
        return reply.send({ data: result });
      },
    );

    authed.get('/workspaces/:workspaceId/clients/:clientId/stats', async (request, reply) => {
      const { workspaceId, clientId } = request.params as { workspaceId: string; clientId: string };
      const stats = await clientDirectoryService.getClientStats(workspaceId, clientId);
      return reply.send({ data: stats });
    });

    authed.get('/workspaces/:workspaceId/clients/:clientId/payments', async (request, reply) => {
      const { workspaceId, clientId } = request.params as { workspaceId: string; clientId: string };
      const { limit, offset } = (request.query ?? {}) as { limit?: string; offset?: string };
      const history = await clientDirectoryService.getClientPaymentHistory(workspaceId, clientId, {
        limit: limit ? Number(limit) : undefined,
        offset: offset ? Number(offset) : undefined,
      });
      return reply.send({ data: history });
    });

    authed.post('/workspaces/:workspaceId/clients/resolve', async (request, reply) => {
      const { workspaceId } = request.params as { workspaceId: string };
      const parsed = resolveSchema.safeParse(request.body);
      if (!parsed.success) throw zodValidationError(parsed);

      const client = await clientDirectoryService.resolveCounterparty(
        workspaceId,
        parsed.data.fromAddress,
        parsed.data.memo ?? null,
      );
      return reply.send({ data: client });
    });
  });
}
