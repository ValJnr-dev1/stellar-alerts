import type { PrismaClient } from '../../../generated/prisma/client';
import { prisma as defaultPrisma } from '../../lib/prisma';
import { NotFoundError } from '../../lib/errors';
import type { webhooksService as WebhooksServiceInstance } from '../webhooks/webhooks.service';

/**
 * Read-only forensic queries available under a break-glass token (#1160).
 *
 * Every function here only reads. Sensitive material (API key hashes,
 * webhook signing secrets, MFA secrets, member emails) is never selected.
 * Webhook data reuses the webhooks service so health and log pagination
 * match what the customer sees in their own dashboard.
 *
 * Webhooks are owned by users, not workspaces. Alerts for a workspace wallet
 * fan out to the wallet owner's webhooks (see lib/queue.ts
 * processAlertDispatch), so the webhooks in scope for a workspace are those
 * owned by the users whose wallets belong to it.
 */

type WebhooksReader = Pick<typeof WebhooksServiceInstance, 'getWebhooks' | 'getWebhookLogs'>;

export interface ForensicQueryDeps {
  prisma?: PrismaClient;
  webhooks?: WebhooksReader;
}

export class ForensicQueries {
  private readonly prisma: PrismaClient;
  private readonly webhooksOverride?: WebhooksReader;

  constructor(deps: ForensicQueryDeps = {}) {
    this.prisma = deps.prisma ?? defaultPrisma;
    this.webhooksOverride = deps.webhooks;
  }

  /** Loaded lazily: the webhooks module touches Redis at import time. */
  private async webhooks(): Promise<WebhooksReader> {
    if (this.webhooksOverride) return this.webhooksOverride;
    return (await import('../webhooks/webhooks.service')).webhooksService;
  }

  async getWorkspaceConfig(workspaceId: string) {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        id: true,
        name: true,
        type: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        members: {
          select: {
            userId: true,
            membershipRole: true,
            status: true,
            createdAt: true,
            experiences: { select: { experience: true } },
          },
        },
        wallets: {
          select: {
            id: true,
            publicKey: true,
            label: true,
            tags: true,
            userId: true,
            createdAt: true,
            deletedAt: true,
            cursor: {
              select: { pagingToken: true, lastSyncedAt: true, status: true, consecutiveFailures: true, lastError: true },
            },
          },
        },
        apiKeys: {
          select: {
            id: true,
            name: true,
            keyPrefix: true,
            scopes: true,
            isActive: true,
            lastUsedAt: true,
            expiresAt: true,
            createdAt: true,
          },
        },
      },
    });
    if (!workspace) {
      throw new NotFoundError('Workspace not found.', 'WORKSPACE_NOT_FOUND');
    }

    return {
      ...workspace,
      members: workspace.members.map((member) => ({
        userId: member.userId,
        membershipRole: member.membershipRole,
        status: member.status,
        createdAt: member.createdAt,
        experiences: member.experiences.map((e) => e.experience),
      })),
    };
  }

  /** User ids whose webhooks receive alerts for this workspace's wallets. */
  async getWebhookOwnerIds(workspaceId: string): Promise<string[]> {
    const wallets = await this.prisma.wallet.findMany({
      where: { workspaceId, deletedAt: null },
      select: { userId: true },
      distinct: ['userId'],
    });
    return wallets.map((w) => w.userId);
  }

  async listWorkspaceWebhooks(workspaceId: string) {
    const ownerIds = await this.getWebhookOwnerIds(workspaceId);
    const perOwner = await Promise.all(
      ownerIds.map(async (ownerId) => {
        const hooks = await (await this.webhooks()).getWebhooks(ownerId);
        return hooks.map((hook) => ({ ...hook, ownerUserId: ownerId }));
      }),
    );
    return perOwner.flat();
  }

  async getWebhookDeliveryLogs(workspaceId: string, webhookId: string, limit: number, cursor?: string) {
    const webhook = await this.prisma.webhook.findUnique({
      where: { id: webhookId },
      select: { id: true, userId: true },
    });
    const ownerIds = webhook ? await this.getWebhookOwnerIds(workspaceId) : [];
    if (!webhook || !ownerIds.includes(webhook.userId)) {
      // Same response for "missing" and "outside this workspace" so a token
      // for one tenant cannot probe for another tenant's webhook ids.
      throw new NotFoundError('Webhook not found in this workspace.', 'WEBHOOK_NOT_FOUND');
    }
    return (await this.webhooks()).getWebhookLogs(webhook.id, webhook.userId, limit, cursor);
  }
}

export const forensicQueries = new ForensicQueries();
