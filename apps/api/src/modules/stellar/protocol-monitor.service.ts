import * as StellarSdk from 'stellar-sdk';
import { prisma } from '../../lib/prisma';
import { createLogger } from '../../lib/logger';
import { stellarNetwork } from '../../config/network';
import { deliverUserAlert, escapeTelegramHtml } from './alert-delivery';

/**
 * Network protocol & ledger-cadence monitor (#1170).
 *
 * Reads closed ledger headers and watches for the things that break payment
 * apps without warning:
 *
 *  - a change in `protocolVersion`, `baseFeeInStroops`, `baseReserveInStroops`
 *    or `maxTxSetSize` between consecutive ledgers (the visible result of a
 *    network upgrade or a validator vote taking effect);
 *  - slow ledger closes. Closes over 8s are counted as anomalies, and 3
 *    consecutive closes over 10s raise a latency advisory that clears once a
 *    ledger closes within 8s again (hysteresis, so a ledger hovering near the
 *    line does not flap).
 *
 * A header only shows an upgrade *after* it is applied, so this raises an alert
 * at activation, not before: the headers carry no advance schedule. Ledger
 * timestamps from Horizon have 1-second resolution, so durations are
 * multiples of 1000ms.
 */

const log = createLogger({ module: 'ProtocolMonitor' });

export const PROTOCOL_MONITOR_DEFAULTS = {
  /** Close-time samples kept for the rolling P50/P95. */
  windowSize: 200,
  /** A close slower than this counts as an anomaly. */
  anomalyCloseMs: 8_000,
  /** A close slower than this counts toward the consecutive-slow streak. */
  alertCloseMs: 10_000,
  /** Consecutive slow closes that raise the latency advisory. */
  consecutiveSlowLedgers: 3,
  /** No new ledger for this long marks the feed `stale`. */
  staleAfterMs: 60_000,
  /** Parameter changes kept in the status for display. */
  maxRecentChanges: 20,
} as const;

export interface LedgerHeader {
  sequence: number;
  /** ISO-8601 close time. */
  closedAt: string;
  protocolVersion: number;
  baseFeeInStroops: number;
  baseReserveInStroops: number;
  maxTxSetSize: number;
}

export const TRACKED_PARAMETERS = [
  'protocolVersion',
  'baseFeeInStroops',
  'baseReserveInStroops',
  'maxTxSetSize',
] as const;
export type TrackedParameter = (typeof TRACKED_PARAMETERS)[number];

export interface ParameterChange {
  parameter: TrackedParameter;
  from: number;
  to: number;
  /** Ledger whose header first showed the new value. */
  ledger: number;
  closedAt: string;
  /** Ledgers skipped between the previous header seen and this one (0 when contiguous). */
  missedLedgers: number;
}

export type AdvisoryKind =
  | 'protocol-upgrade'
  | 'base-fee-change'
  | 'base-reserve-change'
  | 'max-tx-set-size-change'
  | 'ledger-latency'
  | 'ledger-latency-recovered';

export type AdvisorySeverity = 'info' | 'warning' | 'critical';

export interface NetworkAdvisory {
  kind: AdvisoryKind;
  severity: AdvisorySeverity;
  title: string;
  message: string;
  ledger: number;
  closedAt: string;
  details: Record<string, number | string>;
}

export type ProtocolHealth = 'unknown' | 'healthy' | 'degraded' | 'stale';

export interface LedgerCadence {
  /** Close-time samples behind the percentiles. */
  sampleSize: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  /** Samples in the window above `anomalyThresholdMs`. */
  anomalousLedgers: number;
  anomalyThresholdMs: number;
  alertThresholdMs: number;
  /** Current run of closes above `alertThresholdMs`. */
  consecutiveSlowLedgers: number;
  /** Times a gap in the ledger sequence meant a close time could not be measured. */
  gapsObserved: number;
}

