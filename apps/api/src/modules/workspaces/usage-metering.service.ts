import { prisma } from '../../lib/prisma';
import { redis, safeRedis, redisCache } from '../../lib/redis';

export type MeteredMetric =
  | 'watched_wallets'
  | 'webhook_deliveries'
  | 'alert_rules'
  | 'team_seats'
  | 'soroban_simulations'
  | 'api_requests';

export type PlanTier = 'free' | 'starter' | 'pro' | 'enterprise';

export const SOFT_CAP_THRESHOLDS = [80, 95, 100] as const;
export type SoftCapThreshold = (typeof SOFT_CAP_THRESHOLDS)[number];

export const ALL_METERED_METRICS: MeteredMetric[] = [
  'watched_wallets',
  'webhook_deliveries',
  'alert_rules',
  'team_seats',
  'soroban_simulations',
  'api_requests',
];

export const PLAN_ENTITLEMENTS: Record<PlanTier, Record<MeteredMetric, number>> = {
  free: {
    watched_wallets: 3,
    webhook_deliveries: 1_000,
    alert_rules: 5,
    team_seats: 1,
    soroban_simulations: 100,
    api_requests: 10_000,
  },
  starter: {
    watched_wallets: 15,
    webhook_deliveries: 25_000,
    alert_rules: 25,
    team_seats: 5,
    soroban_simulations: 2_500,
    api_requests: 150_000,
  },
  pro: {
    watched_wallets: 100,
    webhook_deliveries: 250_000,
    alert_rules: 200,
    team_seats: 25,
    soroban_simulations: 25_000,
    api_requests: 2_000_000,
  },
  enterprise: {
    watched_wallets: 10_000,
    webhook_deliveries: 10_000_000,
    alert_rules: 5_000,
    team_seats: 1_000,
    soroban_simulations: 500_000,
    api_requests: 50_000_000,
  },
};

export interface QuotaCheckResult {
  allowed: boolean;
  workspaceId: string;
  planTier: PlanTier;
  metric: MeteredMetric;
  current: number;
  limit: number;
  remaining: number;
  utilizationPct: number;
  periodKey: string;
  resetAt: string;
}

export interface SoftCapAlertEvent {
  workspaceId: string;
  periodKey: string;
  metric: MeteredMetric;
  threshold: SoftCapThreshold;
  current: number;
  limit: number;
  utilizationPct: number;
  ownerIds: string[];
  triggeredAt: string;
}

export type SoftCapNotifier = (event: SoftCapAlertEvent) => Promise<void> | void;

const PERIOD_KEY_TTL_SECONDS = 45 * 24 * 60 * 60; // 45 days so rollups have buffer

// In-memory degraded-mode fallback counters & HLL sets
const memoryCounters = new Map<string, number>();
const memorySets = new Map<string, Set<string>>();

export function getPeriodKey(date: Date = new Date()): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

export function getPeriodResetAt(periodKey: string): Date {
  const [yearStr, monthStr] = periodKey.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr); // 1..12
  return new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
}

function counterKey(workspaceId: string, periodKey: string, metric: MeteredMetric): string {
  return `usage:${workspaceId}:${periodKey}:${metric}`;
}

function hllKey(workspaceId: string, periodKey: string, metric: MeteredMetric): string {
  return `usage_hll:${workspaceId}:${periodKey}:${metric}`;
}

function alertDedupKey(
  workspaceId: string,
  periodKey: string,
  metric: MeteredMetric,
  threshold: SoftCapThreshold,
): string {
  return `usage_alert:${workspaceId}:${periodKey}:${metric}:${threshold}`;
}

function normalizePlanTier(raw?: string | null): PlanTier {
  const value = (raw || 'free').toLowerCase();
  if (value === 'starter' || value === 'pro' || value === 'enterprise') {
    return value;
  }
  return 'free';
}

