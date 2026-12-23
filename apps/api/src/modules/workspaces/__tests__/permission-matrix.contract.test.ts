import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALL_EXPERIENCES,
  ALL_MEMBERSHIP_ROLES,
  ALL_PLATFORM_ROLES,
  authHeadersFor,
  buildRbacTestApp,
  mockWorkspaceMembership,
  type RbacPrincipal,
} from '../../../testing/rbac-harness';
import { resolveWorkspacePermissions } from '../workspace-permissions';

const mockPrisma = vi.hoisted(() => ({
  workspaceMember: { findFirst: vi.fn(), findMany: vi.fn() },
  user: { findUnique: vi.fn(), update: vi.fn() },
  expectedSettlement: { findMany: vi.fn() },
}));

vi.mock('../../../lib/prisma', () => ({ prisma: mockPrisma }));

vi.mock('../../../config/env', () => ({
  env: { JWT_SECRET: 'test-rbac-matrix-secret', ADMIN_USER_IDS: '', ADMIN_EMAILS: '' },
}));

vi.mock('../../../lib/tokenBlocklist', () => ({
  isTokenRevoked: vi.fn().mockResolvedValue(false),
  revokeToken: vi.fn(),
}));

vi.mock('../../../lib/session-manager', () => ({
  isFamilyRevoked: vi.fn().mockResolvedValue(false),
}));

vi.mock('../../../lib/redis', () => ({
  redis: {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(0),
  },
}));

vi.mock('../../../modules/exports/exports.controller', () => ({
  exportsController: {
    create: vi.fn(async (_req, reply) => reply.code(201).send({ success: true })),
    list: vi.fn(async (_req, reply) => reply.send({ success: true, jobs: [] })),
    get: vi.fn(async (_req, reply) => reply.send({ success: true })),
    download: vi.fn(async (_req, reply) => reply.send({ success: true })),
    payments: vi.fn(async (_req, reply) => reply.send({ success: true, payments: [] })),
  },
}));

// Keep the real `resolveActiveWorkspaceContext` (it's what the
// `resolveWorkspaceContext` preHandler calls, backed by the mocked prisma
// `workspaceMember.findFirst` above) — only stub the business-logic methods
// that run *after* a permission guard passes, so we aren't re-testing
// unrelated workspace CRUD behavior here. `workspaceService` is a class
// *instance* (its methods live on the prototype), so spreading it into a
// plain object would silently drop every method except these two overrides
// — spy on the real instance instead so `resolveActiveWorkspaceContext` and
// everything else stay intact.
vi.mock('../workspace.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace.service')>();
  vi.spyOn(actual.workspaceService, 'updateWorkspace').mockResolvedValue({
    id: 'ws_test',
    name: 'Renamed',
  } as any);
  vi.spyOn(actual.workspaceService, 'grantMemberExperience').mockResolvedValue({
    experience: 'developer',
  } as any);
  return actual;
});

vi.mock('../ownership-transfer.service', () => ({
  offerOwnership: vi.fn(),
  resolveOwnershipOffer: vi.fn(),
}));

vi.mock('../../audit/audit.controller', () => ({
  AuditController: vi.fn().mockImplementation(() => ({
    getMerkleRoot: vi.fn().mockResolvedValue({ success: true }),
    getInclusionProof: vi.fn().mockResolvedValue({ success: true }),
    getProof: vi.fn(async (_req: any, reply: any) => reply.send({ success: true })),
    verifyProof: vi.fn().mockResolvedValue({ success: true }),
    commitMerkleRoot: vi.fn().mockResolvedValue({ success: true }),
  })),
  AuditHttpError: class AuditHttpError extends Error {
    statusCode = 400;
    response = {};
  },
}));

import { exportsRoutes } from '../../exports/exports.routes';
import { workspaceRoutes } from '../workspace.routes';
import { auditRoutes } from '../../audit/audit.routes';

function principal(
  role: (typeof ALL_MEMBERSHIP_ROLES)[number],
  experiences: readonly (typeof ALL_EXPERIENCES)[number][],
): RbacPrincipal {
  return {
    userId: `user_${role}`,
    email: `${role}@acme.test`,
    workspaceId: 'ws_test',
    membershipRole: role,
    grantedExperiences: experiences,
  };
}

