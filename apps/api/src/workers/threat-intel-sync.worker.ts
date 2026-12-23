import { Worker, type ConnectionOptions, type Job } from 'bullmq';
import { env } from '../config/env';
import { prisma } from '../lib/prisma';
import { createLogger } from '../lib/logger';
import { createRedisConnectionConfig } from '../lib/queue';
import { WorkerLifecycleManager } from '../lib/worker-lifecycle';
import {
  threatIntelService,
  type RetroScanReport,
  type SourceSyncReport,
  type ThreatIntelService,
} from '../modules/secops/threat-intel.service';
import {
  THREAT_INTEL_QUEUE_NAME,
  scheduleFeedSync,
  type ThreatIntelJobData,
} from '../modules/secops/threat-intel.queue';

/**
 * Threat-intel sync worker (#1159).
 *
 * Consumes the `threat-intel` BullMQ queue:
 *   - `sync-feeds` (repeatable every THREAT_INTEL_SYNC_INTERVAL_MS): fetches
 *     every feed in THREAT_INTEL_FEEDS, upserts indicators, prunes delisted
 *     ones and refreshes the Redis lookup sets;
 *   - `retro-scan`: back-scans recent payments for a new high-severity
 *     indicator and emits THREAT_INTEL_MATCH alerts.
 *
 * On start it rebuilds the Redis index from PostgreSQL so lookups survive a
 * Redis flush. Runs under the supervisor when THREAT_INTEL_WORKER_ENABLED=true.
 */

const log = createLogger({ module: 'ThreatIntelSyncWorker' });

export const threatIntelLifecycle = new WorkerLifecycleManager({
  workerName: 'ThreatIntelSyncWorker',
  drainTimeoutMs: 60_000,
  maxInFlight: 1,
  autoRegisterSignals: true,
});

export function createThreatIntelProcessor(service: ThreatIntelService = threatIntelService) {
  return async function threatIntelProcessor(
    job: Pick<Job<ThreatIntelJobData>, 'data'>,
  ): Promise<SourceSyncReport[] | RetroScanReport> {
    const data = job.data;
    if (data.kind === 'sync') {
      const reports = await service.syncFeeds();
      const failed = reports.filter((report) => report.error);
      if (reports.length > 0 && failed.length === reports.length) {
        // Every feed failed: surface it as a job failure so BullMQ retries.
        throw new Error(`All ${reports.length} threat feeds failed to sync`);
      }
      return reports;
    }
    if (data.kind === 'retro-scan') {
      return service.runRetroactiveScan(data.indicatorId);
    }
    throw new Error(`Unknown threat-intel job kind: ${JSON.stringify(data)}`);
  };
}

/** Replies to supervisor IPC pings (see workers/supervisor.ts). */
function registerSupervisorHeartbeat() {
  process.on('message', (message: unknown) => {
    if (message && typeof message === 'object' && (message as { type?: unknown }).type === 'ping') {
      process.send?.({ type: 'pong' });
    }
  });
}

export async function runThreatIntelWorker(service: ThreatIntelService = threatIntelService): Promise<void> {
  try {
    await service.rebuildRedisIndex();
  } catch (err: unknown) {
    log.error({ err: err instanceof Error ? err.message : String(err) }, 'Initial threat-intel Redis rebuild failed');
  }

  const worker = new Worker<ThreatIntelJobData>(THREAT_INTEL_QUEUE_NAME, createThreatIntelProcessor(service), {
    connection: createRedisConnectionConfig() as ConnectionOptions,
    concurrency: 1,
  });
  worker.on('failed', (job, err) => {
    log.error({ kind: job?.data?.kind, err: err?.message }, 'Threat-intel job failed');
  });

  threatIntelLifecycle.registerCleanup('bullmq', async () => {
    await worker.close();
  });
  threatIntelLifecycle.registerCleanup('prisma', async () => {
    await prisma.$disconnect();
  });

  await scheduleFeedSync(env.THREAT_INTEL_SYNC_INTERVAL_MS);
  threatIntelLifecycle.markRunning();
  log.info({ intervalMs: env.THREAT_INTEL_SYNC_INTERVAL_MS }, 'Threat-intel sync worker started');
}

if (require.main === module) {
  registerSupervisorHeartbeat();
  runThreatIntelWorker().catch((err: unknown) => {
    log.error({ err: err instanceof Error ? err.message : String(err) }, 'Threat-intel worker failed to start');
    process.exit(1);
  });
}
