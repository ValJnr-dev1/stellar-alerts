import type { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { alreadyDelivered } from '../../lib/delivery';
import { processAlertDispatch, type AlertJobData } from '../../lib/queue';
import { ConflictError, NotFoundError } from '../../lib/errors';
import {
  buildCursorPage,
  buildCursorWhere,
  CURSOR_ORDER_BY,
} from '../../utils/pagination';
import { toAlertJobData } from '../dead-letters/dead-letters.envelope';
import { deadLettersService } from '../dead-letters/dead-letters.service';
import type {
  DeliveryActivityStatusFilter,
  ListDeliveryActivityQuery,
} from './delivery-activity.schema';
import {
  redactDestination,
  redactErrorMessage,
  redactFailureReason,
  type FailureCategory,
} from './delivery-redaction';

export type DeliveryActivityState =
  | 'queued'
  | 'retrying'
  | 'delivered'
  | 'quarantined'
  | 'terminal_failure'
  | 'suppressed'
  | 'skipped';

export type DeliveryTerminalState =
  | 'delivered'
  | 'exhausted'
  | 'quarantined'
  | 'suppressed'
  | 'skipped'
  | null;

export type DeliveryRetryWorkflow = 'dead_letter_replay' | 'delivery_retry' | null;

export interface DeliveryRetryEligibility {
  eligible: boolean;
  workflow: DeliveryRetryWorkflow;
  deadLetterId: string | null;
  endpoint: string | null;
  reason: string | null;
}

export interface DeliveryAttemptSummary {
  id: string;
  attempt: number;
  status: string;
  providerRequestId: string | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveryActivityItem {
  id: string;
  deliveryKey: string;
  channel: string;
  destination: string;
  rawStatus: string;
  state: DeliveryActivityState;
  isTerminal: boolean;
  terminalState: DeliveryTerminalState;
  attemptCount: number;
  maxAttempts: number;
  failureReason: string | null;
  failureCategory: FailureCategory | null;
  actionableHint: string | null;
  timestamps: {
    createdAt: string;
    updatedAt: string;
    lastAttemptAt: string | null;
    deliveredAt: string | null;
    terminalAt: string | null;
    quarantinedAt: string | null;
  };
  wallet: {
    id: string;
    publicKey: string;
    label: string | null;
  };
  payment: {
    id: string;
    txHash: string;
    amount: string;
    asset: string;
    receivedAt: string;
  };
  deadLetter: {
    id: string;
    status: string;
    failureClass: string;
    retryCount: number;
    quarantinedAt: string | null;
    failedAt: string;
  } | null;
  retry: DeliveryRetryEligibility;
  attempts: DeliveryAttemptSummary[];
}

export interface DeliveryActivityListResult {
  workspaceId: string;
  items: DeliveryActivityItem[];
  pagination: {
    limit: number;
    nextCursor?: string;
    hasNextPage: boolean;
  };
}

export interface DeliveryRetryResult {
  success: boolean;
  message: string;
  workflow: Exclude<DeliveryRetryWorkflow, null>;
  deliveryId: string;
  deadLetterId: string | null;
}

interface DeliveryAttemptRow {
  id: string;
  attempt: number;
  status: string;
  error: string | null;
  providerRequestId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface DeliveryRow {
  id: string;
  deliveryKey: string;
  paymentId: string;
  channel: string;
  destination: string;
  userId: string | null;
  status: string;
  currentAttempt: number;
  maxAttempts: number;
  lastError: string | null;
  deliveredAt: Date | null;
  terminalAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  payment: {
    id: string;
    walletId: string;
    txHash: string;
    fromAddress: string;
    amount: { toString(): string } | string | number;
    asset: string;
    assetIssuer: string | null;
    receivedAt: Date;
    wallet: {
      id: string;
      publicKey: string;
      label: string | null;
      workspaceId: string | null;
    };
  };
  attempts: DeliveryAttemptRow[];
}

interface DeadLetterRow {
  id: string;
  deliveryKey: string | null;
  status: string;
  failureClass: string;
  failureReason: string | null;
  error: string;
  payload: unknown;
  attemptsMade: number;
  retryCount: number;
  quarantinedAt: Date | null;
  failedAt: Date;
}

const DELIVERY_INCLUDE = {
  payment: {
    select: {
      id: true,
      walletId: true,
      txHash: true,
      fromAddress: true,
      amount: true,
      asset: true,
      assetIssuer: true,
      receivedAt: true,
      wallet: {
        select: {
          id: true,
          publicKey: true,
          label: true,
          workspaceId: true,
        },
      },
    },
  },
  attempts: {
    orderBy: { attempt: 'desc' as const },
    select: {
      id: true,
      attempt: true,
      status: true,
      error: true,
      providerRequestId: true,
      createdAt: true,
      updatedAt: true,
    },
  },
} as const;

function toIso(date: Date | string | null | undefined): string | null {
  if (!date) return null;
  return date instanceof Date ? date.toISOString() : new Date(date).toISOString();
}

export function deriveDeliveryState(
  delivery: Pick<DeliveryRow, 'status' | 'currentAttempt' | 'attempts'>,
  deadLetter: DeadLetterRow | null,
): {
  state: DeliveryActivityState;
  isTerminal: boolean;
  terminalState: DeliveryTerminalState;
} {
  const hasDeliveredAttempt = delivery.attempts.some((a) => a.status === 'delivered');
  if (delivery.status === 'delivered' || hasDeliveredAttempt) {
    return { state: 'delivered', isTerminal: true, terminalState: 'delivered' };
  }

  if (delivery.status === 'suppressed' || deadLetter?.status === 'suppressed') {
    return { state: 'suppressed', isTerminal: true, terminalState: 'suppressed' };
  }

  if (delivery.status === 'skipped') {
    return { state: 'skipped', isTerminal: true, terminalState: 'skipped' };
  }

  if (delivery.status === 'exhausted') {
    if (deadLetter && (deadLetter.quarantinedAt || deadLetter.status === 'pending')) {
      return { state: 'quarantined', isTerminal: true, terminalState: 'quarantined' };
    }
    return { state: 'terminal_failure', isTerminal: true, terminalState: 'exhausted' };
  }

  if (delivery.status === 'failed') {
    if (deadLetter && deadLetter.status === 'pending') {
      return { state: 'quarantined', isTerminal: true, terminalState: 'quarantined' };
    }
    return { state: 'retrying', isTerminal: false, terminalState: null };
  }

  if (delivery.status === 'in_progress') {
    const hasPriorFailure = delivery.attempts.some((a) => a.status === 'failed');
    if (delivery.currentAttempt > 1 || hasPriorFailure) {
      return { state: 'retrying', isTerminal: false, terminalState: null };
    }
    return { state: 'queued', isTerminal: false, terminalState: null };
  }

  return { state: 'queued', isTerminal: false, terminalState: null };
}

export function evaluateRetryEligibility(
  delivery: DeliveryRow,
  deadLetter: DeadLetterRow | null,
): DeliveryRetryEligibility {
  const hasDeliveredAttempt = delivery.attempts.some((a) => a.status === 'delivered');

  if (delivery.status === 'delivered' || hasDeliveredAttempt) {
    return {
      eligible: false,
      workflow: null,
      deadLetterId: deadLetter?.id ?? null,
      endpoint: null,
      reason: 'Delivery already succeeded.',
    };
  }

  if (delivery.status === 'suppressed' || deadLetter?.status === 'suppressed') {
    return {
      eligible: false,
      workflow: null,
      deadLetterId: deadLetter?.id ?? null,
      endpoint: null,
      reason: 'Delivery has been suppressed and cannot be retried.',
    };
  }

  if (delivery.status === 'skipped') {
    return {
      eligible: false,
      workflow: null,
      deadLetterId: deadLetter?.id ?? null,
      endpoint: null,
      reason: 'Delivery was skipped and is not eligible for retry.',
    };
  }

  if (delivery.status === 'pending' || delivery.status === 'in_progress') {
    return {
      eligible: false,
      workflow: null,
      deadLetterId: deadLetter?.id ?? null,
      endpoint: null,
      reason: 'Delivery is currently queued or in progress.',
    };
  }

  if (deadLetter) {
    if (deadLetter.status === 'retried') {
      return {
        eligible: false,
        workflow: null,
        deadLetterId: deadLetter.id,
        endpoint: null,
        reason: 'Dead letter has already been retried.',
      };
    }

    if (deadLetter.status === 'pending') {
      if (toAlertJobData(deadLetter.payload) !== null) {
        return {
          eligible: true,
          workflow: 'dead_letter_replay',
          deadLetterId: deadLetter.id,
          endpoint: `/notifications/deliveries/${delivery.id}/retry`,
          reason: null,
        };
      }

      return {
        eligible: false,
        workflow: null,
        deadLetterId: deadLetter.id,
        endpoint: null,
        reason: 'Dead-letter entry has no replayable alert payload.',
      };
    }
  }

  if (delivery.status === 'failed' && delivery.currentAttempt < delivery.maxAttempts) {
    return {
      eligible: true,
      workflow: 'delivery_retry',
      deadLetterId: null,
      endpoint: `/notifications/deliveries/${delivery.id}/retry`,
      reason: null,
    };
  }

  return {
    eligible: false,
    workflow: null,
    deadLetterId: deadLetter?.id ?? null,
    endpoint: null,
    reason: 'Retry budget exhausted with no replayable dead-letter entry.',
  };
}

function buildStatusCondition(
  status: DeliveryActivityStatusFilter,
): Prisma.NotificationDeliveryWhereInput {
  switch (status) {
    case 'queued':
    case 'pending':
      return {
        OR: [
          { status: 'pending' },
          { status: 'in_progress', currentAttempt: { lte: 1 } },
        ],
      };
    case 'in_progress':
      return { status: 'in_progress' };
    case 'retrying':
    case 'failed':
      return {
        OR: [
          { status: 'failed' },
          { status: 'in_progress', currentAttempt: { gt: 1 } },
        ],
      };
    case 'delivered':
      return { status: 'delivered' };
    case 'quarantined':
      return {
        status: { in: ['exhausted', 'failed'] },
        payment: {
          deadLetters: {
            some: { status: 'pending' },
          },
        },
      };
    case 'terminal_failure':
    case 'exhausted':
      return { status: 'exhausted' };
    case 'suppressed':
      return { status: 'suppressed' };
    case 'skipped':
      return { status: 'skipped' };
  }
}

function toDeliveryActivityItem(
  delivery: DeliveryRow,
  deadLetter: DeadLetterRow | null,
): DeliveryActivityItem {
  const { state, isTerminal, terminalState } = deriveDeliveryState(delivery, deadLetter);
  const retry = evaluateRetryEligibility(delivery, deadLetter);

  const attemptCount = Math.max(
    delivery.currentAttempt,
    delivery.attempts.length,
    deadLetter?.attemptsMade ?? 0,
  );

  const latestAttempt = delivery.attempts[0] ?? null;
  const rawFailure =
    state === 'delivered' || state === 'skipped'
      ? null
      : delivery.lastError ??
        latestAttempt?.error ??
        deadLetter?.failureReason ??
        deadLetter?.error ??
        null;

  const redactedFailure = redactFailureReason(rawFailure);

  return {
    id: delivery.id,
    deliveryKey: delivery.deliveryKey,
    channel: delivery.channel,
    destination: redactDestination(delivery.destination, delivery.channel),
    rawStatus: delivery.status,
    state,
    isTerminal,
    terminalState,
    attemptCount,
    maxAttempts: delivery.maxAttempts,
    failureReason: redactedFailure?.summary ?? null,
    failureCategory: redactedFailure?.category ?? null,
    actionableHint: redactedFailure?.actionableHint ?? null,
    timestamps: {
      createdAt: delivery.createdAt.toISOString(),
      updatedAt: delivery.updatedAt.toISOString(),
      lastAttemptAt: toIso(latestAttempt?.updatedAt ?? latestAttempt?.createdAt),
      deliveredAt: toIso(delivery.deliveredAt),
      terminalAt: toIso(delivery.terminalAt ?? (isTerminal ? deadLetter?.quarantinedAt ?? deadLetter?.failedAt : null)),
      quarantinedAt: toIso(deadLetter?.quarantinedAt),
    },
    wallet: {
      id: delivery.payment.wallet.id,
      publicKey: delivery.payment.wallet.publicKey,
      label: delivery.payment.wallet.label,
    },
    payment: {
      id: delivery.payment.id,
      txHash: delivery.payment.txHash,
      amount: String(delivery.payment.amount),
      asset: delivery.payment.asset,
      receivedAt: delivery.payment.receivedAt.toISOString(),
    },
    deadLetter: deadLetter
      ? {
          id: deadLetter.id,
          status: deadLetter.status,
          failureClass: deadLetter.failureClass,
          retryCount: deadLetter.retryCount,
          quarantinedAt: toIso(deadLetter.quarantinedAt),
          failedAt: deadLetter.failedAt.toISOString(),
        }
      : null,
    retry,
    attempts: delivery.attempts.map((attempt) => ({
      id: attempt.id,
      attempt: attempt.attempt,
      status: attempt.status,
      providerRequestId: attempt.providerRequestId,
      failureReason: redactErrorMessage(attempt.error),
      createdAt: attempt.createdAt.toISOString(),
      updatedAt: attempt.updatedAt.toISOString(),
    })),
  };
}

export class DeliveryActivityService {
  /**
   * Lists notification delivery activity strictly scoped to the caller's active
   * workspace with stable `(createdAt DESC, id DESC)` cursor pagination (#1212).
   */
  async list(
    workspaceId: string,
    params: Partial<ListDeliveryActivityQuery> = {},
  ): Promise<DeliveryActivityListResult> {
    const limit = params.limit ?? 20;

    // Tenant isolation anchor: every row must belong to an active (non-deleted)
    // wallet inside the caller's active workspace.
    const where: Prisma.NotificationDeliveryWhereInput = {
      payment: {
        ...(params.walletId ? { walletId: params.walletId } : {}),
        wallet: {
          workspaceId,
          deletedAt: null,
        },
      },
    };

    const andConditions: Prisma.NotificationDeliveryWhereInput[] = [];

    if (params.channel) {
      const normalizedChannel = params.channel.trim().toLowerCase();
      if (normalizedChannel === 'webhook') {
        andConditions.push({
          OR: [
            { channel: 'webhook' },
            { channel: { startsWith: 'webhook:' } },
          ],
        });
      } else {
        andConditions.push({ channel: normalizedChannel });
      }
    }

    if (params.status) {
      andConditions.push(buildStatusCondition(params.status));
    }

    if (params.from || params.to) {
      const createdAtRange: Prisma.DateTimeFilter = {};
      if (params.from) createdAtRange.gte = new Date(params.from);
      if (params.to) createdAtRange.lte = new Date(params.to);
      andConditions.push({ createdAt: createdAtRange });
    }

    if (params.q && params.q.trim().length > 0) {
      const query = params.q.trim();
      andConditions.push({
        OR: [
          { channel: { contains: query, mode: 'insensitive' } },
          { lastError: { contains: query, mode: 'insensitive' } },
          { payment: { txHash: { contains: query, mode: 'insensitive' } } },
          { payment: { wallet: { label: { contains: query, mode: 'insensitive' } } } },
          { payment: { wallet: { publicKey: { contains: query, mode: 'insensitive' } } } },
        ],
      });
    }

    if (params.cursor) {
      andConditions.push(buildCursorWhere(params.cursor) as Prisma.NotificationDeliveryWhereInput);
    }

    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    const rows = (await prisma.notificationDelivery.findMany({
      where,
      orderBy: CURSOR_ORDER_BY,
      take: limit + 1,
      include: DELIVERY_INCLUDE,
    })) as unknown as DeliveryRow[];

    const page = buildCursorPage(rows, limit);
    const deadLettersByKey = await this.fetchDeadLettersByKey(
      page.items.map((row) => row.deliveryKey),
    );

    return {
      workspaceId,
      items: page.items.map((row) =>
        toDeliveryActivityItem(row, deadLettersByKey.get(row.deliveryKey) ?? null),
      ),
      pagination: page.pagination,
    };
  }

  /**
   * Fetches one notification delivery record scoped strictly to the active workspace.
   */
  async getById(id: string, workspaceId: string): Promise<DeliveryActivityItem> {
    const row = (await prisma.notificationDelivery.findFirst({
      where: {
        id,
        payment: {
          wallet: {
            workspaceId,
            deletedAt: null,
          },
        },
      },
      include: DELIVERY_INCLUDE,
    })) as unknown as DeliveryRow | null;

    if (!row) {
      throw new NotFoundError('Notification delivery not found', 'DELIVERY_NOT_FOUND');
    }

    const deadLettersByKey = await this.fetchDeadLettersByKey([row.deliveryKey]);
    return toDeliveryActivityItem(row, deadLettersByKey.get(row.deliveryKey) ?? null);
  }

  /**
   * Retries an eligible delivery within the active workspace by delegating to
   * the existing idempotent dead-letter replay or alert dispatch pipeline.
   */
  async retry(
    id: string,
    actorUserId: string,
    workspaceId: string,
  ): Promise<DeliveryRetryResult> {
    const row = (await prisma.notificationDelivery.findFirst({
      where: {
        id,
        payment: {
          wallet: {
            workspaceId,
            deletedAt: null,
          },
        },
      },
      include: DELIVERY_INCLUDE,
    })) as unknown as DeliveryRow | null;

    if (!row) {
      throw new NotFoundError('Notification delivery not found', 'DELIVERY_NOT_FOUND');
    }

    const deadLettersByKey = await this.fetchDeadLettersByKey([row.deliveryKey]);
    const deadLetter = deadLettersByKey.get(row.deliveryKey) ?? null;
    const eligibility = evaluateRetryEligibility(row, deadLetter);

    if (!eligibility.eligible || !eligibility.workflow) {
      throw new ConflictError(
        eligibility.reason ?? 'Delivery is not eligible for retry.',
        'DELIVERY_NOT_RETRY_ELIGIBLE',
      );
    }

    if (eligibility.workflow === 'dead_letter_replay' && eligibility.deadLetterId) {
      const result = await deadLettersService.replayInWorkspace(
        eligibility.deadLetterId,
        actorUserId,
        workspaceId,
      );
      return {
        success: result.success,
        message: result.message,
        workflow: 'dead_letter_replay',
        deliveryId: row.id,
        deadLetterId: eligibility.deadLetterId,
      };
    }

    const alertData: AlertJobData = {
      paymentId: row.payment.id,
      txHash: row.payment.txHash,
      walletId: row.payment.walletId,
      amount: String(row.payment.amount),
      asset: row.payment.asset,
      assetIssuer: row.payment.assetIssuer ?? null,
      fromAddress: row.payment.fromAddress,
      receivedAt: row.payment.receivedAt.toISOString(),
    };

    await processAlertDispatch(alertData);
    const delivered = await alreadyDelivered(row.deliveryKey);

    return {
      success: delivered,
      message: delivered
        ? 'Delivery retried; provider acknowledged the delivery.'
        : 'Retry dispatched through the idempotent pipeline; awaiting provider confirmation.',
      workflow: 'delivery_retry',
      deliveryId: row.id,
      deadLetterId: null,
    };
  }

  private async fetchDeadLettersByKey(
    deliveryKeys: string[],
  ): Promise<Map<string, DeadLetterRow>> {
    const map = new Map<string, DeadLetterRow>();
    const uniqueKeys = Array.from(new Set(deliveryKeys.filter(Boolean)));
    if (uniqueKeys.length === 0) {
      return map;
    }

    const rows = (await prisma.deadLetter.findMany({
      where: {
        deliveryKey: { in: uniqueKeys },
      },
      orderBy: [{ failedAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        deliveryKey: true,
        status: true,
        failureClass: true,
        failureReason: true,
        error: true,
        payload: true,
        attemptsMade: true,
        retryCount: true,
        quarantinedAt: true,
        failedAt: true,
      },
    })) as unknown as DeadLetterRow[];

    for (const dl of rows) {
      if (dl.deliveryKey && !map.has(dl.deliveryKey)) {
        map.set(dl.deliveryKey, dl);
      }
    }

    return map;
  }
}

export const deliveryActivityService = new DeliveryActivityService();
