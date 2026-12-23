import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/prisma', () => ({ prisma: { user: { findMany: vi.fn() } } }));
vi.mock('../../modules/stellar/alert-delivery', () => ({ deliverUserAlert: vi.fn(), escapeTelegramHtml: (v: string) => v }));
vi.mock('../supervisor', () => ({ registerSupervisorHeartbeat: vi.fn() }));

import { NetworkProtocolMonitor } from '../../modules/stellar/protocol-monitor.service';
import { createSeededMonitor, runProtocolMonitorPass } from '../protocol-monitor.worker';

const T0 = Date.parse('2026-06-01T00:00:00Z');
const rec = (sequence: number, offsetSec: number, extra: Record<string, unknown> = {}) => ({
  sequence,
  closed_at: new Date(T0 + offsetSec * 1000).toISOString(),
  protocol_version: 23,
  base_fee_in_stroops: 100,
  base_reserve_in_stroops: 5000000,
  max_tx_set_size: 1000,
  ...extra,
});
/** Horizon returns newest first. */
const newestFirst = (...records: ReturnType<typeof rec>[]) => [...records].sort((a, b) => b.sequence - a.sequence);

describe('runProtocolMonitorPass', () => {
  it('feeds only unseen ledgers and delivers the advisories they raise', async () => {
    const monitor = new NetworkProtocolMonitor();
    monitor.seed([rec(100, 0), rec(101, 5)].map((r) => ({
      sequence: r.sequence, closedAt: r.closed_at, protocolVersion: 23, baseFeeInStroops: 100, baseReserveInStroops: 5000000, maxTxSetSize: 1000,
    })));
    const onAdvisory = vi.fn();
    const raised = await runProtocolMonitorPass(monitor, {
      fetchLedgers: async () => newestFirst(rec(100, 0), rec(101, 5), rec(102, 10, { protocol_version: 24 })),
      onAdvisory,
    });
    expect(raised.map((a) => a.kind)).toEqual(['protocol-upgrade']);
    expect(onAdvisory).toHaveBeenCalledOnce();
  });

  it('does not re-alert when the same ledgers are polled again', async () => {
    const monitor = new NetworkProtocolMonitor();
    const onAdvisory = vi.fn();
    const fetchLedgers = async () => newestFirst(rec(100, 0), rec(101, 5, { base_fee_in_stroops: 500 }));
    await runProtocolMonitorPass(monitor, { fetchLedgers, onAdvisory });
    await runProtocolMonitorPass(monitor, { fetchLedgers, onAdvisory });
    expect(onAdvisory).toHaveBeenCalledOnce();
  });

  it('keeps delivering later advisories when the sink fails on an earlier one', async () => {
    const monitor = new NetworkProtocolMonitor();
    const onAdvisory = vi.fn().mockRejectedValueOnce(new Error('sink down')).mockResolvedValue(undefined);
    const raised = await runProtocolMonitorPass(monitor, {
      fetchLedgers: async () => newestFirst(rec(100, 0), rec(101, 5, { protocol_version: 24, base_fee_in_stroops: 200 })),
      onAdvisory,
    });
    expect(raised).toHaveLength(2);
    expect(onAdvisory).toHaveBeenCalledTimes(2);
  });

  it('propagates a fetch failure so the caller can log and retry next tick', async () => {
    await expect(
      runProtocolMonitorPass(new NetworkProtocolMonitor(), {
        fetchLedgers: async () => {
          throw new Error('horizon down');
        },
      }),
    ).rejects.toThrow('horizon down');
  });

  it('raises the latency advisory across polls once three slow ledgers have arrived', async () => {
    const monitor = new NetworkProtocolMonitor();
    const onAdvisory = vi.fn();
    await runProtocolMonitorPass(monitor, { fetchLedgers: async () => newestFirst(rec(100, 0), rec(101, 11)), onAdvisory });
    await runProtocolMonitorPass(monitor, {
      fetchLedgers: async () => newestFirst(rec(100, 0), rec(101, 11), rec(102, 22), rec(103, 33)),
      onAdvisory,
    });
    expect(onAdvisory).toHaveBeenCalledOnce();
    expect(onAdvisory.mock.calls[0]![0]).toMatchObject({ kind: 'ledger-latency', ledger: 103 });
  });
});

describe('createSeededMonitor', () => {
  it('primes history without alerting on pre-start changes', async () => {
    const monitor = await createSeededMonitor(async () =>
      newestFirst(rec(100, 0), rec(101, 5, { protocol_version: 24 }), rec(102, 10, { protocol_version: 24 })),
    );
    expect(monitor.getStatus(T0 + 10_000).protocolVersion).toBe(24);
    const onAdvisory = vi.fn();
    const raised = await runProtocolMonitorPass(monitor, {
      fetchLedgers: async () => newestFirst(rec(101, 5, { protocol_version: 24 }), rec(102, 10, { protocol_version: 24 })),
      onAdvisory,
    });
    expect(raised).toEqual([]);
  });
});
