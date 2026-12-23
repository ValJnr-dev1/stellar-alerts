import {
  calculateTtlRunway,
  fetchBatchedLedgerTtlEntries,
  TtlAlertDeduplicator,
  type EntryDurability,
  type TtlRunwayResult,
} from '../modules/soroban/ttl-runway-calculator';

export interface WatchedContractEntry {
  workspaceId: string;
  contractId: string;
  entryKey: string;
  durability: EntryDurability;
}

export interface TtlAlertSink {
  emit(alert: TtlRunwayResult): Promise<void>;
}

export async function runSorobanTtlPollCycle(params: {
  rpcUrl: string;
  watchedEntries: WatchedContractEntry[];
  deduplicator: TtlAlertDeduplicator;
  alertSink: TtlAlertSink;
  fetchImpl?: typeof fetch;
}): Promise<TtlRunwayResult[]> {
  if (params.watchedEntries.length === 0) return [];

  const { latestLedger, entries } = await fetchBatchedLedgerTtlEntries(
    params.rpcUrl,
    params.watchedEntries.map((e) => e.entryKey),
    params.fetchImpl,
  );

  const byKey = new Map(entries.map((e) => [e.key, e.liveUntilLedgerSeq]));
  const dispatched: TtlRunwayResult[] = [];

  for (const watched of params.watchedEntries) {
    const liveUntil = byKey.get(watched.entryKey);
    if (typeof liveUntil !== 'number') continue;

    const runway = calculateTtlRunway({
      workspaceId: watched.workspaceId,
      contractId: watched.contractId,
      entryKey: watched.entryKey,
      durability: watched.durability,
      liveUntilLedgerSeq: liveUntil,
      latestLedger,
    });

    if (params.deduplicator.shouldDispatch(watched.workspaceId, watched.contractId, runway.tier)) {
      await params.alertSink.emit(runway);
      dispatched.push(runway);
    }
  }

  return dispatched;
}
