import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/prisma', () => ({ prisma: { user: { findMany: vi.fn() } } }));
vi.mock('../alert-delivery', () => ({
  deliverUserAlert: vi.fn(),
  escapeTelegramHtml: (v: string) => v.replace(/</g, '&lt;'),
}));

import { prisma } from '../../../lib/prisma';
import {
  NetworkProtocolMonitor,
  PROTOCOL_MONITOR_DEFAULTS,
  broadcastAdvisory,
  buildAdvisoryTelegramMessage,
  buildAdvisoryWebhookPayload,
  loadProtocolStatus,
  parseLedgerHeader,
  percentile,
  resetProtocolStatusCache,
  toAscendingHeaders,
  type LedgerHeader,
  type NetworkAdvisory,
} from '../protocol-monitor.service';

const T0 = Date.parse('2026-06-01T00:00:00Z');

function header(sequence: number, closeOffsetSec: number, overrides: Partial<LedgerHeader> = {}): LedgerHeader {
  return {
    sequence,
    closedAt: new Date(T0 + closeOffsetSec * 1000).toISOString(),
    protocolVersion: 23,
    baseFeeInStroops: 100,
    baseReserveInStroops: 5_000_000,
    maxTxSetSize: 1000,
    ...overrides,
  };
}

/** Feeds ledgers whose close durations (seconds) are `durations`, starting at sequence 100. */
function feed(monitor: NetworkProtocolMonitor, durations: number[], overrides: Partial<LedgerHeader> = {}) {
  let seq = 100;
  let t = 0;
  const advisories: NetworkAdvisory[] = [];
  advisories.push(...monitor.ingest(header(seq, t, overrides)));
  for (const d of durations) {
    seq += 1;
    t += d;
    advisories.push(...monitor.ingest(header(seq, t, overrides)));
  }
  return { advisories, nextSeq: seq + 1, t };
}

describe('percentile', () => {
  it('uses nearest-rank', () => {
    const data = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(data, 0.5)).toBe(5);
    expect(percentile(data, 0.95)).toBe(10);
    expect(percentile(data, 0.1)).toBe(1);
    expect(percentile(data, 1)).toBe(10);
  });
  it('handles empty and single-element lists', () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([7], 0.95)).toBe(7);
  });
});

describe('parseLedgerHeader', () => {
  const record = {
    sequence: 5,
    closed_at: '2026-06-01T00:00:05Z',
    protocol_version: 23,
    base_fee_in_stroops: 100,
    base_reserve_in_stroops: 5000000,
    max_tx_set_size: 1000,
  };

  it('maps a Horizon ledger record', () => {
    expect(parseLedgerHeader(record)).toEqual({
      sequence: 5,
      closedAt: '2026-06-01T00:00:05Z',
      protocolVersion: 23,
      baseFeeInStroops: 100,
      baseReserveInStroops: 5000000,
      maxTxSetSize: 1000,
    });
  });

  it('accepts numeric strings', () => {
    expect(parseLedgerHeader({ ...record, base_fee_in_stroops: '100' })?.baseFeeInStroops).toBe(100);
  });

  it.each([
    ['null', null],
    ['missing protocol_version', { ...record, protocol_version: undefined }],
    ['negative fee', { ...record, base_fee_in_stroops: -1 }],
    ['fractional reserve', { ...record, base_reserve_in_stroops: 1.5 }],
    ['non-numeric string', { ...record, max_tx_set_size: 'lots' }],
    ['bad timestamp', { ...record, closed_at: 'yesterday' }],
    ['zero sequence', { ...record, sequence: 0 }],
  ])('returns null for %s', (_name, bad) => {
    expect(parseLedgerHeader(bad)).toBeNull();
  });

  it('drops malformed records and sorts the rest ascending', () => {
    const headers = toAscendingHeaders([{ ...record, sequence: 9 }, { junk: true }, { ...record, sequence: 7 }]);
    expect(headers.map((h) => h.sequence)).toEqual([7, 9]);
  });
});

