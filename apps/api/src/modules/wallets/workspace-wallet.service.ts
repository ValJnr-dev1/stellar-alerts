import { StrKey } from 'stellar-sdk';
import { prisma } from '../../lib/prisma';
import { ValidationError } from '../../lib/errors';

export interface SubscribeWalletInput {
  workspaceId: string;
  publicKey: string;
  label?: string;
  tags?: string[];
  alertRuleIds?: string[];
}

export class WorkspaceWalletService {
  async syncUserWallets(workspaceId: string, userId: string) {
    const wallets = await prisma.wallet.findMany({
      where: { userId },
      select: { publicKey: true, label: true },
      orderBy: { createdAt: 'asc' },
    });
    const subscriptions = [];
    for (const wallet of wallets) {
      subscriptions.push(await this.subscribeAddress({
        workspaceId,
        publicKey: wallet.publicKey,
        ...(wallet.label ? { label: wallet.label } : {}),
      }));
    }
    return subscriptions;
  }

  async subscribeAddress(input: SubscribeWalletInput) {
    if (!StrKey.isValidEd25519PublicKey(input.publicKey)) {
      throw new ValidationError('Invalid Stellar G... public key.', {
        publicKey: input.publicKey,
      });
    }

    return prisma.$transaction(async (tx) => {
      const monitored = await tx.monitoredAddress.upsert({
        where: { publicKey: input.publicKey },
        create: { publicKey: input.publicKey },
        update: {},
      });

      return tx.workspaceWalletSubscription.upsert({
        where: {
          workspaceId_publicKey: {
            workspaceId: input.workspaceId,
            publicKey: input.publicKey,
          },
        },
        create: {
          workspaceId: input.workspaceId,
          monitoredAddressId: monitored.id,
          publicKey: input.publicKey,
          label: input.label,
          tags: input.tags ?? [],
          alertRuleIds: input.alertRuleIds ?? [],
        },
        update: {
          ...(input.label !== undefined ? { label: input.label } : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          ...(input.alertRuleIds !== undefined ? { alertRuleIds: input.alertRuleIds } : {}),
        },
      });
    });
  }

  /**
   * Unsubscribe a single workspace from `publicKey` without interrupting
   * ingestion or history for any other subscribed workspace.
   */
  async unsubscribeAddress(workspaceId: string, publicKey: string) {
    return prisma.$transaction(async (tx) => {
      const deleted = await tx.workspaceWalletSubscription.deleteMany({
        where: { workspaceId, publicKey },
      });

      const remaining = await tx.workspaceWalletSubscription.count({
        where: { publicKey },
      });

      if (remaining === 0) {
        await tx.monitoredAddress.deleteMany({
          where: { publicKey },
        });
      }

      return { removed: deleted.count > 0, remainingSubscriptions: remaining };
    });
  }

  async listWorkspaceSubscriptions(workspaceId: string) {
    return prisma.workspaceWalletSubscription.findMany({
      where: { workspaceId },
      include: { monitoredAddress: true },
      orderBy: { createdAt: 'desc' },
    });
  }
}

export const workspaceWalletService = new WorkspaceWalletService();
