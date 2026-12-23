/**
 * Reusable helpers for exercising the workspace RBAC (Role x Experience)
 * authorization matrix with real Fastify `app.inject()` calls, instead of
 * calling guards directly. Keeps the permission-matrix contract test (and
 * any future route-level RBAC test) honest about what actually runs on a
 * request, not just what the guard function does in isolation.
 */
import Fastify, { FastifyInstance } from 'fastify';
import { vi } from 'vitest';
import type {
  ExperienceId,
  MembershipRole,
  PlatformRole,
  WorkspaceType,
} from '../modules/workspaces/workspace-permissions';
import { AppError } from '../lib/errors';
import { generateSessionToken } from '../utils/jwt';

export interface MockMembershipOptions {
  memberId?: string;
  userId?: string;
  workspaceId?: string;
  workspaceType?: WorkspaceType;
  membershipRole: MembershipRole;
  grantedExperiences: readonly ExperienceId[];
}

/** Shapes a fake Prisma `workspaceMember.findFirst` result, matching the
 * shape `workspaceService.resolveActiveWorkspaceContext` expects. */
export function buildMockMembership(options: MockMembershipOptions) {
  const {
    memberId = 'mem_test',
    userId = 'user_test',
    workspaceId = 'ws_test',
    workspaceType = 'business',
    membershipRole,
    grantedExperiences,
  } = options;

  return {
    id: memberId,
    userId,
    workspaceId,
    membershipRole,
    status: 'active',
    workspace: { id: workspaceId, name: 'Test Workspace', type: workspaceType, status: 'active' },
    experiences: grantedExperiences.map((experience) => ({ experience })),
  };
}

export interface RbacPrincipal {
  userId: string;
  email: string;
  workspaceId: string;
  membershipRole: MembershipRole;
  grantedExperiences: readonly ExperienceId[];
  workspaceType?: WorkspaceType;
  platformRole?: PlatformRole;
}

/** Builds a signed session JWT + the `X-Workspace-Id` header for a principal. */
export function authHeadersFor(principal: RbacPrincipal): Record<string, string> {
  const token = generateSessionToken({ id: principal.userId, email: principal.email });
  return {
    authorization: `Bearer ${token}`,
    'x-workspace-id': principal.workspaceId,
  };
}

/** Builds a minimal Fastify instance with the same error envelope the real
 * app uses, registers the given route plugin(s), and returns it ready. */
export async function buildRbacTestApp(
  ...registerRoutes: Array<(app: FastifyInstance) => Promise<void>>
): Promise<FastifyInstance> {
  const app = Fastify();
  app.setErrorHandler((err: Error, _req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message } });
    }
    return reply.status(500).send({ error: { code: 'INTERNAL', message: err.message } });
  });
  for (const register of registerRoutes) {
    await app.register(register);
  }
  await app.ready();
  return app;
}

/** Sets `prisma.workspaceMember.findFirst` (and optionally `.findMany`) to
 * resolve the given principal's membership for the duration of a test. */
export function mockWorkspaceMembership(
  mockPrisma: { workspaceMember: { findFirst: ReturnType<typeof vi.fn>; findMany?: ReturnType<typeof vi.fn> } },
  principal: RbacPrincipal,
): void {
  mockPrisma.workspaceMember.findFirst.mockResolvedValue(
    buildMockMembership({
      userId: principal.userId,
      workspaceId: principal.workspaceId,
      workspaceType: principal.workspaceType,
      membershipRole: principal.membershipRole,
      grantedExperiences: principal.grantedExperiences,
    }),
  );
}

export const ALL_MEMBERSHIP_ROLES: readonly MembershipRole[] = [
  'owner',
  'administrator',
  'member',
  'viewer',
];

export const ALL_EXPERIENCES: readonly ExperienceId[] = [
  'freelancer',
  'merchant',
  'developer',
  'soroban',
];

export const ALL_PLATFORM_ROLES: readonly PlatformRole[] = ['user', 'secops', 'platform_admin'];
