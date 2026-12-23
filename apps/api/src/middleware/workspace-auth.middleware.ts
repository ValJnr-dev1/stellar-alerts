import { FastifyRequest } from 'fastify';
import { prisma } from '../lib/prisma';
import { env } from '../config/env';
import { AuthenticationError, AuthorizationError } from '../lib/errors';
import {
  hasAllWorkspacePermissions,
  type PlatformRole,
  type WorkspacePermission,
} from '../modules/workspaces/workspace-permissions';
import {
  workspaceService,
  type ResolvedWorkspaceContext,
} from '../modules/workspaces/workspace.service';

declare module 'fastify' {
  interface FastifyRequest {
    workspaceContext?: ResolvedWorkspaceContext;
    platformRole?: PlatformRole;
  }
}

function parseCsvSet(raw: string | undefined): Set<string> {
  return new Set(
    (raw || '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
}

function extractRequestedWorkspaceId(request: FastifyRequest): string | undefined {
  const header = request.headers['x-workspace-id'];
  const params = (request.params ?? {}) as Record<string, unknown>;
  if (typeof params.workspaceId === 'string' && params.workspaceId.trim().length > 0) {
    if (header !== undefined && header !== params.workspaceId) {
      throw new AuthorizationError('Workspace header must match the route workspace.', 'WORKSPACE_MISMATCH');
    }
    return params.workspaceId.trim();
  }
  return typeof header === 'string' && header.trim() ? header.trim() : undefined;
}

/**
 * Resolves the authenticated user's active workspace membership, role,
 * granted experiences, and effective permissions from the database.
 */
export async function resolveWorkspaceContext(request: FastifyRequest): Promise<void> {
  if (!request.user) {
    throw new AuthenticationError('Authentication required.', 'AUTH_REQUIRED');
  }

  const requestedWorkspaceId = extractRequestedWorkspaceId(request);
  request.workspaceContext = await workspaceService.resolveActiveWorkspaceContext(
    request.user.id,
    requestedWorkspaceId,
  );
}

/**
 * Enforces workspace-level permissions on BOTH session-JWT and API-key requests.
 * Resolves workspace membership dynamically so revoked access takes effect immediately.
 */
export function requireWorkspacePermission(...required: WorkspacePermission[]) {
  return async function workspacePermissionGuard(request: FastifyRequest): Promise<void> {
    if (!request.user) {
      throw new AuthenticationError('Authentication required.', 'AUTH_REQUIRED');
    }

    if (!request.workspaceContext) {
      await resolveWorkspaceContext(request);
    }

    const ctx = request.workspaceContext!;
    if (!hasAllWorkspacePermissions(ctx.permissions, required)) {
      const missing = required.filter((p) => !ctx.permissions.includes(p));
      throw new AuthorizationError(
        `Missing required workspace permission(s): ${missing.join(', ')}.`,
        'INSUFFICIENT_WORKSPACE_PERMISSION',
      );
    }
  };
}

/**
 * Resolves a user's effective internal platform role. The ADMIN_USER_IDS /
 * ADMIN_EMAILS bootstrap allowlist maps to 'platform_admin'; otherwise the
 * persisted `User.platformRole` is used, and anything other than 'secops' or
 * 'platform_admin' collapses to 'user'.
 */
export async function resolveEffectivePlatformRole(
  userId: string,
  email?: string | null,
): Promise<PlatformRole> {
  const normalizedEmail = email?.toLowerCase();

  // Bootstrap allowlist maps to platform_admin for initial deployments
  const allowedIds = parseCsvSet(env.ADMIN_USER_IDS);
  const allowedEmails = parseCsvSet(env.ADMIN_EMAILS);
  const isEnvAdmin =
    (Boolean(userId) && allowedIds.has(userId.toLowerCase())) ||
    (Boolean(normalizedEmail) && allowedEmails.has(normalizedEmail as string));

  if (isEnvAdmin) return 'platform_admin';

  if (typeof prisma.user?.findUnique === 'function') {
    const dbUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { platformRole: true },
    });
    const rawRole = dbUser?.platformRole;
    if (rawRole === 'secops' || rawRole === 'platform_admin') {
      return rawRole;
    }
  }

  return 'user';
}

/**
 * Enforces internal platform-level roles ('secops' | 'platform_admin') for
 * internal operational endpoints (e.g. /admin/*, POST /audit/commit, /internal/*).
 *
 * Customer workspace Owners/Admins can NEVER self-grant internal platform roles.
 * Preserves bootstrap compatibility with ADMIN_USER_IDS / ADMIN_EMAILS env vars.
 */
export function requirePlatformRole(
  allowedRoles: readonly PlatformRole[],
  options?: { errorCode?: string; errorMessage?: string },
) {
  return async function platformRoleGuard(request: FastifyRequest): Promise<void> {
    if (!request.user) {
      throw new AuthenticationError('Authentication required.', 'AUTH_REQUIRED');
    }

    const effectiveRole = await resolveEffectivePlatformRole(request.user.id, request.user.email);
    request.platformRole = effectiveRole;

    if (!allowedRoles.includes(effectiveRole)) {
      throw new AuthorizationError(
        options?.errorMessage ?? 'Internal platform privileges required.',
        options?.errorCode ?? 'PLATFORM_ROLE_REQUIRED',
      );
    }
  };
}
