import { beforeEach, describe, expect, it, vi } from 'vitest';
import { syncMemberExperiences } from '../experience-grants.service';

const tx = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  workspaceMember: { findFirst: vi.fn() },
  workspaceAuditLog: { create: vi.fn() },
  memberExperience: { deleteMany: vi.fn(), createMany: vi.fn() },
}));

vi.mock('../../../lib/prisma', () => ({
  prisma: { $transaction: (run: (client: typeof tx) => unknown) => run(tx) },
}));

describe('workspace experience grant sync', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('rejects administrators before making changes', async () => {
    tx.workspaceMember.findFirst.mockResolvedValueOnce({ membershipRole: 'administrator' });
    await expect(syncMemberExperiences('workspace', 'member', 'actor', ['merchant']))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(tx.memberExperience.createMany).not.toHaveBeenCalled();
  });

  it('records the exact owner-authorized diff', async () => {
    tx.workspaceMember.findFirst
      .mockResolvedValueOnce({ membershipRole: 'owner' })
      .mockResolvedValueOnce({ membershipRole: 'member', experiences: [{ experience: 'freelancer' }] });

    await expect(syncMemberExperiences('workspace', 'member', 'actor', ['merchant', 'merchant']))
      .resolves.toEqual({ experiences: ['merchant'], added: ['merchant'], removed: ['freelancer'] });

    expect(tx.memberExperience.deleteMany).toHaveBeenCalledWith({
      where: { memberId: 'member', experience: { in: ['freelancer'] } },
    });
    expect(tx.workspaceAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        workspaceId: 'workspace',
        metadata: { added: ['merchant'], removed: ['freelancer'] },
      }),
    });
  });

  it('keeps at least one owner experience', async () => {
    tx.workspaceMember.findFirst
      .mockResolvedValueOnce({ membershipRole: 'owner' })
      .mockResolvedValueOnce({ membershipRole: 'owner', experiences: [{ experience: 'developer' }] });

    await expect(syncMemberExperiences('workspace', 'member', 'actor', []))
      .rejects.toThrow('must retain at least one experience');
    expect(tx.memberExperience.deleteMany).not.toHaveBeenCalled();
  });
});
