import { env } from '../config/env';
import { createLogger } from '../lib/logger';
import { FootprintContentionAnalyzer, LedgerContentionReport } from '../modules/soroban/footprint-contention.service';
import {
  FootprintContentionIngestor,
  SnapshotStore,
  deliverFootprintContentionAlert,
  publishHotspotSnapshots,
} from '../modules/soroban/footprint-contention.ingestion';
import { registerSupervisorHeartbeat } from './supervisor';

/**
 * Footprint contention worker (#1164).
 *
 * Spawned by the supervisor when FOOTPRINT_CONTENTION_ENABLED is "true". Every
 * FOOTPRINT_CONTENTION_INTERVAL_MS it refreshes the set of watched contracts,
 * pulls every ledger closed since the previous tick from Soroban RPC, feeds
 * them to the analyzer (which alerts subscribers when more than
 * FOOTPRINT_CONTENTION_THRESHOLD of a contract's invocations collide on one
 * storage key), and publishes the rolling rankings to Redis for the API.
 */

const log = createLogger({ module: 'FootprintContentionWorker' });

export interface FootprintContentionWorkerConfig {
  enabled: boolean;
  intervalMs: number;
  threshold: number;
  windowLedgers: number;
}

type EnvSource = Partial<
  Record<
    | 'FOOTPRINT_CONTENTION_ENABLED'
    | 'FOOTPRINT_CONTENTION_INTERVAL_MS'
    | 'FOOTPRINT_CONTENTION_THRESHOLD'
    | 'FOOTPRINT_CONTENTION_WINDOW_LEDGERS',
    string | undefined
  >
>;

function readNumber(source: EnvSource, key: keyof EnvSource, fallback: number): number {
  const raw = source[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new RangeError(`${key} must be a number (got "${raw}")`);
  return value;
}

/** Parses and validates the worker settings; invalid values fail fast at startup. */
export function parseFootprintContentionConfig(source: EnvSource): FootprintContentionWorkerConfig {
  const enabled = (source.FOOTPRINT_CONTENTION_ENABLED ?? 'true').trim().toLowerCase() === 'true';
  const intervalMs = readNumber(source, 'FOOTPRINT_CONTENTION_INTERVAL_MS', 15_000);
  const threshold = readNumber(source, 'FOOTPRINT_CONTENTION_THRESHOLD', 0.3);
  const windowLedgers = readNumber(source, 'FOOTPRINT_CONTENTION_WINDOW_LEDGERS', 720);

  if (!Number.isInteger(intervalMs) || intervalMs < 1000) {
    throw new RangeError('FOOTPRINT_CONTENTION_INTERVAL_MS must be an integer of at least 1000');
  }
  if (!(threshold > 0 && threshold < 1)) {
    throw new RangeError('FOOTPRINT_CONTENTION_THRESHOLD must be a fraction between 0 and 1 (exclusive), e.g. 0.3');
  }
  if (!Number.isInteger(windowLedgers) || windowLedgers < 1) {
    throw new RangeError('FOOTPRINT_CONTENTION_WINDOW_LEDGERS must be a positive integer');
  }
  return { enabled, intervalMs, threshold, windowLedgers };
}

export interface ContentionPollerDeps {
  ingestor: Pick<FootprintContentionIngestor, 'pollOnce' | 'lastProcessedLedger'>;
  /** Latest closed ledger; 0 or less means unknown (RPC unavailable). */
  latestLedger: () => Promise<number>;
  /** Reloads the watched-contract set before each tick. */
  refreshMonitored: () => Promise<void>;
  /** Publishes rankings after each tick. */
  publish: () => Promise<unknown>;
}

export interface TickResult {
  ledgers: number;
  alerts: number;
  lastLedger: number | null;
}

export interface ContentionPoller {
  tick(): Promise<TickResult | null>;
  start(): void;
  stop(): void;
}

/**
 * Wraps the ingestor in an interval loop. The first tick (and the first tick
 * after a failure, e.g. when the cursor fell out of RPC retention) starts at
 * the latest ledger instead of backfilling; later ticks resume after the last
 * ledger covered. Overlapping ticks are skipped.
 */
export function createContentionPoller(deps: ContentionPollerDeps, intervalMs: number): ContentionPoller {
  let running = false;
  let restartFromLatest = true;
  let timer: ReturnType<typeof setInterval> | null = null;

  const tick = async (): Promise<TickResult | null> => {
    if (running) return null;
    running = true;
    try {
      try {
        await deps.refreshMonitored();
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Refreshing watched contracts failed; using the previous set');
      }

      let reports: LedgerContentionReport[];
      if (restartFromLatest || deps.ingestor.lastProcessedLedger === null) {
        const latest = await deps.latestLedger();
        if (latest <= 0) return null;
        reports = await deps.ingestor.pollOnce(latest);
        restartFromLatest = false;
      } else {
        reports = await deps.ingestor.pollOnce();
      }

      try {
        await deps.publish();
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Publishing contention rankings failed');
      }
      return {
        ledgers: reports.length,
        alerts: reports.reduce((n, r) => n + r.alerts.length, 0),
        lastLedger: deps.ingestor.lastProcessedLedger,
      };
    } catch (err) {
      restartFromLatest = true;
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Footprint contention poll failed; resuming from the latest ledger');
      return null;
    } finally {
      running = false;
    }
  };

  return {
    tick,
    start() {
      if (timer) return;
      void tick();
      timer = setInterval(() => void tick(), intervalMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

/** Production wiring: watched contracts from the Soroban subscription registry, alerts via the shared pipeline. */
export function buildFootprintContentionWorker(config: FootprintContentionWorkerConfig): {
  analyzer: FootprintContentionAnalyzer;
  poller: ContentionPoller;
} {
  let monitored = new Set<string>();
  const analyzer = new FootprintContentionAnalyzer({
    threshold: config.threshold,
    windowLedgers: config.windowLedgers,
    isMonitored: (contractId) => monitored.has(contractId),
    handlers: [deliverFootprintContentionAlert],
  });
  const ingestor = new FootprintContentionIngestor(analyzer);

  const poller = createContentionPoller(
    {
      ingestor,
      latestLedger: async () => {
        const { getSorobanLatestLedger } = await import('../lib/soroban');
        return getSorobanLatestLedger();
      },
      refreshMonitored: async () => {
        const { loadContractRegistry, getActiveContractIds } = await import('../lib/soroban');
        await loadContractRegistry();
        monitored = new Set(getActiveContractIds());
      },
      publish: async () => {
        const { getRedisClient } = await import('../lib/redis');
        const store: SnapshotStore | null = getRedisClient() ?? null;
        if (store) await publishHotspotSnapshots(analyzer, store);
      },
    },
    config.intervalMs,
  );
  return { analyzer, poller };
}

export function runFootprintContentionWorker(source: EnvSource = env): ContentionPoller | null {
  const config = parseFootprintContentionConfig(source);
  if (!config.enabled) {
    log.info('FOOTPRINT_CONTENTION_ENABLED is not "true"; worker idle');
    return null;
  }
  const { poller } = buildFootprintContentionWorker(config);
  log.info({ ...config }, 'Footprint contention worker started');
  poller.start();
  return poller;
}

if (require.main === module) {
  registerSupervisorHeartbeat();
  runFootprintContentionWorker();
}