describe('parameter change detection', () => {
  it.each([
    ['protocolVersion', { protocolVersion: 24 }, 'protocol-upgrade', 'warning'],
    ['baseFeeInStroops', { baseFeeInStroops: 200 }, 'base-fee-change', 'warning'],
    ['baseReserveInStroops', { baseReserveInStroops: 10_000_000 }, 'base-reserve-change', 'warning'],
    ['maxTxSetSize', { maxTxSetSize: 500 }, 'max-tx-set-size-change', 'warning'],
  ] as const)('detects a %s change', (parameter, change, kind, severity) => {
    const monitor = new NetworkProtocolMonitor();
    monitor.ingest(header(100, 0));
    const advisories = monitor.ingest(header(101, 5, change));
    expect(advisories).toHaveLength(1);
    expect(advisories[0]).toMatchObject({ kind, severity, ledger: 101 });
    const status = monitor.getStatus(T0 + 5000);
    expect(status.recentChanges).toEqual([
      expect.objectContaining({
        parameter,
        from: header(100, 0)[parameter],
        to: header(101, 5, change)[parameter],
        ledger: 101,
        missedLedgers: 0,
      }),
    ]);
  });

  it('rates a fee decrease and a tx-set increase as informational', () => {
    const monitor = new NetworkProtocolMonitor();
    monitor.ingest(header(100, 0));
    const a = monitor.ingest(header(101, 5, { baseFeeInStroops: 50, maxTxSetSize: 2000 }));
    expect(a.map((x) => [x.kind, x.severity])).toEqual([
      ['base-fee-change', 'info'],
      ['max-tx-set-size-change', 'info'],
    ]);
  });

  it('reports each changed parameter separately when several change at once', () => {
    const monitor = new NetworkProtocolMonitor();
    monitor.ingest(header(100, 0));
    const a = monitor.ingest(header(101, 5, { protocolVersion: 24, baseFeeInStroops: 150 }));
    expect(a.map((x) => x.kind)).toEqual(['protocol-upgrade', 'base-fee-change']);
  });

  it('does not alert on the first header or on unchanged headers', () => {
    const monitor = new NetworkProtocolMonitor();
    const { advisories } = feed(monitor, [5, 5, 5, 5]);
    expect(advisories).toEqual([]);
    expect(monitor.getStatus(T0).recentChanges).toEqual([]);
  });

  it('alerts once per change, not on every later ledger', () => {
    const monitor = new NetworkProtocolMonitor();
    monitor.ingest(header(100, 0));
    expect(monitor.ingest(header(101, 5, { protocolVersion: 24 }))).toHaveLength(1);
    expect(monitor.ingest(header(102, 10, { protocolVersion: 24 }))).toEqual([]);
  });

  it('states the reserve in XLM and flags the missed ledgers when a gap hides the change', () => {
    const monitor = new NetworkProtocolMonitor();
    monitor.ingest(header(100, 0));
    const [advisory] = monitor.ingest(header(104, 20, { baseReserveInStroops: 10_000_000 }));
    expect(advisory!.message).toContain('0.5 to 1 XLM');
    expect(advisory!.details).toMatchObject({ missedLedgers: 3 });
  });

  it('keeps only the most recent changes', () => {
    const monitor = new NetworkProtocolMonitor({ maxRecentChanges: 3 });
    monitor.ingest(header(100, 0));
    for (let i = 1; i <= 6; i++) monitor.ingest(header(100 + i, i * 5, { baseFeeInStroops: 100 + i }));
    const changes = monitor.getStatus(T0).recentChanges;
    expect(changes.map((c) => c.to)).toEqual([104, 105, 106]);
  });
});

describe('ordering and duplicates', () => {
  it('ignores a repeated or older ledger, including one that "changes" a parameter', () => {
    const monitor = new NetworkProtocolMonitor();
    monitor.ingest(header(100, 0));
    monitor.ingest(header(101, 5));
    expect(monitor.ingest(header(101, 5, { protocolVersion: 99 }))).toEqual([]);
    expect(monitor.ingest(header(99, -5, { protocolVersion: 99 }))).toEqual([]);
    expect(monitor.getStatus(T0).protocolVersion).toBe(23);
    expect(monitor.getStatus(T0).ledgerCadence.sampleSize).toBe(1);
  });
});

