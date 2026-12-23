import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticateHook } from '../../middleware/auth.middleware';
import { requirePlatformRole } from '../../middleware/workspace-auth.middleware';
import { AppError, AuthenticationError, AuthorizationError, ValidationError } from '../../lib/errors';
import {
  BREAK_GLASS_TOKEN_HEADER,
  breakGlassService as defaultBreakGlassService,
  type BreakGlassActor,
  type BreakGlassContext,
  type BreakGlassService,
} from './break-glass.service';
import { forensicQueries as defaultForensicQueries, type ForensicQueries } from './forensic-queries';

declare module 'fastify' {
  interface FastifyRequest {
    /** Verified break-glass session for read-only forensic routes (#1160). */
    breakGlass?: BreakGlassContext;
  }
}

export interface BreakGlassRoutesOptions {
  service?: BreakGlassService;
  forensics?: ForensicQueries;
}

const listQuerySchema = z.object({
  status: z.enum(['pending', 'approved', 'active', 'denied', 'expired', 'revoked']).optional(),
  workspaceId: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const logsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
  cursor: z.string().max(512).optional(),
});

function actorOf(request: FastifyRequest): BreakGlassActor {
  return {
    id: request.user!.id,
    email: request.user!.email,
    platformRole: request.platformRole,
  };
}

function readTokenHeader(request: FastifyRequest): string | undefined {
  const raw = request.headers[BREAK_GLASS_TOKEN_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (value && typeof value === 'object') {
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
      if (raw === undefined || raw === null) continue;
      out[key] = String(raw).slice(0, 512);
    }
  }
  return out;
}

/**
 * Break-glass grant lifecycle + read-only forensic inspection routes.
 *
 * Every route requires an authenticated session AND a platform role
 * (secops | platform_admin). Forensic routes additionally require a valid
 * break-glass token in the `X-Break-Glass-Token` header that was issued to
 * the caller for the workspace in the URL.
 */