export class UsageMeteringService {
  private readonly prismaClient = prisma as any;
  private notifier: SoftCapNotifier | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * Registers an optional notification dispatcher invoked on deduplicated
   * 80%, 95%, and 100% soft-cap threshold crossings.
   */
  setSoftCapNotifier(notifier: SoftCapNotifier | null): void {
    this.notifier = notifier;
  }

  getPlanLimit(planTier: PlanTier, metric: MeteredMetric): number {
    return PLAN_ENTITLEMENTS[planTier]?.[metric] ?? PLAN_ENTITLEMENTS.free[metric];
  }

  async resolveWorkspacePlan(workspaceId: string): Promise<{ planTier: PlanTier; ownerId: string | null }> {
    const workspace = await this.prismaClient.workspace.findUnique({
      where: { id: workspaceId },
      select: { planTier: true, ownerId: true },
    });
    if (!workspace) {
      return { planTier: 'free', ownerId: null };
    }
    return {
      planTier: normalizePlanTier(workspace.planTier),
      ownerId: workspace.ownerId ?? null,
    };
  }

  /**
   * Reads the current usage count for a metric in a billing period.
   */
  async getCurrentUsage(
    workspaceId: string,
    metric: MeteredMetric,
    periodKey: string = getPeriodKey(),
    useHyperLogLog = false,
  ): Promise<number> {
    if (useHyperLogLog) {
      const key = hllKey(workspaceId, periodKey, metric);
      return safeRedis(
        async (client) => client.pfcount(key),
        () => memorySets.get(key)?.size ?? 0,
      );
    }

    const key = counterKey(workspaceId, periodKey, metric);
    return safeRedis(
      async (client) => {
        const raw = await client.get(key);
        return raw ? parseInt(raw, 10) || 0 : 0;
      },
      () => memoryCounters.get(key) ?? 0,
    );
  }

  /**
   * Atomically increments a counter metric and emits deduplicated soft-cap
   * alerts at 80%, 95%, and 100% quota utilization.
   */
  async recordUsage(
    workspaceId: string,
    metric: MeteredMetric,
    amount = 1,
    options?: {
      periodKey?: string;
      planTier?: PlanTier;
      uniqueMemberId?: string;
    },
  ): Promise<QuotaCheckResult> {
    const periodKey = options?.periodKey ?? getPeriodKey();
    const resolved = options?.planTier
      ? { planTier: options.planTier, ownerId: null }
      : await this.resolveWorkspacePlan(workspaceId);
    const limit = this.getPlanLimit(resolved.planTier, metric);

    let current: number;
    if (options?.uniqueMemberId) {
      const key = hllKey(workspaceId, periodKey, metric);
      current = await safeRedis(
        async (client) => {
          await client.pfadd(key, options.uniqueMemberId!);
          await client.expire(key, PERIOD_KEY_TTL_SECONDS);
          return client.pfcount(key);
        },
        () => {
          let set = memorySets.get(key);
          if (!set) {
            set = new Set<string>();
            memorySets.set(key, set);
          }
          set.add(options.uniqueMemberId!);
          return set.size;
        },
      );
    } else {
      const key = counterKey(workspaceId, periodKey, metric);
      current = await safeRedis(
        async (client) => {
          const next = await client.incrby(key, amount);
          if (next === amount) {
            await client.expire(key, PERIOD_KEY_TTL_SECONDS);
          }
          return next;
        },
        () => {
          const next = (memoryCounters.get(key) ?? 0) + amount;
          memoryCounters.set(key, next);
          return next;
        },
      );
    }

    const utilizationPct = limit > 0 ? Math.round((current / limit) * 10000) / 100 : 100;
    await this.evaluateSoftCapAlerts(workspaceId, periodKey, metric, current, limit, utilizationPct);

    return {
      allowed: current <= limit,
      workspaceId,
      planTier: resolved.planTier,
      metric,
      current,
      limit,
      remaining: Math.max(0, limit - current),
      utilizationPct,
      periodKey,
      resetAt: getPeriodResetAt(periodKey).toISOString(),
    };
  }