describe('rolling close-time percentiles', () => {
  it('computes P50, P95 and max over the window', () => {
    const monitor = new NetworkProtocolMonitor();
    feed(monitor, [...Array(18).fill(5), 9, 12]);
    const cadence = monitor.getStatus(T0 + 200_000).ledgerCadence;
    expect(cadence).toMatchObject({ sampleSize: 20, p50Ms: 5000, p95Ms: 9000, maxMs: 12000 });
  });

  it('counts closes above 8s as anomalies, exactly 8s is not', () => {
    const monitor = new NetworkProtocolMonitor();
    feed(monitor, [5, 8, 9, 5, 10]);
    expect(monitor.getStatus(T0).ledgerCadence.anomalousLedgers).toBe(2);
  });

  it('keeps only the newest windowSize samples', () => {
    const monitor = new NetworkProtocolMonitor({ windowSize: 5 });
    feed(monitor, [30, 30, 30, 5, 5, 5, 5, 5]);
    const cadence = monitor.getStatus(T0).ledgerCadence;
    expect(cadence.sampleSize).toBe(5);
    expect(cadence.maxMs).toBe(5000);
  });

  it('reports nulls before any close time is measurable', () => {
    const monitor = new NetworkProtocolMonitor();
    monitor.ingest(header(100, 0));
    expect(monitor.getStatus(T0).ledgerCadence).toMatchObject({ sampleSize: 0, p50Ms: null, p95Ms: null, maxMs: null });
  });
});

describe('ledger latency advisory (3 consecutive closes over 10s)', () => {
  it('fires on the third consecutive slow ledger, not before', () => {
    const monitor = new NetworkProtocolMonitor();
    let seq = 100;
    let t = 0;
    monitor.ingest(header(seq, t));
    const results: NetworkAdvisory[][] = [];
    for (const d of [11, 12, 13]) {
      seq += 1;
      t += d;
      results.push(monitor.ingest(header(seq, t)));
    }
    expect(results[0]).toEqual([]);
    expect(results[1]).toEqual([]);
    expect(results[2]).toHaveLength(1);
    expect(results[2]![0]).toMatchObject({
      kind: 'ledger-latency',
      severity: 'critical',
      ledger: 103,
      details: { consecutiveSlowLedgers: 3, latestCloseMs: 13000, thresholdMs: 10000 },
    });
    expect(monitor.getStatus(T0 + t * 1000).health).toBe('degraded');
  });

  it('does not fire when a fast ledger breaks the streak', () => {
    const monitor = new NetworkProtocolMonitor();
    const { advisories } = feed(monitor, [11, 12, 5, 11, 12, 5, 11, 12]);
    expect(advisories).toEqual([]);
  });

  it('treats exactly 10s as not slow', () => {
    const monitor = new NetworkProtocolMonitor();
    const { advisories } = feed(monitor, [10, 10, 10, 10]);
    expect(advisories).toEqual([]);
  });

  it('raises the advisory once while the slowdown continues', () => {
    const monitor = new NetworkProtocolMonitor();
    const { advisories } = feed(monitor, [11, 11, 11, 11, 11, 11]);
    expect(advisories.filter((a) => a.kind === 'ledger-latency')).toHaveLength(1);
  });

  it('recovers only on a close within 8s, so 9s does not flap the state', () => {
    const monitor = new NetworkProtocolMonitor();
    const slow = feed(monitor, [11, 11, 11]);
    expect(slow.advisories).toHaveLength(1);

    const next = (d: number, seq: number, t: number) => monitor.ingest(header(seq, t + d));
    expect(next(9, slow.nextSeq, slow.t)).toEqual([]);
    expect(monitor.getStatus(T0 + (slow.t + 9) * 1000).health).toBe('degraded');

    const recovered = next(5, slow.nextSeq + 1, slow.t + 9);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({ kind: 'ledger-latency-recovered', severity: 'info' });
    expect(monitor.getStatus(T0 + (slow.t + 14) * 1000).health).toBe('healthy');
  });

  it('can fire again after recovering', () => {
    const monitor = new NetworkProtocolMonitor();
    const { advisories } = feed(monitor, [11, 11, 11, 5, 11, 11, 11]);
    expect(advisories.map((a) => a.kind)).toEqual(['ledger-latency', 'ledger-latency-recovered', 'ledger-latency']);
  });

  it('honours custom thresholds', () => {
    const monitor = new NetworkProtocolMonitor({ alertCloseMs: 6000, consecutiveSlowLedgers: 2 });
    const { advisories } = feed(monitor, [7, 7]);
    expect(advisories.map((a) => a.kind)).toEqual(['ledger-latency']);
  });
});

