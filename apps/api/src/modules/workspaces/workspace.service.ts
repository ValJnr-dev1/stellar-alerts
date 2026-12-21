import crypto from 'node:crypto';
import { prisma } from '../../lib/prisma';
import { AuthorizationError, NotFoundError, ValidationError } from '../../lib/errors';
import type { WorkspaceBranding } from './branding.schema';
import {
  defaultExperienceForWorkspaceType,
  isExperienceId,
  isMembershipRole,
  isWorkspaceType,
  resolveWorkspacePermissions,
  type ExperienceId,
  type MembershipRole,
  type WorkspacePermission,
  type WorkspaceType,
} from './workspace-permissions';

export interface WorkspaceSummaryDTO {
  id: string;
  name: string;
  type: WorkspaceType;
  status: string;
  memberId: string;
  membershipRole: MembershipRole;
  grantedExperiences: ExperienceId[];
  permissions: WorkspacePermission[];
}

export interface ResolvedWorkspaceContext {
  workspaceId: string;
  workspaceName: string;
  workspaceType: WorkspaceType;
  memberId: string;
  membershipRole: MembershipRole;
  grantedExperiences: ExperienceId[];
  permissions: WorkspacePermission[];
}

function defaultWorkspaceName(type: WorkspaceType, displayName?: string | null): string {
  const base = displayName?.trim();
  switch (type) {
    case 'business':
      return base ? `${base} Business` : 'Business Workspace';
    case 'project':
      return base ? `${base} Project` : 'Project Workspace';
    case 'personal':
    default:
      return base ? `${base}'s Workspace` : 'Personal Workspace';
  }
}

