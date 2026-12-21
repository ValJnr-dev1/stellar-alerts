import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { authenticateHook } from '../../middleware/auth.middleware';
import {
  requireWorkspacePermission,
  resolveWorkspaceContext,
} from '../../middleware/workspace-auth.middleware';
import { AuthorizationError, zodValidationError } from '../../lib/errors';
import { offerOwnership, resolveOwnershipOffer } from './ownership-transfer.service';
import { businessBrandingSchema, normalizeBranding } from './branding.schema';
import { workspaceService } from './workspace.service';

const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(100),
  type: z.enum(['personal', 'business', 'project']).default('personal'),
  initialExperience: z.enum(['freelancer', 'merchant', 'developer', 'soroban']).optional(),
});

const updateWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
});

const updateProfileSchema = z.object({
  displayName: z.string().trim().min(1).max(100).nullable().optional(),
  defaultWorkspaceId: z.string().trim().min(1).optional(),
  completeOnboarding: z.boolean().optional(),
});

const grantExperienceSchema = z.object({
  experience: z.enum(['freelancer', 'merchant', 'developer', 'soroban']),
});

export async function workspaceRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticateHook);

  const transferPath = '/workspaces/:workspaceId/ownership-transfer';
  const transferGuard = {
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    preHandler: async (request: import('fastify').FastifyRequest) => {
      if (request.authMethod !== 'jwt') throw new AuthorizationError('A user session is required.');
      await resolveWorkspaceContext(request);
      const { workspaceId } = request.params as { workspaceId: string };
      if (request.workspaceContext?.workspaceId !== workspaceId) throw new AuthorizationError();
    },
  };

  app.post<{ Params: { workspaceId: string } }>(transferPath, transferGuard, async (request, reply) => {
    const parsed = z.object({
      memberId: z.string().min(1),
      code: z.string().regex(/^\d{6}$/).optional(),
    }).safeParse(request.body);
    if (!parsed.success) throw zodValidationError(parsed);
    const transfer = await offerOwnership(request.params.workspaceId, request.user!.id, parsed.data.memberId, parsed.data.code);
    return reply.code(201).send({ transfer });
  });

  app.get<{ Params: { workspaceId: string } }>(transferPath, transferGuard, async (request) => {
    const transfer = await prisma.workspaceOwnershipTransfer.findFirst({
      where: {
        workspaceId: request.params.workspaceId,
        expiresAt: { gt: new Date() },
        OR: [{ initiatorId: request.user!.id }, { recipientId: request.user!.id }],
      },
    });
    const canOffer = request.workspaceContext?.membershipRole === 'owner';
    const members = canOffer ? await prisma.workspaceMember.findMany({
      where: {
        workspaceId: request.params.workspaceId,
        status: 'active',
        membershipRole: { not: 'owner' },
      },
      select: { id: true, user: { select: { displayName: true, email: true } } },
      orderBy: { createdAt: 'asc' },
    }) : [];
    const user = canOffer ? await prisma.user.findUnique({
      where: { id: request.user!.id }, select: { mfaEnabled: true },
    }) : null;
    return {
      transfer,
      action: transfer ? (transfer.initiatorId === request.user!.id ? 'cancel' : 'accept') : null,
      canOffer,
      requiresTotp: user?.mfaEnabled ?? false,
      members: members.map(({ id, user }) => ({ id, label: user.displayName ?? user.email })),
    };
  });

  app.post<{ Params: { workspaceId: string; id: string } }>(
    transferPath + '/:id', transferGuard, async (request, reply) => {
      const parsed = z.object({ action: z.enum(['accept', 'cancel']) }).safeParse(request.body);
      if (!parsed.success) throw zodValidationError(parsed);
      await resolveOwnershipOffer(request.params.workspaceId, request.params.id, request.user!.id, parsed.data.action);
      return reply.code(204).send();
    },
  );

  // List active workspaces & granted experiences for the authenticated user
  app.get('/workspaces', async (request, reply) => {
    const userId = request.user!.id;
    await workspaceService.ensureDefaultWorkspaceForUser(userId, 'personal');
    const workspaces = await workspaceService.listUserWorkspaces(userId);
    return reply.send({ success: true, workspaces });
  });

  // Create a new workspace (creator becomes Owner)
  app.post('/workspaces', async (request, reply) => {
    const parsed = createWorkspaceSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        success: false,
        error: 'VALIDATION_ERROR',
        details: parsed.error.flatten(),
      });
    }

    const workspace = await workspaceService.createWorkspace(request.user!.id, parsed.data);
    return reply.status(201).send({ success: true, workspace });
  });

  // Update workspace settings (requires workspace:manage)
  app.patch<{ Params: { workspaceId: string } }>(
    '/workspaces/:workspaceId',
    { preHandler: [resolveWorkspaceContext, requireWorkspacePermission('workspace:manage')] },
    async (request, reply) => {
      const parsed = updateWorkspaceSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          success: false,
          error: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
        });
      }

      const workspace = await workspaceService.updateWorkspace(
        request.params.workspaceId,
        request.user!.id,
        parsed.data,
      );
      return reply.send({ success: true, workspace });
    },
  );

  // Update business branding (requires workspace:manage)
  app.patch<{ Params: { workspaceId: string } }>(
    '/workspaces/:workspaceId/branding',
    { preHandler: [resolveWorkspaceContext, requireWorkspacePermission('workspace:manage')] },
    async (request, reply) => {
      const parsed = businessBrandingSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          success: false,
          error: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
        });
      }

      const workspace = await workspaceService.updateBranding(
        request.params.workspaceId,
        request.user!.id,
        normalizeBranding(parsed.data),
      );
      return reply.send({ success: true, workspace });
    },
  );

  // Owner-only: grant an additional experience to a workspace member
  app.post<{ Params: { workspaceId: string; memberId: string } }>(
    '/workspaces/:workspaceId/members/:memberId/experiences',
    { preHandler: [resolveWorkspaceContext, requireWorkspacePermission('experiences:grant')] },
    async (request, reply) => {
      const parsed = grantExperienceSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          success: false,
          error: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
        });
      }

      const grant = await workspaceService.grantMemberExperience(
        request.params.workspaceId,
        request.params.memberId,
        parsed.data.experience,
        request.user!.id,
      );
      return reply.status(201).send({ success: true, grant });
    },
  );

  app.get<{ Params: { workspaceId: string } }>(
    '/workspaces/:workspaceId/experience-grants',
    { preHandler: [resolveWorkspaceContext] },
    async (request, reply) => {
      const { workspaceId } = request.params;
      const members = await prisma.workspaceMember.findMany({
        where: {
          workspaceId,
          status: 'active',
          ...(request.workspaceContext!.permissions.includes('experiences:grant') ? {} : { userId: request.user!.id }),
        },
        select: {
          id: true,
          membershipRole: true,
          user: { select: { displayName: true, email: true } },
          experiences: { select: { experience: true } },
        },
        orderBy: { createdAt: 'asc' },
      });
      return reply.send({ members });
    },
  );

  app.get<{
    Params: { workspaceId: string };
    Querystring: {
      limit?: string;
      cursor?: string;
      action?: string;
      actorUserId?: string;
      from?: string;
      to?: string;
    };
  }>(
    '/workspaces/:workspaceId/audit-logs',
    { preHandler: [resolveWorkspaceContext, requireWorkspacePermission('members:manage')] },
    async (request, reply) => {
      if (request.workspaceContext?.workspaceId !== request.params.workspaceId) {
        throw new AuthorizationError();
      }
      const querySchema = z.object({
        limit: z.coerce.number().int().min(1).max(100).optional(),
        cursor: z.string().trim().min(1).optional(),
        action: z.string().trim().min(1).max(64).optional(),
        actorUserId: z.string().trim().min(1).optional(),
        from: z.string().datetime().optional(),
        to: z.string().datetime().optional(),
      });
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success) throw zodValidationError(parsed);

      const result = await workspaceService.listAuditLogs(request.params.workspaceId, {
        limit: parsed.data.limit,
        cursor: parsed.data.cursor,
        action: parsed.data.action,
        actorUserId: parsed.data.actorUserId,
        from: parsed.data.from ? new Date(parsed.data.from) : undefined,
        to: parsed.data.to ? new Date(parsed.data.to) : undefined,
      });

      return reply.send({ success: true, ...result });
    },
  );

  app.put<{ Params: { workspaceId: string; memberId: string } }>(
    '/workspaces/:workspaceId/members/:memberId/experiences',
    { preHandler: [resolveWorkspaceContext, requireWorkspacePermission('experiences:grant')] },
    async (request, reply) => {
      const parsed = z.object({ experiences: z.array(grantExperienceSchema.shape.experience).max(4) })
        .safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ success: false, error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
      }
      const { workspaceId, memberId } = request.params;
      const grants = await syncMemberExperiences(workspaceId, memberId, request.user!.id, parsed.data.experiences);
      return reply.send({ success: true, ...grants });
    },
  );

  // Update authenticated user's profile & onboarding completion state
  app.patch('/users/me/profile', async (request, reply) => {
    const parsed = updateProfileSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        success: false,
        error: 'VALIDATION_ERROR',
        details: parsed.error.flatten(),
      });
    }

    const userId = request.user!.id;

    // Validate membership if setting a new defaultWorkspaceId
    if (parsed.data.defaultWorkspaceId) {
      await workspaceService.resolveActiveWorkspaceContext(userId, parsed.data.defaultWorkspaceId);
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        ...(parsed.data.displayName !== undefined ? { displayName: parsed.data.displayName } : {}),
        ...(parsed.data.defaultWorkspaceId ? { defaultWorkspaceId: parsed.data.defaultWorkspaceId } : {}),
        ...(parsed.data.completeOnboarding ? { onboardingCompletedAt: new Date() } : {}),
      },
      select: {
        id: true,
        email: true,
        displayName: true,
        platformRole: true,
        defaultWorkspaceId: true,
        onboardingCompletedAt: true,
      },
    });

    return reply.send({ success: true, user: updated });
  });
}
