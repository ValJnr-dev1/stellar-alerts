import { prisma } from '../../lib/prisma';
import { AuthorizationError, NotFoundError, ValidationError } from '../../lib/errors';
import type { ExperienceId } from './workspace-permissions';

export async function syncMemberExperiences(
  workspaceId: string,
  memberId: string,
  actorUserId: string,
  experiences: ExperienceId[],
) {
  return prisma.$transaction(async (tx) => {
    // Serialize grant changes on the workspace, including concurrent owner edits.
    await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${workspaceId} FOR UPDATE`;
    const actor = await tx.workspaceMember.findFirst({
      where: { workspaceId, userId: actorUserId, status: 'active', workspace: { status: 'active' } },
    });
    if (actor?.membershipRole !== 'owner') {
      throw new AuthorizationError('Only the workspace owner can manage grants.', 'INSUFFICIENT_WORKSPACE_PERMISSION');
    }
    const member = await tx.workspaceMember.findFirst({
      where: { id: memberId, workspaceId, status: 'active' },
      include: { experiences: true },
    });
    if (!member) throw new NotFoundError('Workspace member not found', 'MEMBER_NOT_FOUND');

    const desired = [...new Set(experiences)];
    if (member.membershipRole === 'owner' && desired.length === 0) {
      throw new ValidationError('The workspace owner must retain at least one experience.');
    }

    const current = new Set(member.experiences.map(({ experience }) => experience));
    const requested = new Set<string>(desired);
    const added = desired.filter((experience) => !current.has(experience));
    const removed = [...current].filter((experience) => !requested.has(experience));
    if (removed.length) {
      await tx.memberExperience.deleteMany({ where: { memberId, experience: { in: removed } } });
    }
    if (added.length) {
      await tx.memberExperience.createMany({
        data: added.map((experience) => ({ memberId, experience, grantedByUserId: actorUserId })),
        skipDuplicates: true,
      });
    }
    if (added.length || removed.length) {
      await tx.workspaceAuditLog.create({
        data: {
          workspaceId, actorUserId, action: 'experience.updated',
          targetType: 'workspace_member', targetId: memberId, metadata: { added, removed },
        },
      });
    }
    return { experiences: desired, added, removed };
  });
}