export interface ProtocolStatus {
  health: ProtocolHealth;
  protocolVersion: number | null;
  baseFeeInStroops: number | null;
  baseReserveInStroops: number | null;
  maxTxSetSize: number | null;
  latestLedger: { sequence: number; closedAt: string } | null;
  ledgerCadence: LedgerCadence;
  recentChanges: ParameterChange[];
  asOf: string;
}

export interface ProtocolMonitorOptions {
  windowSize?: number;
  anomalyCloseMs?: number;
  alertCloseMs?: number;
  consecutiveSlowLedgers?: number;
  staleAfterMs?: number;
  maxRecentChanges?: number;
}

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Horizon sends the fee/reserve fields as numbers today; accept numeric strings too. */
function toInt(value: unknown): number | null {
  if (typeof value === 'string' && /^\d+$/.test(value)) return toInt(Number(value));
  return isNonNegativeInt(value) ? value : null;
}

/**
 * Validates one Horizon `/ledgers` record. Returns null when any field the
 * monitor relies on is missing or malformed, so a bad record is skipped rather
 * than read as a protocol change.
 */
export function parseLedgerHeader(record: unknown): LedgerHeader | null {
  if (typeof record !== 'object' || record === null) return null;
  const r = record as Record<string, unknown>;
  const sequence = toInt(r.sequence);
  const protocolVersion = toInt(r.protocol_version);
  const baseFee = toInt(r.base_fee_in_stroops);
  const baseReserve = toInt(r.base_reserve_in_stroops);
  const maxTxSetSize = toInt(r.max_tx_set_size);
  if (
    sequence === null ||
    sequence <= 0 ||
    protocolVersion === null ||
    baseFee === null ||
    baseReserve === null ||
    maxTxSetSize === null ||
    typeof r.closed_at !== 'string' ||
    Number.isNaN(Date.parse(r.closed_at))
  ) {
    return null;
  }
  return {
    sequence,
    closedAt: r.closed_at,
    protocolVersion,
    baseFeeInStroops: baseFee,
    baseReserveInStroops: baseReserve,
    maxTxSetSize,
  };
}

/** Nearest-rank percentile of an ascending-sorted list; `p` in (0, 1]. */
export function percentile(sortedAscending: readonly number[], p: number): number | null {
  if (sortedAscending.length === 0) return null;
  const rank = Math.max(1, Math.ceil(p * sortedAscending.length));
  return sortedAscending[Math.min(rank, sortedAscending.length) - 1] ?? null;
}

const stroopsToXlm = (stroops: number): string => (stroops / 1e7).toFixed(7).replace(/0+$/, '').replace(/\.$/, '');

export class NetworkProtocolMonitor {
  private readonly opts: Required<ProtocolMonitorOptions>;
  private last: LedgerHeader | null = null;
  private closeTimesMs: number[] = [];
  private slowStreak = 0;
  private degraded = false;
  private gaps = 0;
  private changes: ParameterChange[] = [];

  constructor(options: ProtocolMonitorOptions = {}) {
    this.opts = { ...PROTOCOL_MONITOR_DEFAULTS, ...options };
  }

  /**
   * Replays ledger headers (in any order) and discards the advisories they would
   * have raised. Use it at startup so history from before the process started
   * does not alert a second time. The state the history implies is kept: if the
   * network is mid-slowdown it is already `degraded`, so a restart neither
   * repeats the advisory nor loses the later recovery notice.
   */
  seed(headers: readonly LedgerHeader[]): void {
    for (const header of [...headers].sort((a, b) => a.sequence - b.sequence)) {
      this.ingest(header);
    }
  }