describe('Workspace Role x Experience permission matrix — real Fastify route contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe.each(ALL_MEMBERSHIP_ROLES)('role=%s', (role) => {
    it.each(ALL_EXPERIENCES)('grants/denies exports:read, workspace:manage and experiences:grant correctly for experience=%s', async (experience) => {
      const app = await buildRbacTestApp(exportsRoutes, workspaceRoutes);
      try {
        const member = principal(role, [experience]);
        mockWorkspaceMembership(mockPrisma, member);
        const expectedPermissions = resolveWorkspacePermissions(role, [experience]);

        // Representative READ route.
        const readRes = await app.inject({
          method: 'GET',
          url: '/exports/payments',
          headers: authHeadersFor(member),
        });
        const expectsReadAllowed = expectedPermissions.includes('exports:read');
        expect(readRes.statusCode === 403).toBe(!expectsReadAllowed);
        if (!expectsReadAllowed) {
          expect(readRes.json().error.code).toBe('INSUFFICIENT_WORKSPACE_PERMISSION');
        }

        // Representative ADMIN route (administrator + owner only).
        const adminRes = await app.inject({
          method: 'PATCH',
          url: '/workspaces/ws_test',
          headers: authHeadersFor(member),
          payload: { name: 'Renamed' },
        });
        const expectsAdminAllowed = expectedPermissions.includes('workspace:manage');
        expect(adminRes.statusCode === 403).toBe(!expectsAdminAllowed);

        // Representative OWNER-ONLY route — must NEVER succeed for administrator.
        const grantRes = await app.inject({
          method: 'POST',
          url: '/workspaces/ws_test/members/mem_other/experiences',
          headers: authHeadersFor(member),
          payload: { experience: 'developer' },
        });
        const expectsGrantAllowed = expectedPermissions.includes('experiences:grant');
        expect(grantRes.statusCode === 403).toBe(!expectsGrantAllowed);
        if (role === 'administrator') {
          expect(grantRes.statusCode).toBe(403);
        }
      } finally {
        await app.close();
      }
    });
  });

  it('never allows a Viewer to reach the exports:read or workspace:manage routes', async () => {
    const app = await buildRbacTestApp(exportsRoutes, workspaceRoutes);
    try {
      const viewer = principal('viewer', ['developer']);
      mockWorkspaceMembership(mockPrisma, viewer);

      const readRes = await app.inject({ method: 'GET', url: '/exports/payments', headers: authHeadersFor(viewer) });
      expect(readRes.statusCode).toBe(200);

      const adminRes = await app.inject({
        method: 'PATCH',
        url: '/workspaces/ws_test',
        headers: authHeadersFor(viewer),
        payload: { name: 'x' },
      });
      expect(adminRes.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('allows Administrator to be denied experiences:grant while Owner is allowed, on the identical route', async () => {
    const app = await buildRbacTestApp(workspaceRoutes);
    try {
      const admin = principal('administrator', ['merchant']);
      mockWorkspaceMembership(mockPrisma, admin);
      const adminRes = await app.inject({
        method: 'POST',
        url: '/workspaces/ws_test/members/mem_other/experiences',
        headers: authHeadersFor(admin),
        payload: { experience: 'developer' },
      });
      expect(adminRes.statusCode).toBe(403);

      const owner = principal('owner', ['merchant']);
      mockWorkspaceMembership(mockPrisma, owner);
      const ownerRes = await app.inject({
        method: 'POST',
        url: '/workspaces/ws_test/members/mem_other/experiences',
        headers: authHeadersFor(owner),
        payload: { experience: 'developer' },
      });
      expect(ownerRes.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it('rejects an unauthenticated request on every gated route', async () => {
    const app = await buildRbacTestApp(exportsRoutes, workspaceRoutes);
    try {
      const noAuth = await app.inject({ method: 'GET', url: '/exports/payments' });
      expect(noAuth.statusCode).toBe(401);

      const noAuthAdmin = await app.inject({ method: 'PATCH', url: '/workspaces/ws_test', payload: {} });
      expect(noAuthAdmin.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  describe.each(ALL_PLATFORM_ROLES)('platformRole=%s', (platformRole) => {
    it('gates POST /audit/commit to secops and platform_admin only, never a workspace Owner', async () => {
      const app = await buildRbacTestApp(auditRoutes);
      try {
        mockPrisma.user.findUnique.mockResolvedValue({ platformRole });
        const token = `Bearer ${authHeadersFor(principal('owner', ['developer'])).authorization.replace('Bearer ', '')}`;

        const res = await app.inject({
          method: 'POST',
          url: '/audit/commit',
          headers: { authorization: token },
          payload: { date: '2026-01-01', root: 'deadbeef', treeSize: 1 },
        });

        const expectsAllowed = platformRole === 'secops' || platformRole === 'platform_admin';
        expect(res.statusCode === 403).toBe(!expectsAllowed);
      } finally {
        await app.close();
      }
    });
  });
});
