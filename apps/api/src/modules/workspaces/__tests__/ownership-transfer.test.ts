import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateTOTPSecret, generateTOTPToken } from '../../../utils/totp';

const { transaction, tx } = vi.hoisted(() => {
  const tx = {
    workspaceMember: { findFirst: vi.fn(), updateMany: vi.fn() },
    workspaceOwnershipTransfer: { findUnique: vi.fn(), upsert: vi.fn(), delete: vi.fn() },
  };
  return { tx, transaction: vi.fn(async (operation: (client: typeof tx) => Promise<unknown>) => operation(tx)) };
});
vi.mock('../../../lib/prisma', () => ({ prisma: { $transaction: transaction } }));

import { offerOwnership, resolveOwnershipOffer } from '../ownership-transfer.service';

const pending = {
  workspaceId: 'workspace', id: 'offer', initiatorId: 'owner', recipientId: 'recipient',
  expiresAt: new Date(Date.now() + 60_000),
};

describe('workspace ownership transfer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tx.workspaceMember.findFirst.mockReset();
    tx.workspaceMember.updateMany.mockReset();
    tx.workspaceOwnershipTransfer.findUnique.mockResolvedValue(null);
  });

  it('requires fresh TOTP from an MFA-enabled owner and rejects non-member targets', async () => {
    const secret = generateTOTPSecret();
    tx.workspaceMember.findFirst.mockResolvedValueOnce({ user: { mfaEnabled: true, mfaSecret: secret } });
    await expect(offerOwnership('workspace', 'owner', 'unknown')).rejects.toMatchObject({ code: 'TOTP_STEP_UP_REQUIRED' });
    tx.workspaceMember.findFirst.mockResolvedValueOnce({ user: { mfaEnabled: true, mfaSecret: secret } }).mockResolvedValueOnce(null);
    await expect(offerOwnership('workspace', 'owner', 'unknown', generateTOTPToken(secret))).rejects.toMatchObject({ statusCode: 400 });
    expect(tx.workspaceOwnershipTransfer.upsert).not.toHaveBeenCalled();
  });

  it('persists an offer to the target for 24 hours', async () => {
    tx.workspaceMember.findFirst.mockResolvedValueOnce({ user: { mfaEnabled: false } }).mockResolvedValueOnce({ userId: 'recipient' });
    await offerOwnership('workspace', 'owner', 'member');
    const [{ create }] = tx.workspaceOwnershipTransfer.upsert.mock.calls[0];
    expect(create.recipientId).toBe('recipient');
    expect(create.expiresAt.getTime() - create.createdAt.getTime()).toBe(24 * 60 * 60 * 1000);
  });

  it('allows only the initiating owner to cancel', async () => {
    tx.workspaceOwnershipTransfer.findUnique.mockResolvedValue(pending);
    await expect(resolveOwnershipOffer('workspace', 'offer', 'recipient', 'cancel')).rejects.toMatchObject({ statusCode: 403 });
    await resolveOwnershipOffer('workspace', 'offer', 'owner', 'cancel');
    expect(tx.workspaceOwnershipTransfer.delete).toHaveBeenCalledWith({ where: { workspaceId: 'workspace', id: 'offer' } });
    expect(tx.workspaceMember.updateMany).not.toHaveBeenCalled();
  });

  it('promotes before demotion in a serializable transaction and consumes the offer', async () => {
    tx.workspaceOwnershipTransfer.findUnique.mockResolvedValue(pending);
    tx.workspaceMember.updateMany.mockResolvedValue({ count: 1 });
    await resolveOwnershipOffer('workspace', 'offer', 'recipient', 'accept');
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
    expect(tx.workspaceMember.updateMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: expect.objectContaining({ userId: 'recipient', status: 'active' }),
      data: { membershipRole: 'owner' },
    }));
    expect(tx.workspaceMember.updateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: expect.objectContaining({ userId: 'owner', membershipRole: 'owner' }),
      data: { membershipRole: 'administrator' },
    }));
    expect(tx.workspaceOwnershipTransfer.delete).toHaveBeenCalledOnce();
  });

  it('rejects acceptance if the offer expired or either role changed', async () => {
    tx.workspaceOwnershipTransfer.findUnique.mockResolvedValueOnce({ ...pending, expiresAt: new Date(0) });
    await expect(resolveOwnershipOffer('workspace', 'offer', 'recipient', 'accept')).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.workspaceMember.updateMany).not.toHaveBeenCalled();

    tx.workspaceOwnershipTransfer.findUnique.mockResolvedValueOnce(pending);
    tx.workspaceMember.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await expect(resolveOwnershipOffer('workspace', 'offer', 'recipient', 'accept')).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.workspaceOwnershipTransfer.delete).not.toHaveBeenCalled();
  });
});