  /**
   * Feeds the next closed ledger. Headers must arrive in ascending order;
   * duplicates and out-of-order headers are ignored. Returns the advisories this
   * ledger newly raised.
   */
  ingest(header: LedgerHeader): NetworkAdvisory[] {
    const previous = this.last;
    if (previous && header.sequence <= previous.sequence) return [];
    this.last = header;
    if (!previous) return [];

    const advisories: NetworkAdvisory[] = [];
    const missedLedgers = header.sequence - previous.sequence - 1;

    for (const parameter of TRACKED_PARAMETERS) {
      if (previous[parameter] === header[parameter]) continue;
      const change: ParameterChange = {
        parameter,
        from: previous[parameter],
        to: header[parameter],
        ledger: header.sequence,
        closedAt: header.closedAt,
        missedLedgers,
      };
      this.changes.push(change);
      advisories.push(this.advisoryForChange(change));
    }
    if (this.changes.length > this.opts.maxRecentChanges) {
      this.changes = this.changes.slice(-this.opts.maxRecentChanges);
    }

    if (missedLedgers > 0) {
      // The elapsed time spans several ledgers, so it is not one ledger's close time.
      this.gaps += 1;
      this.slowStreak = 0;
    } else {
      const closeMs = Date.parse(header.closedAt) - Date.parse(previous.closedAt);
      // Equal or reversed timestamps are clock noise, not a measurable close.
      if (closeMs > 0) advisories.push(...this.recordCloseTime(closeMs, header));
    }
    return advisories;
  }

  private recordCloseTime(closeMs: number, header: LedgerHeader): NetworkAdvisory[] {
    this.closeTimesMs.push(closeMs);
    if (this.closeTimesMs.length > this.opts.windowSize) {
      this.closeTimesMs.splice(0, this.closeTimesMs.length - this.opts.windowSize);
    }

    const out: NetworkAdvisory[] = [];
    this.slowStreak = closeMs > this.opts.alertCloseMs ? this.slowStreak + 1 : 0;

    if (!this.degraded && this.slowStreak >= this.opts.consecutiveSlowLedgers) {
      this.degraded = true;
      out.push({
        kind: 'ledger-latency',
        severity: 'critical',
        title: 'Stellar ledger close times are degraded',
        message:
          `${this.slowStreak} consecutive ledgers took longer than ${this.opts.alertCloseMs / 1000}s ` +
          `to close (latest: ${closeMs / 1000}s at ledger ${header.sequence}). ` +
          'Transactions may confirm late; expect timeouts and retries.',
        ledger: header.sequence,
        closedAt: header.closedAt,
        details: {
          latestCloseMs: closeMs,
          consecutiveSlowLedgers: this.slowStreak,
          thresholdMs: this.opts.alertCloseMs,
        },
      });
    } else if (this.degraded && closeMs <= this.opts.anomalyCloseMs) {
      this.degraded = false;
      out.push({
        kind: 'ledger-latency-recovered',
        severity: 'info',
        title: 'Stellar ledger close times have recovered',
        message: `Ledger ${header.sequence} closed in ${closeMs / 1000}s, back within the ${
          this.opts.anomalyCloseMs / 1000
        }s anomaly threshold.`,
        ledger: header.sequence,
        closedAt: header.closedAt,
        details: { latestCloseMs: closeMs, thresholdMs: this.opts.anomalyCloseMs },
      });
    }
    return out;
  }

