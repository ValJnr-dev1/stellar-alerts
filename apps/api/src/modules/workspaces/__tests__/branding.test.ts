import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { requireWorkspacePermission } from '../../../middleware/workspace-auth.middleware';
import { AuthorizationError } from '../../../lib/errors';

const mockPrisma = vi.hoisted(() => ({
  workspace: {
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  workspaceAuditLog: {
    create: vi.fn(),
  },
  workspaceMember: {
    findFirst: vi.fn(),
  },
}));

vi.mock('../../../lib/prisma', () => ({
  prisma: mockPrisma,
}));

describe('workspaceService.updateBranding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('persists branding and records a before/after audit log entry', async () => {
    const { workspaceService } = await import('../workspace.service');
    mockPrisma.workspace.findUnique.mockResolvedValueOnce({
      id: 'ws_1',
      branding: { displayName: 'Old Name', logoUrl: null, supportEmail: null, taxId: null, receiptFooter: null },
    });
    mockPrisma.workspace.update.mockResolvedValueOnce({ id: 'ws_1' });

    const newBranding = {
      displayName: 'New Name',
      logoUrl: 'https://cdn.acme.test/logo.png',
      supportEmail: 'support@acme.test',
      taxId: null,
      receiptFooter: 'Thanks!',
    };

    await workspaceService.updateBranding('ws_1', 'user_1', newBranding);

    expect(mockPrisma.workspace.update).toHaveBeenCalledWith({
      where: { id: 'ws_1' },
      data: { branding: newBranding },
    });
    expect(mockPrisma.workspaceAuditLog.create).toHaveBeenCalledWith({
      data: {
        workspaceId: 'ws_1',
        actorUserId: 'user_1',
        action: 'workspace.branding_updated',
        targetType: 'workspace',
        targetId: 'ws_1',
        metadata: {
          before: { displayName: 'Old Name', logoUrl: null, supportEmail: null, taxId: null, receiptFooter: null },
          after: newBranding,
        },
      },
    });
  });

  it('throws when the workspace does not exist', async () => {
    const { workspaceService } = await import('../workspace.service');
    mockPrisma.workspace.findUnique.mockResolvedValueOnce(null);

    await expect(
      workspaceService.updateBranding('ws_missing', 'user_1', {
        displayName: 'Name',
        logoUrl: null,
        supportEmail: null,
        taxId: null,
        receiptFooter: null,
      }),
    ).rejects.toThrow('Workspace not found.');
    expect(mockPrisma.workspace.update).not.toHaveBeenCalled();
  });
});

describe('branding endpoint authorization (workspace:manage)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('denies a Viewer from updating branding', async () => {
    mockPrisma.workspaceMember.findFirst.mockResolvedValueOnce({
      id: 'mem_viewer',
      userId: 'user_viewer',
      workspaceId: 'ws_1',
      membershipRole: 'viewer',
      status: 'active',
      workspace: { id: 'ws_1', name: 'Acme', type: 'business', status: 'active' },
      experiences: [{ experience: 'merchant' }],
    });

    const guard = requireWorkspacePermission('workspace:manage');
    const req = {
      user: { id: 'user_viewer', email: 'viewer@acme.com' },
      headers: { 'x-workspace-id': 'ws_1' },
      params: {},
    } as unknown as FastifyRequest;

    await expect(guard(req)).rejects.toThrow(AuthorizationError);
  });

  it('denies a Member from updating branding', async () => {
    mockPrisma.workspaceMember.findFirst.mockResolvedValueOnce({
      id: 'mem_member',
      userId: 'user_member',
      workspaceId: 'ws_1',
      membershipRole: 'member',
      status: 'active',
      workspace: { id: 'ws_1', name: 'Acme', type: 'business', status: 'active' },
      experiences: [{ experience: 'merchant' }],
    });

    const guard = requireWorkspacePermission('workspace:manage');
    const req = {
      user: { id: 'user_member', email: 'member@acme.com' },
      headers: { 'x-workspace-id': 'ws_1' },
      params: {},
    } as unknown as FastifyRequest;

    await expect(guard(req)).rejects.toThrow(AuthorizationError);
  });

  it('allows an Administrator to update branding', async () => {
    mockPrisma.workspaceMember.findFirst.mockResolvedValueOnce({
      id: 'mem_admin',
      userId: 'user_admin',
      workspaceId: 'ws_1',
      membershipRole: 'administrator',
      status: 'active',
      workspace: { id: 'ws_1', name: 'Acme', type: 'business', status: 'active' },
      experiences: [{ experience: 'merchant' }],
    });

    const guard = requireWorkspacePermission('workspace:manage');
    const req = {
      user: { id: 'user_admin', email: 'admin@acme.com' },
      headers: { 'x-workspace-id': 'ws_1' },
      params: {},
    } as unknown as FastifyRequest;

    await expect(guard(req)).resolves.toBeUndefined();
  });

  it('allows an Owner to update branding', async () => {
    mockPrisma.workspaceMember.findFirst.mockResolvedValueOnce({
      id: 'mem_owner',
      userId: 'user_owner',
      workspaceId: 'ws_1',
      membershipRole: 'owner',
      status: 'active',
      workspace: { id: 'ws_1', name: 'Acme', type: 'business', status: 'active' },
      experiences: [{ experience: 'merchant' }],
    });

    const guard = requireWorkspacePermission('workspace:manage');
    const req = {
      user: { id: 'user_owner', email: 'owner@acme.com' },
      headers: { 'x-workspace-id': 'ws_1' },
      params: {},
    } as unknown as FastifyRequest;

    await expect(guard(req)).resolves.toBeUndefined();
  });
});
