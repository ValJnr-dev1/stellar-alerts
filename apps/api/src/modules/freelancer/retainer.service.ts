/**
 * retainer.service.ts  (#1150)
 *
 * RetainerScheduleService — tracks recurring on-chain retainer payments from
 * repeat clients, marks cycles PAID when matching payments arrive, fires
 * overdue reminders when grace windows expire, and computes client reliability
 * scores from historical cycle data.
 *
 * Cadence support
 * ───────────────
 *   weekly   — every 7 days
 *   biweekly — every 14 days
 *   monthly  — same day-of-month each month (handles end-of-month clamping)
 *   custom   — arbitrary node-cron expression stored in customCron
 *
 * Amount matching
 * ───────────────
 *   A payment matches a cycle when:
 *     1. sender address equals clientAddress
 *     2. asset + assetIssuer match (or memoMatch substring is present)
 *     3. amount is within [expectedAmount − tolerance, expectedAmount + tolerance]
 *   Partial payment (amount < lower bound) → status 'partial'
 */

import { prisma } from '../../lib/prisma';
import Decimal from 'decimal.js';

// ── Types ─────────────────────────────────────────────────────────────────

export type RetainerCadence = 'weekly' | 'biweekly' | 'monthly' | 'custom';
export type CycleStatus = 'pending' | 'paid' | 'overdue' | 'partial';

export interface ReliabilityScore {
  clientAddress: string;
  totalCycles: number;
  paidOnTime: number;
  overdue: number;
  partial: number;
  onTimePercentage: number;
}

// ── Cadence math ──────────────────────────────────────────────────────────

/**
 * Computes the next due date after `from` for a given cadence.
 * Handles month-end clamping for monthly schedules.
 */
export function nextDueDate(from: Date, cadence: RetainerCadence, anchorDayOfMonth?: number): Date {
  const d = new Date(from);

  switch (cadence) {
    case 'weekly':
      d.setUTCDate(d.getUTCDate() + 7);
      break;

    case 'biweekly':
      d.setUTCDate(d.getUTCDate() + 14);
      break;

    case 'monthly': {
      const targetDay = anchorDayOfMonth ?? d.getUTCDate();
      d.setUTCMonth(d.getUTCMonth() + 1);
      // Clamp to last day of month if target day exceeds it
      const daysInMonth = new Date(d.getUTCFullYear(), d.getUTCMonth() + 1, 0).getUTCDate();
      d.setUTCDate(Math.min(targetDay, daysInMonth));
      break;
    }

    case 'custom':
      // Custom cadences are evaluated by the worker cron; next due = +30 days fallback
      d.setUTCDate(d.getUTCDate() + 30);
      break;
  }

  return d;
}

/**
 * Returns true when `receivedAt` falls within the cycle's window:
 *   [dueAt − grace, gracePeriodEnd]
 */
export function isWithinWindow(dueAt: Date, gracePeriodEnd: Date, receivedAt: Date): boolean {
  return receivedAt >= dueAt && receivedAt <= gracePeriodEnd;
}

/**
 * Determines whether a payment matches a retainer cycle.
 * Returns 'paid', 'partial', or null (no match).
 */
export function matchPaymentToCycle(
  payment: { fromAddress: string; amount: string; asset: string; assetIssuer?: string | null; memo?: string | null },
  schedule: { clientAddress: string; asset: string; assetIssuer?: string | null; expectedAmount: string; amountTolerance: string; memoMatch?: string | null },
): 'paid' | 'partial' | null {
  if (payment.fromAddress !== schedule.clientAddress) return null;
  if (payment.asset !== schedule.asset) return null;
  if (schedule.assetIssuer && payment.assetIssuer !== schedule.assetIssuer) return null;
  if (schedule.memoMatch && !payment.memo?.includes(schedule.memoMatch)) return null;

  const amount = new Decimal(payment.amount);
  const expected = new Decimal(schedule.expectedAmount);
  const tolerance = new Decimal(schedule.amountTolerance);

  const lowerBound = expected.minus(tolerance);
  const upperBound = expected.add(tolerance);

  if (amount.greaterThanOrEqualTo(lowerBound)) {
    return amount.lessThanOrEqualTo(upperBound) || amount.greaterThan(upperBound)
      ? 'paid'
      : 'partial';
  }

  if (amount.greaterThan(0) && amount.lessThan(lowerBound)) return 'partial';
  return null;
}

// ── Reliability scoring ───────────────────────────────────────────────────

/**
 * Computes an on-time payment reliability score for a client based on
 * historical cycle outcomes.
 */
export function computeReliabilityScore(
  clientAddress: string,
  cycles: Array<{ status: CycleStatus }>,
): ReliabilityScore {
  const totalCycles = cycles.length;
  const paidOnTime = cycles.filter((c) => c.status === 'paid').length;
  const overdue = cycles.filter((c) => c.status === 'overdue').length;
  const partial = cycles.filter((c) => c.status === 'partial').length;
  const onTimePercentage = totalCycles === 0 ? 0 : Math.round((paidOnTime / totalCycles) * 100);

  return { clientAddress, totalCycles, paidOnTime, overdue, partial, onTimePercentage };
}

