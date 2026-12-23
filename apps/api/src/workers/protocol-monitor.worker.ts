import { createLogger } from '../lib/logger';
import { WorkerLifecycleManager } from '../lib/worker-lifecycle';
import {
  NetworkProtocolMonitor,
  broadcastAdvisory,
  fetchRecentLedgerRecords,
  toAscendingHeaders,
  type LedgerFetcher,
  type NetworkAdvisory,
  PROTOCOL_MONITOR_DEFAULTS,
} from '../modules/stellar/protocol-monitor.service';
import { registerSupervisorHeartbeat } from './supervisor';

const log = createLogger({ module: 'ProtocolMonitorWorker' });

export const protocolMonitorLifecycle = new WorkerLifecycleManager({
  workerName: 'ProtocolMonitor',
  drainTimeoutMs: 10_000,
  maxInFlight: 1,
  autoRegisterSignals: true,
});

/** Stellar closes a ledger about every 5s; polling at that cadence sees each one. */
export const PROTOCOL_MONITOR_POLL_MS = 5_000;
/** Newest ledgers fetched per poll; comfortably more than one poll interval produces. */
const POLL_BATCH = 20;

export interface ProtocolMonitorPassDeps {
  fetchLedgers?: LedgerFetcher;
  onAdvisory?: (advisory: NetworkAdvisory) => Promise<unknown> | unknown;
}

/**
 * One poll: fetch the newest ledgers, feed any not yet seen to the monitor and
 * hand each resulting advisory to `onAdvisory`. A failing sink is logged and
 * never aborts the pass, so one bad delivery cannot hide a later advisory.
 */
export async function runProtocolMonitorPass(
  monitor: NetworkProtocolMonitor,
  deps: ProtocolMonitorPassDeps = {},
): Promise<NetworkAdvisory[]> {
  const records = await (deps.fetchLedgers ?? fetchRecentLedgerRecords)(POLL_BATCH);
  const raised: NetworkAdvisory[] = [];
  for (const header of toAscendingHeaders(records)) {
    raised.push(...monitor.ingest(header));
  }
  const sink = deps.onAdvisory ?? broadcastAdvisory;
  for (const advisory of raised) {
    try {
      await sink(advisory);
    } catch (error) {
      log.error(`Advisory sink failed for ${advisory.kind}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return raised;
}

/**
 * Creates a monitor primed with recent history so a restart does not replay
 * advisories for changes that happened before the process started.
 */
export async function createSeededMonitor(fetchLedgers: LedgerFetcher = fetchRecentLedgerRecords) {
  const monitor = new NetworkProtocolMonitor();
  monitor.seed(toAscendingHeaders(await fetchLedgers(PROTOCOL_MONITOR_DEFAULTS.windowSize)));
  return monitor;
}

export async function runProtocolMonitor() {
  log.info('Starting network protocol & ledger cadence monitor');

  let monitor: NetworkProtocolMonitor | null = null;
  const poll = async () => {
    await protocolMonitorLifecycle.runTask(async () => {
      try {
        if (!monitor) {
          monitor = await createSeededMonitor();
          return;
        }
        await runProtocolMonitorPass(monitor);
      } catch (error) {
        log.error(`Poll failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  };

  await poll();
  protocolMonitorLifecycle.trackInterval(setInterval(poll, PROTOCOL_MONITOR_POLL_MS));
}

if (require.main === module) {
  registerSupervisorHeartbeat();
  runProtocolMonitor();
}