  /**
   * Checks whether incrementing a metric by `incrementBy` fits within the
   * workspace's plan entitlement without mutating the counter.
   */
  async checkQuota(
    workspaceId: string,
    metric: MeteredMetric,
    incrementBy = 1,
    options?: { periodKey?: string; planTier?: PlanTier; useHyperLogLog?: boolean },
  ): Promise<QuotaCheckResult> {
    const periodKey = options?.periodKey ?? getPeriodKey();
    const resolved = options?.planTier
      ? { planTier: options.planTier, ownerId: null }
      : await this.resolveWorkspacePlan(workspaceId);
    const limit = this.getPlanLimit(resolved.planTier, metric);
    const current = await this.getCurrentUsage(
      workspaceId,
      metric,
      periodKey,
      Boolean(options?.useHyperLogLog),
    );
    const projected = current + incrementBy;
    const utilizationPct = limit > 0 ? Math.round((current / limit) * 10000) / 100 : 100;

    return {
      allowed: projected <= limit,
      workspaceId,
      planTier: resolved.planTier,
      metric,
      current,
      limit,
      remaining: Math.max(0, limit - current),
      utilizationPct,
      periodKey,
      resetAt: getPeriodResetAt(periodKey).toISOString(),
    };
  }

  /**
   * Returns a complete snapshot across every metered resource for a workspace.
   */
  async getUsageSummary(workspaceId: string, periodKey: string = getPeriodKey()) {
    const { planTier } = await this.resolveWorkspacePlan(workspaceId);
    const metrics = await Promise.all(
      ALL_METERED_METRICS.map(async (metric) => {
        const current = await this.getCurrentUsage(workspaceId, metric, periodKey);
        const limit = this.getPlanLimit(planTier, metric);
        const utilizationPct = limit > 0 ? Math.round((current / limit) * 10000) / 100 : 100;
        return {
          metric,
          current,
          limit,
          remaining: Math.max(0, limit - current),
          utilizationPct,
        };
      }),
    );

    return {
      workspaceId,
      planTier,
      periodKey,
      resetAt: getPeriodResetAt(periodKey).toISOString(),
      metrics,
    };
  }

  /**
   * Flushes Redis counters for a workspace (or all active workspaces) to
   * PostgreSQL `WorkspaceUsageRollup` rows.
   */
  async flushUsageToPostgres(
    workspaceId?: string,
    periodKey: string = getPeriodKey(),
  ): Promise<number> {
    const workspaces = workspaceId
      ? await this.prismaClient.workspace.findMany({
          where: { id: workspaceId },
          select: { id: true, planTier: true },
        })
      : await this.prismaClient.workspace.findMany({
          select: { id: true, planTier: true },
        });

    let flushed = 0;
    for (const ws of workspaces) {
      const planTier = normalizePlanTier(ws.planTier);
      for (const metric of ALL_METERED_METRICS) {
        const count = await this.getCurrentUsage(ws.id, metric, periodKey);
        const limitValue = this.getPlanLimit(planTier, metric);

        await this.prismaClient.workspaceUsageRollup.upsert({
          where: {
            workspaceId_periodKey_metric: {
              workspaceId: ws.id,
              periodKey,
              metric,
            },
          },
          update: { count, limitValue, flushedAt: new Date() },
          create: {
            workspaceId: ws.id,
            periodKey,
            metric,
            count,
            limitValue,
            flushedAt: new Date(),
          },
        });
        flushed++;
      }
    }

    return flushed;
  }

