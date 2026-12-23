import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateHook } from '../../middleware/auth.middleware';
import {
  requireWorkspacePermission,
  resolveWorkspaceContext,
} from '../../middleware/workspace-auth.middleware';
import { accountController } from './account.controller';
import { apiKeysService } from './api-keys.service';
import { zodValidationError } from '../../lib/errors';
import { ScopeMatrix, type ScopeName } from '../auth/api-key-rbac';

const SCOPE_NAMES = Object.keys(ScopeMatrix) as [ScopeName, ...ScopeName[]];

/**
 * Account lifecycle routes — all require authentication.
 *
 * GET    /account/export              — export all user data (JSON or ?format=csv)
 * DELETE /account                     — permanently delete the account
 *
 * Workspace-scoped API key management (issue #1085):
 * GET    /workspaces/:workspaceId/api-keys              — list keys (api_keys:read)
 * POST   /workspaces/:workspaceId/api-keys              — create key (api_keys:manage)
 * DELETE /workspaces/:workspaceId/api-keys/:keyId       — revoke key (api_keys:manage)
 */
export async function accountRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticateHook);

  app.get('/account/export', accountController.exportAccount.bind(accountController));
  app.delete('/account', accountController.deleteAccount.bind(accountController));

  // ── Workspace-scoped API key CRUD ───────────────────────────────────────────

  const createApiKeySchema = z.object({
    name: z.string().trim().min(1).max(100),
    scopes: z.array(z.enum(SCOPE_NAMES)).min(1),
    expiresAt: z.string().datetime().optional(),
  });

  /**
   * GET /workspaces/:workspaceId/api-keys
   * List all API keys for a workspace. Requires api_keys:read permission.
   */
  app.get<{ Params: { workspaceId: string } }>(
    '/workspaces/:workspaceId/api-keys',
    {
      preHandler: [
        async (request) => { await resolveWorkspaceContext(request); },
        requireWorkspacePermission('api_keys:read'),
      ],
    },
    async (request, reply) => {
      const { workspaceId } = request.params;
      const keys = await apiKeysService.listKeys(request.user!.id, workspaceId);
      return reply.status(200).send({ success: true, keys });
    },
  );

  /**
   * POST /workspaces/:workspaceId/api-keys
   * Create a new workspace-scoped API key. Requires api_keys:manage.
   * Returns the key record + the raw secret exactly once.
   */
  app.post<{ Params: { workspaceId: string } }>(
    '/workspaces/:workspaceId/api-keys',
    {
      preHandler: [
        async (request) => { await resolveWorkspaceContext(request); },
        requireWorkspacePermission('api_keys:manage'),
      ],
    },
    async (request, reply) => {
      const parsed = createApiKeySchema.safeParse(request.body);
      if (!parsed.success) throw zodValidationError(parsed);

      const { workspaceId } = request.params;
      const { name, scopes, expiresAt } = parsed.data;

      const result = await apiKeysService.createKey({
        userId: request.user!.id,
        workspaceId,
        name,
        scopes: scopes as ScopeName[],
        expiresAt: expiresAt ? new Date(expiresAt) : undefined,
      });

      return reply.status(201).send({ success: true, key: result.key, secret: result.secret });
    },
  );

  /**
   * DELETE /workspaces/:workspaceId/api-keys/:keyId
   * Revoke (deactivate) a workspace API key. Requires api_keys:manage.
   */
  app.delete<{ Params: { workspaceId: string; keyId: string } }>(
    '/workspaces/:workspaceId/api-keys/:keyId',
    {
      preHandler: [
        async (request) => { await resolveWorkspaceContext(request); },
        requireWorkspacePermission('api_keys:manage'),
      ],
    },
    async (request, reply) => {
      const { workspaceId, keyId } = request.params;
      const key = await apiKeysService.revokeKey(keyId, request.user!.id, workspaceId);
      return reply.status(200).send({ success: true, key });
    },
  );
}
import { FastifyInstance } from 'fastify';
import { authenticateHook } from '../../middleware/auth.middleware';
import { accountController } from './account.controller';

/**
 * Account lifecycle routes — all require authentication.
 *
 * GET    /account/export   — export all user data (JSON or ?format=csv)
 * DELETE /account          — permanently delete the account and all its data
 */
export async function accountRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticateHook);

  app.get('/account/export', accountController.exportAccount.bind(accountController));
  app.delete('/account', accountController.deleteAccount.bind(accountController));
}