  private advisoryForChange(change: ParameterChange): NetworkAdvisory {
    const base = { ledger: change.ledger, closedAt: change.closedAt };
    const details = { from: change.from, to: change.to, missedLedgers: change.missedLedgers };
    const where = `at ledger ${change.ledger}`;
    switch (change.parameter) {
      case 'protocolVersion':
        return {
          ...base,
          kind: 'protocol-upgrade',
          severity: 'warning',
          title: `Stellar protocol upgraded to version ${change.to}`,
          message:
            `Protocol version changed from ${change.from} to ${change.to} ${where}. ` +
            'Soroban resource limits, fees and reserves can change with a protocol upgrade; re-test transactions that sit near a limit.',
          details,
        };
      case 'baseFeeInStroops':
        return {
          ...base,
          kind: 'base-fee-change',
          severity: change.to > change.from ? 'warning' : 'info',
          title: `Stellar base fee ${change.to > change.from ? 'increased' : 'decreased'}`,
          message: `Base fee changed from ${change.from} to ${change.to} stroops per operation ${where}.`,
          details,
        };
      case 'baseReserveInStroops':
        return {
          ...base,
          kind: 'base-reserve-change',
          severity: 'warning',
          title: 'Stellar base reserve changed',
          message:
            `Base reserve changed from ${stroopsToXlm(change.from)} to ${stroopsToXlm(change.to)} XLM ${where}. ` +
            'Every account’s minimum balance moves with it.',
          details,
        };
      case 'maxTxSetSize':
        return {
          ...base,
          kind: 'max-tx-set-size-change',
          severity: change.to < change.from ? 'warning' : 'info',
          title: `Stellar max transaction set size ${change.to < change.from ? 'reduced' : 'increased'}`,
          message: `Max operations per ledger changed from ${change.from} to ${change.to} ${where}.`,
          details,
        };
    }
  }

  getStatus(nowMs: number = Date.now()): ProtocolStatus {
    const last = this.last;
    const sorted = [...this.closeTimesMs].sort((a, b) => a - b);
    const lastClosedMs = last ? Date.parse(last.closedAt) : null;

    let health: ProtocolHealth = 'unknown';
    if (last) {
      if (lastClosedMs !== null && nowMs - lastClosedMs > this.opts.staleAfterMs) health = 'stale';
      else if (this.degraded) health = 'degraded';
      else health = 'healthy';
    }

    return {
      health,
      protocolVersion: last?.protocolVersion ?? null,
      baseFeeInStroops: last?.baseFeeInStroops ?? null,
      baseReserveInStroops: last?.baseReserveInStroops ?? null,
      maxTxSetSize: last?.maxTxSetSize ?? null,
      latestLedger: last ? { sequence: last.sequence, closedAt: last.closedAt } : null,
      ledgerCadence: {
        sampleSize: sorted.length,
        p50Ms: percentile(sorted, 0.5),
        p95Ms: percentile(sorted, 0.95),
        maxMs: sorted.length ? sorted[sorted.length - 1]! : null,
        anomalousLedgers: sorted.filter((ms) => ms > this.opts.anomalyCloseMs).length,
        anomalyThresholdMs: this.opts.anomalyCloseMs,
        alertThresholdMs: this.opts.alertCloseMs,
        consecutiveSlowLedgers: this.slowStreak,
        gapsObserved: this.gaps,
      },
      recentChanges: [...this.changes],
      asOf: new Date(nowMs).toISOString(),
    };
  }
}

// ---------------------------------------------------------------------------
// Horizon access
// ---------------------------------------------------------------------------

export type LedgerFetcher = (limit: number) => Promise<unknown[]>;

/**
 * Fetches the newest `limit` ledger records, newest first, trying each
 * configured Horizon endpoint in turn.
 */