describe('gaps and clock noise', () => {
  it('skips the close time across a gap and resets the streak', () => {
    const monitor = new NetworkProtocolMonitor();
    monitor.ingest(header(100, 0));
    monitor.ingest(header(101, 11));
    monitor.ingest(header(102, 22));
    // Ledgers 103-105 were never seen; the 40s elapsed is not one ledger's close time.
    const a = monitor.ingest(header(106, 62));
    expect(a).toEqual([]);
    const cadence = monitor.getStatus(T0 + 62_000).ledgerCadence;
    expect(cadence.sampleSize).toBe(2);
    expect(cadence.gapsObserved).toBe(1);
    expect(cadence.consecutiveSlowLedgers).toBe(0);
    // A streak must be rebuilt from scratch after the gap.
    monitor.ingest(header(107, 73));
    monitor.ingest(header(108, 84));
    expect(monitor.ingest(header(109, 95)).map((x) => x.kind)).toEqual(['ledger-latency']);
  });

  it('ignores equal or reversed timestamps instead of recording a bogus duration', () => {
    const monitor = new NetworkProtocolMonitor();
    monitor.ingest(header(100, 10));
    monitor.ingest(header(101, 10));
    monitor.ingest(header(102, 5));
    expect(monitor.getStatus(T0).ledgerCadence.sampleSize).toBe(0);
  });
});

describe('seed', () => {
  it('builds the window without raising advisories', () => {
    const monitor = new NetworkProtocolMonitor();
    monitor.seed([
      header(100, 0),
      header(101, 5, { protocolVersion: 24 }),
      header(102, 10, { protocolVersion: 24 }),
    ]);
    const status = monitor.getStatus(T0 + 10_000);
    expect(status.ledgerCadence.sampleSize).toBe(2);
    expect(status.recentChanges).toHaveLength(1);
    expect(status.health).toBe('healthy');
  });

  it('keeps a slowdown in progress: no duplicate advisory after restart, and recovery still fires', () => {
    const monitor = new NetworkProtocolMonitor();
    monitor.seed([header(100, 0), header(101, 11), header(102, 22), header(103, 33), header(104, 44)]);
    expect(monitor.getStatus(T0 + 44_000).health).toBe('degraded');
    expect(monitor.ingest(header(105, 55))).toEqual([]);
    expect(monitor.ingest(header(106, 60)).map((a) => a.kind)).toEqual(['ledger-latency-recovered']);
  });

  it('accepts headers out of order', () => {
    const monitor = new NetworkProtocolMonitor();
    monitor.seed([header(102, 10), header(100, 0), header(101, 5)]);
    expect(monitor.getStatus(T0 + 10_000).latestLedger?.sequence).toBe(102);
  });
});

describe('health', () => {
  it('is unknown with no data', () => {
    expect(new NetworkProtocolMonitor().getStatus().health).toBe('unknown');
    expect(new NetworkProtocolMonitor().getStatus().protocolVersion).toBeNull();
  });

  it('is stale when the newest ledger is older than staleAfterMs, even if otherwise healthy', () => {
    const monitor = new NetworkProtocolMonitor();
    feed(monitor, [5, 5]);
    const lastClose = T0 + 10_000;
    expect(monitor.getStatus(lastClose + PROTOCOL_MONITOR_DEFAULTS.staleAfterMs).health).toBe('healthy');
    expect(monitor.getStatus(lastClose + PROTOCOL_MONITOR_DEFAULTS.staleAfterMs + 1).health).toBe('stale');
  });

  it('exposes the active parameters and latest ledger', () => {
    const monitor = new NetworkProtocolMonitor();
    feed(monitor, [5, 5]);
    expect(monitor.getStatus(T0 + 10_000)).toMatchObject({
      health: 'healthy',
      protocolVersion: 23,
      baseFeeInStroops: 100,
      baseReserveInStroops: 5_000_000,
      maxTxSetSize: 1000,
      latestLedger: { sequence: 102 },
      asOf: new Date(T0 + 10_000).toISOString(),
    });
  });
});

