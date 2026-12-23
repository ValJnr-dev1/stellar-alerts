import { Queue, type ConnectionOptions } from 'bullmq';
import { createLogger } from '../../lib/logger';
import { createRedisConnectionConfig } from '../../lib/queue';
import { registerRedisCleanupTask } from '../../lib/redis';

/**
 * BullMQ queue for the threat-intel worker (#1159): the repeatable feed sync
 * and on-demand retroactive exposure scans. Created lazily so importing this
 * module never opens a Redis connection.
 */

export const THREAT_INTEL_QUEUE_NAME = 'threat-intel';
export const THREAT_INTEL_SYNC_SCHEDULER_ID = 'threat-intel-sync';
const ENQUEUE_TIMEOUT_MS = 5_000;

export type ThreatIntelJobData =
  | { kind: 'sync' }
  | { kind: 'retro-scan'; indicatorId: string };

const log = createLogger({ module: 'ThreatIntelQueue' });

let queue: Queue<ThreatIntelJobData> | null = null;

export function getThreatIntelQueue(): Queue<ThreatIntelJobData> {
  if (!queue) {
    const created = new Queue<ThreatIntelJobData>(THREAT_INTEL_QUEUE_NAME, {
      connection: createRedisConnectionConfig() as ConnectionOptions,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: 100,
        removeOnFail: 500,
      },
    });
    queue = created;
    registerRedisCleanupTask(async () => {
      await created.close().catch(() => {});
    });
  }
  return queue;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Enqueues a retroactive scan for a newly added (or escalated) indicator. One
 * job per indicator per day (deduplicated by job id). Returns false when the
 * queue is unreachable so the caller can fall back to scanning inline.
 */
export async function enqueueRetroactiveScan(indicatorId: string, now: Date = new Date()): Promise<boolean> {
  const day = now.toISOString().slice(0, 10);
  try {
    await withTimeout(
      getThreatIntelQueue().add(
        'retro-scan',
        { kind: 'retro-scan', indicatorId },
        { jobId: `retro-scan_${indicatorId}_${day}` },
      ),
      ENQUEUE_TIMEOUT_MS,
    );
    return true;
  } catch (err: unknown) {
    log.warn(
      { indicatorId, err: err instanceof Error ? err.message : String(err) },
      'Failed to enqueue threat-intel retroactive scan',
    );
    return false;
  }
}

/** Enqueues an immediate feed sync (manual trigger from the admin API). */
export async function enqueueFeedSync(): Promise<boolean> {
  try {
    await withTimeout(getThreatIntelQueue().add('sync-feeds', { kind: 'sync' }), ENQUEUE_TIMEOUT_MS);
    return true;
  } catch (err: unknown) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Failed to enqueue threat-intel sync');
    return false;
  }
}

/** Installs (or updates) the repeatable sync job. Idempotent across restarts. */
export async function scheduleFeedSync(everyMs: number): Promise<void> {
  await getThreatIntelQueue().upsertJobScheduler(
    THREAT_INTEL_SYNC_SCHEDULER_ID,
    { every: everyMs },
    { name: 'sync-feeds', data: { kind: 'sync' } },
  );
}
