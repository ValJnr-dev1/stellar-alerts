import type { Prisma } from '../../../generated/prisma/client';
import { prisma, prismaRead } from '../../lib/prisma';
import { workspaceWalletService } from './workspace-wallet.service';
import { verifyZkProof } from '../../utils/zkp-verifier';
import {
  buildCursorWhere,
  buildCursorPage,
  CURSOR_ORDER_BY,
  CursorError,
} from '../../utils/pagination';
import { isMemoRequired } from '../stellar/sep29-memo-guard.service';

/**
 * Normalize tags for storage: trim whitespace, drop empty values, and
 * dedupe case-insensitively while preserving the first occurrence's casing.
 */
export function normalizeTags(tags?: string[]): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

export class WalletsService {
  async addWallet(userId: string, publicKey: string, label?: string, tags?: string[], zkProof?: any, publicSignals?: string[], workspaceId?: string) {
    console.log(`[WalletsService] Adding wallet ${publicKey} for user ${userId}`);

    let targetUserId = userId;

    if (zkProof && publicSignals) {
      const isValid = await verifyZkProof(zkProof, publicSignals);
      if (!isValid) {
        throw new Error('Invalid ZK proof');
      }

      // Valid ZK proof allows alert subscription without storing plaintext user email linkage
      const secretHash = publicSignals[0];
      const anonymousEmail = `${secretHash}@zkp.local`;

      let anonUser = await prisma.user.findUnique({ where: { email: anonymousEmail } });
      if (!anonUser) {
        anonUser = await prisma.user.create({
          data: { email: anonymousEmail }
        });
      }
      targetUserId = anonUser.id;
    }

    // Normalize tags: trim, drop empties, dedupe case-insensitively while
    // preserving the first occurrence's casing for display.
    const normalizedTags = normalizeTags(tags);

    try {
      const wallet = await prisma.wallet.create({
        data: {
          userId: targetUserId,
          publicKey,
          ...(workspaceId ? { workspaceId } : {}),
          label,
          tags: normalizedTags,
        },
      });
      const workspace = await prisma.workspace?.findFirst({
        where: { ownerId: targetUserId },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      if (workspace) {
        await workspaceWalletService.syncUserWallets(workspace.id, targetUserId);
      }
      return wallet;
    } catch (error: any) {
      if (error.code === 'P2002') {
        if (typeof prisma.wallet.findUnique === 'function') {
          const existing = await prisma.wallet.findUnique({ where: { publicKey } });
          if (existing && existing.userId === targetUserId && existing.deletedAt &&
              (!workspaceId || !existing.workspaceId || existing.workspaceId === workspaceId)) {
            return prisma.wallet.update({
              where: { id: existing.id },
              data: {
                deletedAt: null,
                ...(workspaceId ? { workspaceId } : {}),
                label,
                tags: normalizedTags,
              },
            });
          }
        }
        throw new Error('Wallet already exists');
      }
      throw error;
    }
  }

  /**
   * Replaces the custom tags on a wallet owned by the user.
   */
  async updateWalletTags(userId: string, walletId: string, tags: string[]) {
    const wallet = await prisma.wallet.findUnique({ where: { id: walletId } });
    if (!wallet || wallet.userId !== userId || wallet.deletedAt) {
      throw new Error('Wallet not found');
    }

    return prisma.wallet.update({
      where: { id: walletId },
      data: { tags: normalizeTags(tags) },
    });
  }

  async updateWalletMetadata(
    userId: string,
    walletId: string,
    update: { nickname?: string; colorHex?: string; tags?: string[] },
  ) {
    const wallet = await prisma.wallet.findUnique({ where: { id: walletId } });
    if (!wallet || wallet.userId !== userId || wallet.deletedAt) {
      throw new Error('Wallet not found');
    }

    const currentMetadata = wallet.metadata && typeof wallet.metadata === 'object' && !Array.isArray(wallet.metadata)
      ? (wallet.metadata as Record<string, Prisma.InputJsonValue>)
      : {};
    const metadata: Record<string, Prisma.InputJsonValue> = { ...currentMetadata };
    if (update.nickname !== undefined) metadata.nickname = update.nickname;
    if (update.colorHex !== undefined) metadata.colorHex = update.colorHex;

    const data: Prisma.WalletUpdateInput = { metadata: metadata as Prisma.InputJsonObject };
    if (update.tags !== undefined) {
      const tags = normalizeTags(update.tags);
      data.tags = tags;
      metadata.tags = tags;
    }

    return prisma.wallet.update({ where: { id: walletId }, data });
  }

  /**
   * Returns a cursor-paginated list of wallets for the user.
   * Stable ordering: createdAt DESC, id DESC.
   * Optionally filters by a tag (case-insensitive).
   */
  async getWallets(userId: string, limit: number = 20, cursor?: string, tag?: string) {
    const where: Record<string, any> = { userId, deletedAt: null };

    if (tag) {
      // Prisma's array filter is case-sensitive on PostgresQL.
      // PostgesQL\'s array contains (`@) operator is also case-sensitive,
      // so we use a raw SQL fragment that compares tags case-insensitively.
      const trimmedTag = tag.trim();
      if (trimmedTag) {
        const matchingIds = await prisma.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "Wallet"
           WHERE "userId" = ${userId}
             AND "deletedAt" IS NULL
             AND exists (
               SELECT 1 FROM unnest("tags") AS t
               WHERE lower(t) = lower(${trimmedTag})
             )`;
        const ids = matchingIds.map((r) => r.id);
        if (ids.length === 0) {
          return {
            items: [],
            pagination: { nextCursor: null, hasMore: false },
          };
        }
        where.id = { in: ids };
      }
    }

    const cursorWhere = cursor ? buildCursorWhere(cursor) : undefined;
    if (cursorWhere) {
      where.AND = [cursorWhere];
    }

    const rows = await prismaRead.wallet.findMany({
      where,
      orderBy: CURSOR_ORDER_BY,
      take: limit + 1,
    });

    return buildCursorPage(rows, limit);
  }

  async getIngestionStatus(userId: string, walletId: string) {
    const wallet = await prisma.wallet.findUnique({
      where: { id: walletId },
      include: { cursor: true },
    });
    if (!wallet || wallet.userId !== userId || wallet.deletedAt) {
      throw new Error('Wallet not found');
    }
    const cursor = (wallet as unknown as {
      cursor?: {
        pagingToken: string | null;
        status: string;
        consecutiveFailures: number;
        lastError: string | null;
        lastSuccessAt: Date | null;
        lastSyncedAt: Date | null;
        gapDetectedAt: Date | null;
        lastGapLedgerDelta: number | null;
      } | null;
    }).cursor;

    return {
      walletId: wallet.id,
      publicKey: wallet.publicKey,
      pagingToken: cursor?.pagingToken ?? null,
      status: cursor?.status ?? 'active',
      consecutiveFailures: cursor?.consecutiveFailures ?? 0,
      lastError: cursor?.lastError ?? null,
      lastSuccessAt: cursor?.lastSuccessAt ?? null,
      lastSyncedAt: cursor?.lastSyncedAt ?? null,
      gapDetectedAt: cursor?.gapDetectedAt ?? null,
      lastGapLedgerDelta: cursor?.lastGapLedgerDelta ?? null,
      // SEP-0029: whether this account currently requires a memo on incoming payments.
      memoRequired: await isMemoRequired(wallet.publicKey),
    };
  }

  async removeWallet(userId: string, walletId: string) {
    const wallet = await prisma.wallet.findUnique({ where: { id: walletId } });
    if (!wallet || wallet.userId !== userId || wallet.deletedAt) {
      throw new Error('Wallet not found');
    }
    // Soft-delete lifecycle: set deletedAt timestamp to avoid foreign-key cascading locks (#776)
    try {
      await prisma.wallet.update({
        where: { id: walletId },
        data: { deletedAt: new Date() },
      });
    } catch (error: unknown) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        (error as { code?: unknown }).code === 'P2025'
      ) {
        throw new Error('Wallet not found');
      }
      throw error;
    }
    return { success: true };
  }
}

export const walletsService = new WalletsService();
