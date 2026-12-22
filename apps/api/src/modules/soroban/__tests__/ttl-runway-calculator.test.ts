import { describe, expect, it, vi } from 'vitest';
import {
  calculateTtlRunway,
  TtlAlertDeduplicator,
} from '../ttl-runway-calculator';
import { runSorobanTtlPollCycle } from '../../../workers/soroban-ttl.worker';

describe('Soroban State Archival TTL Runway Calculator (#1119)', () => {
  it('calculates remaining ledgers, hours, and distinguishes restorable Persistent vs Temporary entries', () => {
    const persistentWarning = calculateTtlRunway({
      workspaceId: 'ws-1',
      contractId: 'CABC',
      entryKey: 'key-1',
      durability: 'Persistent',
      liveUntilLedgerSeq: 100_000 + 50_000,
      latestLedger: 100_000,
    });
    expect(persistentWarning.restorable).toBe(true);
    expect(persistentWarning.tier).toBe('WARNING_7D');
    expect(persistentWarning.severity).toBe('warning');

    const tempCritical = calculateTtlRunway({
      workspaceId: 'ws-1',
      contractId: 'CABC',
      entryKey: 'key-2',
      durability: 'Temporary',
      liveUntilLedgerSeq: 100_000 + 50_000,
      latestLedger: 100_000,
    });
    expect(tempCritical.restorable).toBe(false);
    expect(tempCritical.severity).toBe('critical');
  });

  it('handles already-archived negative ledger delta as ARCHIVED', () => {
    const archived = calculateTtlRunway({
      workspaceId: 'ws-1',
      contractId: 'CABC',
      entryKey: 'key-expired',
      durability: 'Instance',
      liveUntilLedgerSeq: 99_000,
      latestLedger: 100_000,
    });
    expect(archived.remainingLedgers).toBe(-1000);
    expect(archived.tier).toBe('ARCHIVED');
    expect(archived.severity).toBe('critical');
  });

  it('deduplicates alerts per (workspaceId, contractId, thresholdTier) across worker poll cycles', async () => {
    const dedup = new TtlAlertDeduplicator();
    const emitted: any[] = [];
    const fakeFetch = vi.fn().mockImplementation(async () => ({
      ok: true,
      json: async () => ({
        result: {
          latestLedger: 100_000,
          entries: [{ key: 'instance-key', liveUntilLedgerSeq: 101_000 }],
        },
      }),
    }));

    await runSorobanTtlPollCycle({
      rpcUrl: 'https://soroban-testnet.stellar.org',
      watchedEntries: [
        { workspaceId: 'ws-1', contractId: 'C1', entryKey: 'instance-key', durability: 'Instance' },
      ],
      deduplicator: dedup,
      alertSink: { emit: async (a) => { emitted.push(a); } },
      fetchImpl: fakeFetch as any,
    });

    // Second poll at same tier should be deduplicated
    await runSorobanTtlPollCycle({
      rpcUrl: 'https://soroban-testnet.stellar.org',
      watchedEntries: [
        { workspaceId: 'ws-1', contractId: 'C1', entryKey: 'instance-key', durability: 'Instance' },
      ],
      deduplicator: dedup,
      alertSink: { emit: async (a) => { emitted.push(a); } },
      fetchImpl: fakeFetch as any,
    });

    expect(emitted).toHaveLength(1);
    expect(emitted[0].tier).toBe('CRITICAL_24H');
  });
});
