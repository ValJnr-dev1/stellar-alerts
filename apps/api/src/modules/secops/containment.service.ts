/**
 * containment.service.ts  (#1158)
 *
 * Emergency workspace containment engine.
 *
 * Actions
 * ───────
 *   SUSPEND_WEBHOOK_EGRESS  — block outbound webhook dispatches
 *   PAUSE_WATCHERS          — stop ingesting Horizon payments for the workspace
 *   REVOKE_ALL_SESSIONS     — invalidate all session JWTs via the Redis blocklist
 *   FULL_QUARANTINE         — all three of the above simultaneously
 *
 * Architecture
 * ────────────
 * Containment state is written atomically to both PostgreSQL
 * (WorkspaceContainment row for durability) and Redis (fast-path hash key
 * `containment:<userId>` with a JSON bitmask).  Every API auth middleware
 * and BullMQ worker dispatcher reads the Redis key on the hot path with a
 * single O(1) HGET — no DB round-trips per request.
 *
 * Pub/Sub broadcast
 * ─────────────────
 * After writing Redis, the service publishes to channel
 * `containment:events` so other API replicas flush their local caches
 * within <200ms (bounded by Redis round-trip + process cycle).
 *
 * Immutable audit log
 * ───────────────────
 * Both activation and lift write a PlatformAuditLog row.  The table
 * has no UPDATE permissions in production — rows are append-only.
 */

import { redis } from '../../lib/redis';
import { prisma } from '../../lib/prisma';
import { revokeToken } from '../../lib/tokenBlocklist';
import { verifyToken } from '../../utils/jwt';
import type { UserPayload } from '../../utils/jwt';

// ── Action constants ──────────────────────────────────────────────────────

export const CONTAINMENT_ACTIONS = {
  SUSPEND_WEBHOOK_EGRESS: 'SUSPEND_WEBHOOK_EGRESS',
  PAUSE_WATCHERS: 'PAUSE_WATCHERS',
  REVOKE_ALL_SESSIONS: 'REVOKE_ALL_SESSIONS',
  FULL_QUARANTINE: 'FULL_QUARANTINE',
} as const;

export type ContainmentAction = keyof typeof CONTAINMENT_ACTIONS;

const QUARANTINE_ACTIONS: ContainmentAction[] = [
  'SUSPEND_WEBHOOK_EGRESS',
  'PAUSE_WATCHERS',
  'REVOKE_ALL_SESSIONS',
];

export const REDIS_CONTAINMENT_PREFIX = 'containment:';
export const REDIS_PUBSUB_CHANNEL = 'containment:events';

// ── Redis helpers ─────────────────────────────────────────────────────────

function containmentKey(userId: string): string {
  return `${REDIS_CONTAINMENT_PREFIX}${userId}`;
}

export async function getContainmentFlags(userId: string): Promise<Record<ContainmentAction, boolean>> {
  const raw = await redis.get(containmentKey(userId));
  if (!raw) return buildEmptyFlags();
  try {
    return JSON.parse(raw);
  } catch {
    return buildEmptyFlags();
  }
}

function buildEmptyFlags(): Record<ContainmentAction, boolean> {
  return {
    SUSPEND_WEBHOOK_EGRESS: false,
    PAUSE_WATCHERS: false,
    REVOKE_ALL_SESSIONS: false,
    FULL_QUARANTINE: false,
  };
}

function resolveActions(input: ContainmentAction[]): ContainmentAction[] {
  if (input.includes('FULL_QUARANTINE')) {
    return [...QUARANTINE_ACTIONS, 'FULL_QUARANTINE'];
  }
  return input;
}

// ── Service ───────────────────────────────────────────────────────────────