  /**
   * Resets period counters for a workspace on billing period rollover (clearing
   * previous period alert dedup markers for the new cycle).
   */
  async resetPeriodRollover(
    workspaceId: string,
    newPeriodKey: string = getPeriodKey(),
    previousPeriodKey?: string,
  ): Promise<{ workspaceId: string; previousPeriodKey: string | null; newPeriodKey: string }> {
    if (previousPeriodKey) {
      await this.flushUsageToPostgres(workspaceId, previousPeriodKey);
    }

    const keysToDelete: string[] = [];
    for (const metric of ALL_METERED_METRICS) {
      keysToDelete.push(counterKey(workspaceId, newPeriodKey, metric));
      keysToDelete.push(hllKey(workspaceId, newPeriodKey, metric));
      for (const threshold of SOFT_CAP_THRESHOLDS) {
        keysToDelete.push(alertDedupKey(workspaceId, newPeriodKey, metric, threshold));
      }
    }

    await safeRedis(
      async (client) => {
        if (keysToDelete.length > 0) {
          await client.del(...keysToDelete);
        }
      },
      () => {
        for (const k of keysToDelete) {
          memoryCounters.delete(k);
          memorySets.delete(k);
        }
      },
    );

    const newStart = new Date(`${newPeriodKey}-01T00:00:00.000Z`);
    const newEnd = getPeriodResetAt(newPeriodKey);
    await this.prismaClient.workspace
      .update({
        where: { id: workspaceId },
        data: { billingPeriodStart: newStart, billingPeriodEnd: newEnd },
      })
      .catch(() => undefined);

    return {
      workspaceId,
      previousPeriodKey: previousPeriodKey ?? null,
      newPeriodKey,
    };
  }

  /**
   * Starts hourly rollup flushing from Redis into PostgreSQL.
   */
  startUsageRollupScheduler(intervalMs = 60 * 60 * 1000): void {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => {
      void this.flushUsageToPostgres().catch((err: any) => {
        console.warn(`[UsageMetering] Hourly rollup flush failed: ${err?.message}`);
      });
    }, intervalMs);
    if (typeof this.flushTimer.unref === 'function') {
      this.flushTimer.unref();
    }
  }

  stopUsageRollupScheduler(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  /**
   * Evaluates 80%, 95%, and 100% soft-cap warning thresholds with deduplication.
   */
  private async evaluateSoftCapAlerts(
    workspaceId: string,
    periodKey: string,
    metric: MeteredMetric,
    current: number,
    limit: number,
    utilizationPct: number,
  ): Promise<void> {
    if (limit <= 0) return;

    for (const threshold of SOFT_CAP_THRESHOLDS) {
      if (utilizationPct < threshold) continue;

      const dedupKey = alertDedupKey(workspaceId, periodKey, metric, threshold);
      const claimed = await redisCache.setNx(dedupKey, '1', PERIOD_KEY_TTL_SECONDS);
      if (!claimed) continue;

      try {
        // Persist DB dedup record; ignore unique constraint collisions across instances
        await this.prismaClient.workspaceQuotaAlertLog.create({
          data: {
            workspaceId,
            periodKey,
            metric,
            threshold,
            usageCount: current,
            limitValue: limit,
          },
        });
      } catch {
        continue;
      }

      const owners = await this.prismaClient.workspaceMember.findMany({
        where: { workspaceId, role: 'OWNER', status: 'active' },
        select: { userId: true },
      });
      const ownerIds: string[] = owners.map((o: { userId: string }) => o.userId);

      await this.prismaClient.workspaceAuditLog
        .create({
          data: {
            workspaceId,
            actorType: 'system',
            action: 'quota.threshold_crossed',
            targetType: 'workspace_quota',
            targetId: `${periodKey}:${metric}`,
            metadata: { metric, threshold, current, limit, utilizationPct, ownerIds },
          },
        })
        .catch(() => undefined);

      if (this.notifier) {
        await Promise.resolve(
          this.notifier({
            workspaceId,
            periodKey,
            metric,
            threshold,
            current,
            limit,
            utilizationPct,
            ownerIds,
            triggeredAt: new Date().toISOString(),
          }),
        );
      }
    }
  }

  /** Helper exposed for unit tests / clean shutdown. */
  async clearMemoryCounters(): Promise<void> {
    memoryCounters.clear();
    memorySets.clear();
    void redis;
  }
}

export const usageMeteringService = new UsageMeteringService();