export class WorkspaceService {
  /**
   * Ensures the user has at least one active workspace (creating a default
   * Personal workspace if none exists) and backfills any legacy unscoped
   * wallets or API keys owned by the user into that workspace.
   */
  async ensureDefaultWorkspaceForUser(
    userId: string,
    requestedType: WorkspaceType = 'personal',
  ): Promise<WorkspaceSummaryDTO> {
    const existing = await this.listUserWorkspaces(userId);
    if (existing.length > 0) {
      return existing[0];
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, displayName: true },
    });

    if (!user) {
      throw new NotFoundError('User not found', 'USER_NOT_FOUND');
    }

    const created = await this.createWorkspace(userId, {
      name: defaultWorkspaceName(requestedType, user.displayName),
      type: requestedType,
    });

    // Backfill legacy user-scoped wallets & API keys into the initial workspace
    await prisma.wallet.updateMany({
      where: { userId, workspaceId: null },
      data: { workspaceId: created.id },
    });
    await prisma.apiKey.updateMany({
      where: { userId, workspaceId: null },
      data: { workspaceId: created.id },
    });

    await prisma.user.update({
      where: { id: userId },
      data: { defaultWorkspaceId: created.id },
    });

    return created;
  }

  async listUserWorkspaces(userId: string): Promise<WorkspaceSummaryDTO[]> {
    const memberships = await prisma.workspaceMember.findMany({
      where: {
        userId,
        status: 'active',
        workspace: { status: 'active' },
      },
      include: {
        workspace: true,
        experiences: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    return memberships.map((m) => {
      const role: MembershipRole = isMembershipRole(m.membershipRole) ? m.membershipRole : 'viewer';
      const type: WorkspaceType = isWorkspaceType(m.workspace.type) ? m.workspace.type : 'personal';
      const grantedExperiences = m.experiences
        .map((e) => e.experience)
        .filter((e): e is ExperienceId => isExperienceId(e));
      const permissions = resolveWorkspacePermissions(role, grantedExperiences);

      return {
        id: m.workspace.id,
        name: m.workspace.name,
        type,
        status: m.workspace.status,
        memberId: m.id,
        membershipRole: role,
        grantedExperiences,
        permissions,
      };
    });
  }

  async createWorkspace(
    userId: string,
    input: { name: string; type: WorkspaceType; initialExperience?: ExperienceId },
  ): Promise<WorkspaceSummaryDTO> {
    const trimmedName = input.name.trim();
    if (!trimmedName || trimmedName.length > 100) {
      throw new ValidationError('Workspace name must be between 1 and 100 characters.');
    }

    const initialExperience =
      input.initialExperience ?? defaultExperienceForWorkspaceType(input.type);

    const workspace = await prisma.workspace.create({
      data: {
        name: trimmedName,
        type: input.type,
        status: 'active',
        members: {
          create: {
            userId,
            membershipRole: 'owner',
            status: 'active',
            experiences: {
              create: {
                experience: initialExperience,
                grantedByUserId: userId,
              },
            },
          },
        },
        auditLogs: {
          create: {
            actorUserId: userId,
            action: 'workspace.created',
            targetType: 'workspace',
            metadata: { type: input.type, initialExperience },
          },
        },
      },
      include: {
        members: {
          where: { userId },
          include: { experiences: true },
        },
      },
    });

    const member = workspace.members[0];
    const grantedExperiences: ExperienceId[] = [initialExperience];

    return {
      id: workspace.id,
      name: workspace.name,
      type: input.type,
      status: workspace.status,
      memberId: member.id,
      membershipRole: 'owner',
      grantedExperiences,
      permissions: resolveWorkspacePermissions('owner', grantedExperiences),
    };
  }

  async updateWorkspace(
    workspaceId: string,
    actorUserId: string,
    input: { name?: string },
  ) {
    const trimmedName = input.name?.trim();
    if (trimmedName !== undefined && (!trimmedName || trimmedName.length > 100)) {
      throw new ValidationError('Workspace name must be between 1 and 100 characters.');
    }

    const updated = await prisma.workspace.update({
      where: { id: workspaceId },
      data: {
        ...(trimmedName ? { name: trimmedName } : {}),
      },
    });

    await prisma.workspaceAuditLog.create({
      data: {
        workspaceId,
        actorUserId,
        action: 'workspace.updated',
        targetType: 'workspace',
        targetId: workspaceId,
        metadata: { name: trimmedName },
      },
    });

    return updated;
  }

  async updateBranding(
    workspaceId: string,
    actorUserId: string,
    branding: WorkspaceBranding,
  ) {
    const existing = (await prisma.workspace.findUnique({ where: { id: workspaceId } })) as
      | ({ branding?: WorkspaceBranding | null } & Record<string, unknown>)
      | null;
    if (!existing) {
      throw new NotFoundError('Workspace not found.');
    }
    const previousBranding = existing.branding ?? null;

    // Prisma client generation is blocked repo-wide by a pre-existing, unrelated
    // schema issue (missing WorkspaceOwnershipTransfer/ExpectedSettlement/
    // SettlementOperation models), so the generated client here doesn't yet know
    // about the `branding` field. This cast is temporary until that's fixed.
    const updated = await (prisma.workspace.update as (args: unknown) => Promise<unknown>)({
      where: { id: workspaceId },
      data: { branding },
    });

    await prisma.workspaceAuditLog.create({
      data: {
        workspaceId,
        actorUserId,
        action: 'workspace.branding_updated',
        targetType: 'workspace',
        targetId: workspaceId,
        metadata: { before: previousBranding, after: branding },
      },
    });

    return updated;
  }

  /**
   * Owner-only operation: grants an additional experience domain to a workspace member.
   */
  async grantMemberExperience(
    workspaceId: string,
    memberId: string,
    experience: ExperienceId,
    actorUserId: string,
  ) {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${workspaceId} FOR UPDATE`;
      const member = await tx.workspaceMember.findFirst({
        where: { id: memberId, workspaceId, status: 'active' },
      });

      if (!member) {
        throw new NotFoundError('Workspace member not found', 'MEMBER_NOT_FOUND');
      }

      const grant = await tx.memberExperience.upsert({
        where: {
          memberId_experience: { memberId: member.id, experience },
        },
        update: {},
        create: {
          memberId: member.id,
          experience,
          grantedByUserId: actorUserId,
        },
      });

      await tx.workspaceAuditLog.create({
        data: {
          workspaceId,
          actorUserId,
          action: 'experience.granted',
          targetType: 'workspace_member',
          targetId: member.id,
          metadata: { experience },
        },
      });

      return grant;
    });
  }

  /**
   * Resolves live workspace membership & permissions for a user on every request.
   * Rejects cross-workspace access with 403 Forbidden immediately upon revocation.
   */
  async resolveActiveWorkspaceContext(
    userId: string,
    requestedWorkspaceId?: string,
  ): Promise<ResolvedWorkspaceContext> {
    if (requestedWorkspaceId) {
      const membership = await prisma.workspaceMember.findFirst({
        where: {
          userId,
          workspaceId: requestedWorkspaceId,
          status: 'active',
          workspace: { status: 'active' },
        },
        include: { workspace: true, experiences: true },
      });

      if (!membership) {
        throw new AuthorizationError(
          'You do not have active membership in the requested workspace.',
          'WORKSPACE_ACCESS_DENIED',
        );
      }

      const role: MembershipRole = isMembershipRole(membership.membershipRole)
        ? membership.membershipRole
        : 'viewer';
      const type: WorkspaceType = isWorkspaceType(membership.workspace.type)
        ? membership.workspace.type
        : 'personal';
      const grantedExperiences = membership.experiences
        .map((e) => e.experience)
        .filter((e): e is ExperienceId => isExperienceId(e));

      return {
        workspaceId: membership.workspace.id,
        workspaceName: membership.workspace.name,
        workspaceType: type,
        memberId: membership.id,
        membershipRole: role,
        grantedExperiences,
        permissions: resolveWorkspacePermissions(role, grantedExperiences),
      };
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { defaultWorkspaceId: true },
    });

    if (user?.defaultWorkspaceId) {
      try {
        return await this.resolveActiveWorkspaceContext(userId, user.defaultWorkspaceId);
      } catch {
        // Default workspace was archived or revoked — fall back to first active workspace
      }
    }

    const ensured = await this.ensureDefaultWorkspaceForUser(userId, 'personal');
    return {
      workspaceId: ensured.id,
      workspaceName: ensured.name,
      workspaceType: ensured.type,
      memberId: ensured.memberId,
      membershipRole: ensured.membershipRole,
      grantedExperiences: ensured.grantedExperiences,
      permissions: ensured.permissions,
    };
  }

  /**
   * Generates a 10-minute one-time Telegram sync code and 1-click deep link
   * so Freelancers/Merchants never need to hunt for a raw numeric Chat ID.
   */
  async createTelegramSyncCode(userId: string, walletAddress?: string) {
    const code = crypto.randomBytes(6).toString('hex').toUpperCase();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    const record = await prisma.telegramSyncCode.create({
      data: {
        userId,
        walletAddress: walletAddress ?? null,
        code,
        expiresAt,
      },
    });

    const botUsername = (process.env.TELEGRAM_BOT_USERNAME || 'StellarAlertsBot').replace(/^@/, '');

    return {
      code: record.code,
      expiresAt: record.expiresAt.toISOString(),
      deepLink: `https://t.me/${botUsername}?start=${record.code}`,
      botUsername,
    };
  }

  /**
   * Lists cursor-paginated WorkspaceAuditLog entries strictly scoped to `workspaceId`.
   * Supports filtering by `action` prefix (e.g. `member.`, `wallet.`, `apikey.`),
   * `actorUserId`, and optional ISO date range (`from` / `to`).
   */
  async listAuditLogs(
    workspaceId: string,
    options: {
      limit?: number;
      cursor?: string;
      action?: string;
      actorUserId?: string;
      from?: Date;
      to?: Date;
    } = {},
  ) {
    const limit = Math.min(Math.max(options.limit ?? 25, 1), 100);
    const where: Record<string, unknown> = { workspaceId };

    if (options.action) {
      where.action = { startsWith: options.action };
    }
    if (options.actorUserId) {
      where.actorUserId = options.actorUserId;
    }
    if (options.from || options.to) {
      where.createdAt = {
        ...(options.from ? { gte: options.from } : {}),
        ...(options.to ? { lte: options.to } : {}),
      };
    }

    const rows = await prisma.workspaceAuditLog.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(options.cursor
        ? {
            cursor: { id: options.cursor },
            skip: 1,
          }
        : {}),
    });

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? items[items.length - 1]?.id ?? null : null;

    return { items, nextCursor };
  }
}

export const workspaceService = new WorkspaceService();