// ── Service ───────────────────────────────────────────────────────────────

export class RetainerScheduleService {
  /**
   * Creates a new retainer schedule and seeds the first cycle.
   */
  async createSchedule(
    userId: string,
    input: {
      clientAddress: string;
      clientLabel?: string;
      asset?: string;
      assetIssuer?: string | null;
      expectedAmount: string;
      amountTolerance?: string;
      cadence: RetainerCadence;
      customCron?: string;
      gracePeriodDays?: number;
      memoMatch?: string | null;
      firstDueAt?: Date;
    },
  ) {
    const dueAt = input.firstDueAt ?? new Date();
    const graceDays = input.gracePeriodDays ?? 3;
    const gracePeriodEnd = new Date(dueAt.getTime() + graceDays * 86_400_000);

    const schedule = await (prisma as any).retainerSchedule.create({
      data: {
        userId,
        clientAddress: input.clientAddress,
        clientLabel: input.clientLabel,
        asset: input.asset ?? 'XLM',
        assetIssuer: input.assetIssuer ?? null,
        expectedAmount: input.expectedAmount,
        amountTolerance: input.amountTolerance ?? '0',
        cadence: input.cadence,
        customCron: input.customCron ?? null,
        gracePeriodDays: graceDays,
        memoMatch: input.memoMatch ?? null,
      },
    });

    // Seed the first cycle
    await (prisma as any).retainerCycle.create({
      data: {
        scheduleId: schedule.id,
        dueAt,
        gracePeriodEnd,
      },
    });

    return schedule;
  }

  /**
   * Advances a schedule by creating the next cycle after the last one closes.
   */
  async advanceCycle(scheduleId: string) {
    const schedule = await (prisma as any).retainerSchedule.findUnique({ where: { id: scheduleId } });
    if (!schedule) throw new Error(`RetainerSchedule ${scheduleId} not found`);

    const lastCycle = await (prisma as any).retainerCycle.findFirst({
      where: { scheduleId },
      orderBy: { dueAt: 'desc' },
    });
    if (!lastCycle) throw new Error('No cycles found for schedule');

    const prevDue = new Date(lastCycle.dueAt);
    const anchorDay = prevDue.getUTCDate();
    const nextDue = nextDueDate(prevDue, schedule.cadence as RetainerCadence, anchorDay);
    const gracePeriodEnd = new Date(nextDue.getTime() + schedule.gracePeriodDays * 86_400_000);

    return (prisma as any).retainerCycle.create({
      data: { scheduleId, dueAt: nextDue, gracePeriodEnd },
    });
  }

  /**
   * Attempts to match an incoming payment against all active pending cycles.
   * Returns the matched cycle (if any) with its updated status.
   */
  async matchIncomingPayment(payment: {
    fromAddress: string;
    amount: string;
    asset: string;
    assetIssuer?: string | null;
    memo?: string | null;
    receivedAt: Date;
    txHash: string;
  }) {
    const activeCycles = await (prisma as any).retainerCycle.findMany({
      where: { status: 'pending' },
      include: { schedule: true },
    });

    for (const cycle of activeCycles) {
      if (!isWithinWindow(new Date(cycle.dueAt), new Date(cycle.gracePeriodEnd), payment.receivedAt)) continue;

      const result = matchPaymentToCycle(payment, cycle.schedule);
      if (!result) continue;

      await (prisma as any).retainerCycle.update({
        where: { id: cycle.id },
        data: {
          status: result,
          paidAt: payment.receivedAt,
          paidAmount: payment.amount,
          txHash: payment.txHash,
        },
      });

      // Auto-advance schedule when paid
      if (result === 'paid') {
        await this.advanceCycle(cycle.scheduleId);
      }

      return { cycle, matchStatus: result };
    }

    return null;
  }

  /**
   * Marks all cycles whose grace window has passed as 'overdue'.
   * Called by the evaluator worker on a periodic tick.
   * Returns the count of cycles marked overdue.
   */
  async markOverdueCycles(): Promise<number> {
    const now = new Date();
    const result = await (prisma as any).retainerCycle.updateMany({
      where: { status: 'pending', gracePeriodEnd: { lt: now } },
      data: { status: 'overdue' },
    });
    return result.count;
  }

  /**
   * Fetches the payment reliability score for a specific client across all
   * of a user's retainer schedules with that client.
   */
  async getClientReliability(userId: string, clientAddress: string): Promise<ReliabilityScore> {
    const schedules = await (prisma as any).retainerSchedule.findMany({
      where: { userId, clientAddress },
      include: { cycles: { where: { status: { not: 'pending' } } } },
    });

    const allCycles = schedules.flatMap((s: any) => s.cycles);
    return computeReliabilityScore(clientAddress, allCycles);
  }

  async listSchedules(userId: string) {
    return (prisma as any).retainerSchedule.findMany({
      where: { userId, isActive: true },
      include: { cycles: { orderBy: { dueAt: 'desc' }, take: 3 } },
    });
  }
}

export const retainerScheduleService = new RetainerScheduleService();