export async function breakGlassRoutes(app: FastifyInstance, opts: BreakGlassRoutesOptions = {}) {
  const service = opts.service ?? defaultBreakGlassService;
  const forensics = opts.forensics ?? defaultForensicQueries;

  app.addHook('preHandler', authenticateHook);
  app.addHook(
    'preHandler',
    requirePlatformRole(['secops', 'platform_admin'], {
      errorCode: 'PLATFORM_ROLE_REQUIRED',
      errorMessage: 'Break-glass access is restricted to platform staff.',
    }),
  );

  // ── Grant lifecycle ────────────────────────────────────────────────────

  app.post('/secops/break-glass/grants', async (request, reply) => {
    const grant = await service.requestGrant(actorOf(request), request.body);
    return reply.status(201).send({ success: true, grant });
  });

  app.get('/secops/break-glass/grants', async (request, reply) => {
    const parsed = listQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw new ValidationError('Invalid query', parsed.error.flatten());
    }
    const grants = await service.listGrants(parsed.data);
    return reply.send({ success: true, grants });
  });

  app.get<{ Params: { grantId: string } }>('/secops/break-glass/grants/:grantId', async (request, reply) => {
    const grant = await service.getGrant(request.params.grantId);
    return reply.send({ success: true, grant });
  });

  app.get<{ Params: { grantId: string } }>(
    '/secops/break-glass/grants/:grantId/audit',
    async (request, reply) => {
      const entries = await service.getGrantAuditTrail(request.params.grantId);
      return reply.send({ success: true, entries });
    },
  );

  app.post<{ Params: { grantId: string } }>(
    '/secops/break-glass/grants/:grantId/approve',
    async (request, reply) => {
      const grant = await service.approveGrant(actorOf(request), request.params.grantId);
      return reply.send({ success: true, grant });
    },
  );

  app.post<{ Params: { grantId: string } }>(
    '/secops/break-glass/grants/:grantId/deny',
    async (request, reply) => {
      const grant = await service.denyGrant(actorOf(request), request.params.grantId, request.body);
      return reply.send({ success: true, grant });
    },
  );

  app.post<{ Params: { grantId: string } }>(
    '/secops/break-glass/grants/:grantId/activate',
    async (request, reply) => {
      const issued = await service.activateGrant(actorOf(request), request.params.grantId);
      reply.header('cache-control', 'no-store');
      return reply.status(201).send({ success: true, ...issued });
    },
  );

  app.post<{ Params: { grantId: string } }>(
    '/secops/break-glass/grants/:grantId/revoke',
    async (request, reply) => {
      const grant = await service.revokeGrant(actorOf(request), request.params.grantId, request.body);
      return reply.send({ success: true, grant });
    },
  );

  // ── Read-only forensic inspection ──────────────────────────────────────

  /**
   * Validates the break-glass token for this workspace and writes the audit
   * row BEFORE the handler runs. If auditing fails the query is refused.
   */
  async function requireBreakGlassToken(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const params = (request.params ?? {}) as Record<string, unknown>;
    const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
    const record = {
      method: request.method,
      route: request.routeOptions?.url ?? request.url,
      url: request.url,
      params: stringRecord(request.params),
      query: stringRecord(request.query),
      requestId: request.id,
      ip: request.ip,
      userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : undefined,
    };

    let context: BreakGlassContext;
    try {
      context = await service.verifyToken(readTokenHeader(request), {
        userId: request.user!.id,
        workspaceId,
        method: request.method,
      });
    } catch (err: unknown) {
      if (err instanceof AuthenticationError || err instanceof AuthorizationError) {
        await service.recordRejectedQuery(request.user!.id, workspaceId, record, err.code);
      }
      throw err;
    }

    try {
      await service.recordQuery(context, record);
    } catch (err: unknown) {
      request.log.error(
        { err: err instanceof Error ? err.message : String(err), grantId: context.grantId },
        'Break-glass audit write failed; refusing forensic query',
      );
      throw new AppError(503, 'BREAK_GLASS_AUDIT_UNAVAILABLE', 'Forensic query refused: audit log unavailable.');
    }

    request.breakGlass = context;
    reply.header('cache-control', 'no-store');
    reply.header('x-break-glass-grant', context.grantId);
  }

  app.get<{ Params: { workspaceId: string } }>(
    '/secops/forensics/workspaces/:workspaceId/config',
    { preHandler: requireBreakGlassToken },
    async (request, reply) => {
      const workspace = await forensics.getWorkspaceConfig(request.breakGlass!.workspaceId);
      return reply.send({ success: true, grantId: request.breakGlass!.grantId, workspace });
    },
  );

  app.get<{ Params: { workspaceId: string } }>(
    '/secops/forensics/workspaces/:workspaceId/webhooks',
    { preHandler: requireBreakGlassToken },
    async (request, reply) => {
      const webhooks = await forensics.listWorkspaceWebhooks(request.breakGlass!.workspaceId);
      return reply.send({ success: true, grantId: request.breakGlass!.grantId, webhooks });
    },
  );

  app.get<{ Params: { workspaceId: string; webhookId: string } }>(
    '/secops/forensics/workspaces/:workspaceId/webhooks/:webhookId/logs',
    { preHandler: requireBreakGlassToken },
    async (request, reply) => {
      const parsed = logsQuerySchema.safeParse(request.query ?? {});
      if (!parsed.success) {
        throw new ValidationError('Invalid query', parsed.error.flatten());
      }
      const page = await forensics.getWebhookDeliveryLogs(
        request.breakGlass!.workspaceId,
        request.params.webhookId,
        parsed.data.limit,
        parsed.data.cursor,
      );
      return reply.send({ success: true, grantId: request.breakGlass!.grantId, ...page });
    },
  );

  // Writes are never possible under a break-glass token.
  app.route({
    method: ['POST', 'PUT', 'PATCH', 'DELETE'],
    url: '/secops/forensics/*',
    handler: async () => {
      throw new AuthorizationError('Break-glass tokens are read-only.', 'BREAK_GLASS_READ_ONLY');
    },
  });
}
