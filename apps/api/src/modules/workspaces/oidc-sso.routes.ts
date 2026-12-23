import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { WorkspaceRole } from '../../../generated/prisma/client';
import { authenticateHook } from '../../middleware/auth.middleware';
import { zodValidationError } from '../../lib/errors';
import { oidcSsoService } from './oidc-sso.service';

const configureSsoSchema = z.object({
  providerType: z.enum(['okta', 'entra_id', 'google_workspace', 'oidc']).optional(),
  issuerUrl: z.string().url(),
  clientId: z.string().min(1).max(256),
  clientSecret: z.string().min(1).max(512).optional(),
  authorizationEndpoint: z.string().url().optional(),
  tokenEndpoint: z.string().url().optional(),
  jwksUri: z.string().url().optional(),
  verifiedDomains: z.array(z.string().min(3).max(255)).min(1),
  groupRoleMapping: z.record(z.string(), z.nativeEnum(WorkspaceRole)).optional(),
  defaultRole: z.nativeEnum(WorkspaceRole).optional(),
  groupsClaimName: z.string().min(1).max(64).optional(),
  isEnabled: z.boolean().optional(),
  enforceSsoOnly: z.boolean().optional(),
});

const enforceToggleSchema = z.object({
  enforceSsoOnly: z.boolean(),
});

const initiateSchema = z.object({
  redirectUri: z.string().url(),
  expectedEmail: z.string().email().optional(),
  scopes: z.array(z.string().min(1)).optional(),
});

const callbackSchema = z.object({
  state: z.string().min(1),
  code: z.string().min(1).optional(),
  idToken: z.string().min(1).optional(),
});

export async function oidcSsoRoutes(app: FastifyInstance) {
  // Public discovery & OIDC login endpoints
  app.get('/sso/discover', async (request, reply) => {
    const query = request.query as { email?: string };
    if (!query.email) {
      return reply.code(400).send({ error: 'email query parameter is required' });
    }
    const provider = await oidcSsoService.discoverByEmail(query.email);
    if (!provider) {
      return reply.code(404).send({ error: 'No SSO provider configured for this domain' });
    }
    return reply.send(provider);
  });

  app.post('/workspaces/:workspaceId/sso/initiate', async (request, reply) => {
    const { workspaceId } = request.params as { workspaceId: string };
    const parsed = initiateSchema.safeParse(request.body);
    if (!parsed.success) throw zodValidationError(parsed);

    const result = await oidcSsoService.initiateLogin({
      workspaceId,
      ...parsed.data,
    });
    return reply.send(result);
  });

  app.post('/workspaces/:workspaceId/sso/callback', async (request, reply) => {
    const { workspaceId } = request.params as { workspaceId: string };
    const parsed = callbackSchema.safeParse(request.body);
    if (!parsed.success) throw zodValidationError(parsed);

    const session = await oidcSsoService.handleCallback({
      workspaceId,
      ...parsed.data,
    });
    return reply.send(session);
  });

  // Protected admin SSO configuration endpoints
  app.register(async function protectedSsoRoutes(protectedApp) {
    protectedApp.addHook('preHandler', authenticateHook);

    protectedApp.put('/workspaces/:workspaceId/sso/config', async (request, reply) => {
      const { workspaceId } = request.params as { workspaceId: string };
      const parsed = configureSsoSchema.safeParse(request.body);
      if (!parsed.success) throw zodValidationError(parsed);

      const config = await oidcSsoService.configureSso(workspaceId, request.user!.id, parsed.data);
      return reply.send(config);
    });

    protectedApp.patch('/workspaces/:workspaceId/sso/enforce', async (request, reply) => {
      const { workspaceId } = request.params as { workspaceId: string };
      const parsed = enforceToggleSchema.safeParse(request.body);
      if (!parsed.success) throw zodValidationError(parsed);

      const result = await oidcSsoService.setEnforceSsoOnly(
        workspaceId,
        request.user!.id,
        parsed.data.enforceSsoOnly
      );
      return reply.send(result);
    });
  });
}
