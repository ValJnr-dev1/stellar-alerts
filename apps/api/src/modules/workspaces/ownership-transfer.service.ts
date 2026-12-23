import { randomUUID } from 'node:crypto';
import { prisma } from '../../lib/prisma';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../../lib/errors';
import { verifyTOTPToken } from '../../utils/totp';

const offerWindowMs = 24 * 60 * 60 * 1000;
const serializable = { isolationLevel: 'Serializable' } as const;

export async function offerOwnership(workspaceId: string, userId: string, memberId: string, code?: string) {
  return prisma.$transaction(async (tx) => {
    const owner = await tx.workspaceMember.findFirst({
      where: { workspaceId, userId, status: 'active', membershipRole: 'owner', workspace: { status: 'active' } },
      include: { user: { select: { mfaEnabled: true, mfaSecret: true } } },
    });
    if (!owner) throw new AuthorizationError('Workspace owner required.');
    if (owner.user.mfaEnabled && (!code || !owner.user.mfaSecret || !verifyTOTPToken(code, owner.user.mfaSecret))) {
      throw new AuthorizationError('A current TOTP code is required.', 'TOTP_STEP_UP_REQUIRED');
    }

    const target = await tx.workspaceMember.findFirst({
      where: { id: memberId, workspaceId, status: 'active', membershipRole: { not: 'owner' } },
    });
    if (!target) throw new ValidationError('Choose an active workspace member who is eligible to become owner.');

    const now = new Date();
    const pending = await tx.workspaceOwnershipTransfer.findUnique({ where: { workspaceId } });
    if (pending && pending.expiresAt > now) throw new ConflictError('A transfer is already pending.');
    const data = {
      id: randomUUID(),
      initiatorId: userId,
      recipientId: target.userId,
      createdAt: now,
      expiresAt: new Date(now.getTime() + offerWindowMs),
    };
    return tx.workspaceOwnershipTransfer.upsert({
      where: { workspaceId }, create: { workspaceId, ...data }, update: data,
    });
  }, serializable);
}

export async function resolveOwnershipOffer(
  workspaceId: string, id: string, userId: string, action: 'accept' | 'cancel',
) {
  return prisma.$transaction(async (tx) => {
    const offer = await tx.workspaceOwnershipTransfer.findUnique({ where: { workspaceId } });
    if (!offer || offer.id !== id) throw new NotFoundError('Transfer offer not found.');

    if (action === 'cancel') {
      if (offer.initiatorId !== userId) throw new AuthorizationError('Only the initiating owner may cancel.');
    } else {
      if (offer.recipientId !== userId) throw new AuthorizationError('Only the invited member may accept.');
      if (offer.expiresAt <= new Date()) throw new ConflictError('Transfer offer expired.');

      const promoted = await tx.workspaceMember.updateMany({
        where: { workspaceId, userId, status: 'active', membershipRole: { not: 'owner' }, workspace: { status: 'active' } },
        data: { membershipRole: 'owner' },
      });
      const demoted = await tx.workspaceMember.updateMany({
        where: { workspaceId, userId: offer.initiatorId, status: 'active', membershipRole: 'owner' },
        data: { membershipRole: 'administrator' },
      });
      if (promoted.count !== 1 || demoted.count !== 1) {
        throw new ConflictError('Workspace membership changed before acceptance.');
      }
    }
    await tx.workspaceOwnershipTransfer.delete({ where: { workspaceId, id } });
  }, serializable);
}