describe('loadProtocolStatus', () => {
  beforeEach(() => resetProtocolStatusCache());

  const records = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      sequence: 1000 - i,
      closed_at: new Date(T0 - i * 5000).toISOString(),
      protocol_version: 23,
      base_fee_in_stroops: 100,
      base_reserve_in_stroops: 5000000,
      max_tx_set_size: 1000,
    }));

  it('builds status from newest-first Horizon records', async () => {
    const status = await loadProtocolStatus({ fetchLedgers: async () => records(10), now: () => T0 });
    expect(status.latestLedger?.sequence).toBe(1000);
    expect(status.ledgerCadence).toMatchObject({ sampleSize: 9, p50Ms: 5000, p95Ms: 5000 });
    expect(status.health).toBe('healthy');
  });

  it('caches for a few seconds, then refetches', async () => {
    const fetchLedgers = vi.fn(async () => records(5));
    let now = T0;
    await loadProtocolStatus({ fetchLedgers, now: () => now });
    now += 4000;
    await loadProtocolStatus({ fetchLedgers, now: () => now });
    expect(fetchLedgers).toHaveBeenCalledTimes(1);
    now += 2000;
    await loadProtocolStatus({ fetchLedgers, now: () => now });
    expect(fetchLedgers).toHaveBeenCalledTimes(2);
  });

  it('propagates a fetch failure and does not cache it', async () => {
    const fetchLedgers = vi.fn().mockRejectedValueOnce(new Error('horizon down')).mockResolvedValue(records(3));
    await expect(loadProtocolStatus({ fetchLedgers, now: () => T0 })).rejects.toThrow('horizon down');
    await expect(loadProtocolStatus({ fetchLedgers, now: () => T0 })).resolves.toMatchObject({ health: 'healthy' });
  });

  it('reports unknown when Horizon returns nothing usable', async () => {
    const status = await loadProtocolStatus({ fetchLedgers: async () => [{ junk: 1 }], now: () => T0 });
    expect(status.health).toBe('unknown');
  });
});

describe('advisory delivery', () => {
  const advisory: NetworkAdvisory = {
    kind: 'protocol-upgrade',
    severity: 'warning',
    title: 'Upgraded to <24>',
    message: 'Protocol changed.',
    ledger: 101,
    closedAt: '2026-06-01T00:00:05.000Z',
    details: { from: 23, to: 24 },
  };

  it('builds a webhook payload with a stable event name and mapped severity', () => {
    expect(buildAdvisoryWebhookPayload(advisory)).toMatchObject({
      event: 'network.protocol_advisory',
      severity: 'MEDIUM',
      kind: 'protocol-upgrade',
      ledger: 101,
      details: { from: 23, to: 24 },
    });
    expect(buildAdvisoryWebhookPayload({ ...advisory, severity: 'critical' }).severity).toBe('HIGH');
    expect(buildAdvisoryWebhookPayload({ ...advisory, severity: 'info' }).severity).toBe('LOW');
  });

  it('escapes HTML in the Telegram message', () => {
    expect(buildAdvisoryTelegramMessage(advisory)).toContain('Upgraded to &lt;24>');
  });

  it('delivers to every recipient and isolates a failing one', async () => {
    const deliver = vi.fn(async (userId: string) => {
      if (userId === 'u2') throw new Error('webhook down');
    });
    const result = await broadcastAdvisory(advisory, {
      listRecipientIds: async () => ['u1', 'u2', 'u3'],
      deliver: deliver as never,
      concurrency: 2,
    });
    expect(result).toEqual({ delivered: 2, failed: 1 });
    expect(deliver).toHaveBeenCalledTimes(3);
    expect(deliver.mock.calls[0]![1]).toMatchObject({ event: 'network.protocol_advisory' });
  });

  it('limits concurrency to the configured batch size', async () => {
    let inFlight = 0;
    let peak = 0;
    const deliver = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
    };
    await broadcastAdvisory(advisory, {
      listRecipientIds: async () => Array.from({ length: 9 }, (_, i) => `u${i}`),
      deliver: deliver as never,
      concurrency: 3,
    });
    expect(peak).toBe(3);
  });

  it('by default targets users with an active webhook or Telegram enabled', async () => {
    vi.mocked(prisma.user.findMany).mockResolvedValue([{ id: 'a' }, { id: 'b' }] as never);
    const deliver = vi.fn();
    const result = await broadcastAdvisory(advisory, { deliver: deliver as never });
    expect(result.delivered).toBe(2);
    expect(prisma.user.findMany).toHaveBeenCalledWith({
      where: { OR: [{ webhooks: { some: { isActive: true } } }, { notifyPrefs: { telegramEnabled: true } }] },
      select: { id: true },
    });
  });
});
