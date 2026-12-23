import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import {
  defaultExperienceForWorkspaceType,
  resolveWorkspacePermissions,
} from '../workspace-permissions';
import {
  requirePlatformRole,
  requireWorkspacePermission,
} from '../../../middleware/workspace-auth.middleware';
import { AuthorizationError } from '../../../lib/errors';

const mockPrisma = vi.hoisted(() => ({
  user: {
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  workspaceMember: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
}));

vi.mock('../../../lib/prisma', () => ({
  prisma: mockPrisma,
}));

vi.mock('../../../config/env', () => ({
  env: {
    ADMIN_USER_IDS: '',
    ADMIN_EMAILS: '',
  },
}));

describe('Workspace Role × Experience Permissions', () => {
  it('grants read-only domain permissions to Viewer and read+write to Member', () => {
    const viewerPerms = resolveWorkspacePermissions('viewer', ['freelancer']);
    expect(viewerPerms).toContain('wallets:read');
    expect(viewerPerms).toContain('payments:read');
    expect(viewerPerms).toContain('exports:read');
    expect(viewerPerms).not.toContain('wallets:manage');
    expect(viewerPerms).not.toContain('api_keys:read');

    const memberPerms = resolveWorkspacePermissions('member', ['freelancer']);
    expect(memberPerms).toContain('wallets:manage');
    expect(memberPerms).toContain('receipts:manage');
    expect(memberPerms).toContain('exports:read');
    expect(memberPerms).not.toContain('members:invite');
    expect(memberPerms).not.toContain('experiences:grant');
  });

  it('allows Administrator to invite members but reserves experiences:grant for Owner', () => {
    const adminPerms = resolveWorkspacePermissions('administrator', ['merchant']);
    expect(adminPerms).toContain('members:invite');
    expect(adminPerms).toContain('members:manage');
    expect(adminPerms).not.toContain('experiences:grant');
    expect(adminPerms).not.toContain('api_keys:manage');

    const ownerPerms = resolveWorkspacePermissions('owner', ['merchant']);
    expect(ownerPerms).toContain('experiences:grant');
    expect(ownerPerms).toContain('workspace:manage');
  });

  it('maps workspace types to default experiences cleanly', () => {
    expect(defaultExperienceForWorkspaceType('personal')).toBe('freelancer');
    expect(defaultExperienceForWorkspaceType('business')).toBe('merchant');
    expect(defaultExperienceForWorkspaceType('project')).toBe('developer');
  });
});

describe('Workspace & Platform Authorization Middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects cross-workspace access when user has no active membership in requested workspace', async () => {
    mockPrisma.workspaceMember.findFirst.mockResolvedValueOnce(null);

    const guard = requireWorkspacePermission('wallets:read');
    const req = {
      user: { id: 'user_a', email: 'a@example.com' },
      headers: { 'x-workspace-id': 'ws_other' },
      params: {},
    } as unknown as FastifyRequest;

    await expect(guard(req)).rejects.toThrow(AuthorizationError);
  });

  it('rejects Administrator attempting to grant experiences (Owner-only)', async () => {
    mockPrisma.workspaceMember.findFirst.mockResolvedValueOnce({
      id: 'mem_admin',
      userId: 'user_admin',
      workspaceId: 'ws_1',
      membershipRole: 'administrator',
      status: 'active',
      workspace: { id: 'ws_1', name: 'Acme', type: 'business', status: 'active' },
      experiences: [{ experience: 'merchant' }],
    });

    const guard = requireWorkspacePermission('experiences:grant');
    const req = {
      user: { id: 'user_admin', email: 'admin@acme.com' },
      headers: { 'x-workspace-id': 'ws_1' },
      params: {},
    } as unknown as FastifyRequest;

    await expect(guard(req)).rejects.toThrow(/experiences:grant/);
  });

  it('blocks customer Owners from accessing internal SecOps endpoints', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({ platformRole: 'user' });

    const guard = requirePlatformRole(['secops', 'platform_admin']);
    const req = {
      user: { id: 'user_owner', email: 'owner@acme.com' },
      headers: {},
    } as unknown as FastifyRequest;

    await expect(guard(req)).rejects.toThrow(AuthorizationError);
  });

  it('allows internal SecOps staff through platform role guard', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({ platformRole: 'secops' });

    const guard = requirePlatformRole(['secops', 'platform_admin']);
    const req = {
      user: { id: 'staff_secops', email: 'secops@stellaralerts.io' },
      headers: {},
    } as unknown as FastifyRequest;

    await expect(guard(req)).resolves.toBeUndefined();
    expect(req.platformRole).toBe('secops');
  });
});