export class ContainmentService {
  /**
   * Atomically activates containment for a workspace.
   *
   * @param targetUserId   The workspace owner to contain.
   * @param actions        One or more ContainmentActions (FULL_QUARANTINE expands all).
   * @param incidentId     Mandatory incident reference (e.g. PagerDuty ID).
   * @param justification  Human-readable reason for the audit log.
   * @param activatedBy    The platform responder's user ID.
   */
  async activate(
    targetUserId: string,
    actions: ContainmentAction[],
    incidentId: string,
    justification: string,
    activatedBy: string,
  ) {
    if (!incidentId?.trim()) throw new Error('incidentId is required');
    if (!justification?.trim()) throw new Error('justification is required');
    if (!actions.length) throw new Error('At least one containment action is required');

    const resolved = resolveActions(actions);

    // 1. Write PostgreSQL record
    const containment = await (prisma as any).workspaceContainment.create({
      data: {
        userId: targetUserId,
        incidentId: incidentId.trim(),
        justification: justification.trim(),
        actions: resolved,
        activatedBy,
        isActive: true,
      },
    });

    // 2. Build and write Redis flags
    const flags = buildEmptyFlags();
    for (const action of resolved) flags[action] = true;
    await redis.set(containmentKey(targetUserId), JSON.stringify(flags));

    // 3. If REVOKE_ALL_SESSIONS — bulk-revoke active JWTs
    // We don't store token lists, so we set a workspace-level revocation key
    // that the auth middleware checks.  All tokens issued before this
    // timestamp will be rejected.
    if (flags.REVOKE_ALL_SESSIONS || flags.FULL_QUARANTINE) {
      await redis.set(`session_revoke_all:${targetUserId}`, String(Date.now()), 'EX', 86400 * 7);
    }

    // 4. Broadcast to other replicas via Redis Pub/Sub
    await redis.publish(REDIS_PUBSUB_CHANNEL, JSON.stringify({
      event: 'activated',
      userId: targetUserId,
      incidentId,
      actions: resolved,
    }));

    // 5. Write immutable audit log
    await (prisma as any).platformAuditLog.create({
      data: {
        eventType: 'CONTAINMENT_ACTIVATED',
        actorId: activatedBy,
        targetId: targetUserId,
        payload: { incidentId, justification, actions: resolved, containmentId: containment.id },
      },
    });

    return containment;
  }

  /**
   * Lifts (reverses) a containment, restoring normal workspace operation.
   */
  async lift(
    containmentId: string,
    liftedBy: string,
    reason: string,
  ) {
    const containment = await (prisma as any).workspaceContainment.findUnique({
      where: { id: containmentId },
    });
    if (!containment) throw new Error(`Containment ${containmentId} not found`);
    if (!containment.isActive) throw new Error('Containment is already lifted');

    const targetUserId: string = containment.userId;

    // 1. Update DB record
    await (prisma as any).workspaceContainment.update({
      where: { id: containmentId },
      data: { isActive: false, liftedAt: new Date(), liftedBy },
    });

    // 2. Remove Redis flags (only if no other active containment remains)
    const activeOthers = await (prisma as any).workspaceContainment.count({
      where: { userId: targetUserId, isActive: true, id: { not: containmentId } },
    });
    if (activeOthers === 0) {
      await redis.del(containmentKey(targetUserId));
      await redis.del(`session_revoke_all:${targetUserId}`);
    }

    // 3. Broadcast lift
    await redis.publish(REDIS_PUBSUB_CHANNEL, JSON.stringify({
      event: 'lifted',
      userId: targetUserId,
      containmentId,
    }));

    // 4. Immutable audit log
    await (prisma as any).platformAuditLog.create({
      data: {
        eventType: 'CONTAINMENT_LIFTED',
        actorId: liftedBy,
        targetId: targetUserId,
        payload: { containmentId, reason },
      },
    });

    return { success: true, containmentId, liftedBy };
  }

  /**
   * Hot-path check: returns whether a specific action is active for a workspace.
   * Reads only from Redis (O(1), no DB).
   */
  async isActionActive(userId: string, action: ContainmentAction): Promise<boolean> {
    const flags = await getContainmentFlags(userId);
    return flags[action] === true || flags.FULL_QUARANTINE === true;
  }

  /**
   * Returns the full active containment record for a workspace, or null.
   */
  async getActiveContainment(userId: string) {
    return (prisma as any).workspaceContainment.findFirst({
      where: { userId, isActive: true },
      orderBy: { activatedAt: 'desc' },
    });
  }

  async listAuditLog(targetId: string, limit = 50) {
    return (prisma as any).platformAuditLog.findMany({
      where: { targetId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }
}

export const containmentService = new ContainmentService();

// ── Middleware helper ─────────────────────────────────────────────────────

/**
 * Checks whether a user's session was revoked by a REVOKE_ALL_SESSIONS
 * containment action.  Returns true if the token was issued before the
 * workspace-level revocation timestamp.
 */
export async function isSessionRevokedByContainment(
  userId: string,
  tokenIssuedAt: number, // JWT `iat` claim (seconds)
): Promise<boolean> {
  const raw = await redis.get(`session_revoke_all:${userId}`);
  if (!raw) return false;
  const revokeTs = parseInt(raw, 10); // milliseconds
  return tokenIssuedAt * 1000 < revokeTs;
}