export const fetchRecentLedgerRecords: LedgerFetcher = async (limit) => {
  let lastError: unknown;
  for (const endpoint of stellarNetwork.horizonEndpoints) {
    try {
      const server = new StellarSdk.Horizon.Server(endpoint);
      const page = await server.ledgers().order('desc').limit(limit).call();
      return page.records as unknown[];
    } catch (error) {
      lastError = error;
      log.warn(`Horizon ${endpoint} ledger fetch failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('All Horizon endpoints failed');
};

/** Parses records and returns the valid headers in ascending ledger order. */
export function toAscendingHeaders(records: readonly unknown[]): LedgerHeader[] {
  return records
    .map(parseLedgerHeader)
    .filter((header): header is LedgerHeader => header !== null)
    .sort((a, b) => a.sequence - b.sequence);
}

const STATUS_CACHE_TTL_MS = 5_000;
let statusCache: { at: number; value: ProtocolStatus } | null = null;

/**
 * Builds the current protocol status from the most recent ledgers. Stateless
 * (a fresh monitor per call) so the API process needs no shared state with the
 * alerting worker; results are cached for a few seconds so polling clients
 * do not each hit Horizon.
 */
export async function loadProtocolStatus(
  deps: { fetchLedgers?: LedgerFetcher; now?: () => number; limit?: number; bypassCache?: boolean } = {},
): Promise<ProtocolStatus> {
  const now = deps.now ?? Date.now;
  if (!deps.bypassCache && statusCache && now() - statusCache.at < STATUS_CACHE_TTL_MS) {
    return statusCache.value;
  }
  const records = await (deps.fetchLedgers ?? fetchRecentLedgerRecords)(
    deps.limit ?? PROTOCOL_MONITOR_DEFAULTS.windowSize,
  );
  const monitor = new NetworkProtocolMonitor();
  monitor.seed(toAscendingHeaders(records));
  const value = monitor.getStatus(now());
  if (!deps.bypassCache) statusCache = { at: now(), value };
  return value;
}

export function resetProtocolStatusCache(): void {
  statusCache = null;
}

// ---------------------------------------------------------------------------
// Advisory broadcast
// ---------------------------------------------------------------------------

const SEVERITY_LABEL: Record<AdvisorySeverity, string> = { info: 'LOW', warning: 'MEDIUM', critical: 'HIGH' };

export function buildAdvisoryWebhookPayload(advisory: NetworkAdvisory): Record<string, unknown> {
  return {
    event: 'network.protocol_advisory',
    severity: SEVERITY_LABEL[advisory.severity],
    kind: advisory.kind,
    title: advisory.title,
    message: advisory.message,
    ledger: advisory.ledger,
    closedAt: advisory.closedAt,
    details: advisory.details,
    network: stellarNetwork.profile,
  };
}

export function buildAdvisoryTelegramMessage(advisory: NetworkAdvisory): string {
  const icon = advisory.severity === 'critical' ? '🚨' : advisory.severity === 'warning' ? '⚠️' : 'ℹ️';
  return `${icon} <b>${escapeTelegramHtml(advisory.title)}</b>\n${escapeTelegramHtml(advisory.message)}`;
}

export interface BroadcastDeps {
  listRecipientIds?: () => Promise<string[]>;
  deliver?: typeof deliverUserAlert;
  /** Concurrent deliveries; default 10. */
  concurrency?: number;
}

async function defaultRecipients(): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: {
      OR: [{ webhooks: { some: { isActive: true } } }, { notifyPrefs: { telegramEnabled: true } }],
    },
    select: { id: true },
  });
  return users.map((user) => user.id);
}

/**
 * Sends an advisory to every user with an active delivery channel. One user's
 * failure never blocks the rest. Resolves to how many deliveries succeeded and
 * failed.
 */
export async function broadcastAdvisory(
  advisory: NetworkAdvisory,
  deps: BroadcastDeps = {},
): Promise<{ delivered: number; failed: number }> {
  const recipients = await (deps.listRecipientIds ?? defaultRecipients)();
  const deliver = deps.deliver ?? deliverUserAlert;
  const payload = buildAdvisoryWebhookPayload(advisory);
  const telegram = buildAdvisoryTelegramMessage(advisory);
  const concurrency = Math.max(1, deps.concurrency ?? 10);

  let delivered = 0;
  let failed = 0;
  for (let i = 0; i < recipients.length; i += concurrency) {
    const results = await Promise.allSettled(
      recipients.slice(i, i + concurrency).map((userId) => deliver(userId, payload, telegram)),
    );
    for (const result of results) {
      if (result.status === 'fulfilled') delivered += 1;
      else {
        failed += 1;
        log.warn(`Advisory delivery failed: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
      }
    }
  }
  return { delivered, failed };
}
