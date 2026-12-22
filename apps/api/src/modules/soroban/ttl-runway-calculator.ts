export type EntryDurability = 'Instance' | 'Persistent' | 'Temporary';

export type TtlThresholdTier = 'OK' | 'WARNING_7D' | 'CRITICAL_24H' | 'ARCHIVED';

export interface TtlRunwayInput {
  workspaceId: string;
  contractId: string;
  entryKey: string;
  durability: EntryDurability;
  liveUntilLedgerSeq: number;
  latestLedger: number;
  avgLedgerCloseSeconds?: number;
}

export interface TtlRunwayResult {
  workspaceId: string;
  contractId: string;
  entryKey: string;
  durability: EntryDurability;
  remainingLedgers: number;
  estimatedHoursRemaining: number;
  estimatedDaysRemaining: number;
  restorable: boolean;
  tier: TtlThresholdTier;
  severity: 'info' | 'warning' | 'critical';
}

export function calculateTtlRunway(input: TtlRunwayInput): TtlRunwayResult {
  const avgCloseSec = input.avgLedgerCloseSeconds ?? 5.2;
  const remainingLedgers = input.liveUntilLedgerSeq - input.latestLedger;
  const estimatedHoursRemaining = Math.round(((remainingLedgers * avgCloseSec) / 3600) * 100) / 100;
  const estimatedDaysRemaining = Math.round((estimatedHoursRemaining / 24) * 100) / 100;
  const restorable = input.durability !== 'Temporary';

  let tier: TtlThresholdTier = 'OK';
  let severity: 'info' | 'warning' | 'critical' = 'info';

  if (remainingLedgers <= 0) {
    tier = 'ARCHIVED';
    severity = 'critical';
  } else if (estimatedHoursRemaining <= 24) {
    tier = 'CRITICAL_24H';
    severity = 'critical';
  } else if (estimatedHoursRemaining <= 24 * 7) {
    tier = 'WARNING_7D';
    severity = input.durability === 'Temporary' ? 'critical' : 'warning';
  }

  return {
    workspaceId: input.workspaceId,
    contractId: input.contractId,
    entryKey: input.entryKey,
    durability: input.durability,
    remainingLedgers,
    estimatedHoursRemaining,
    estimatedDaysRemaining,
    restorable,
    tier,
    severity,
  };
}

export class TtlAlertDeduplicator {
  private readonly sent = new Set<string>();

  shouldDispatch(workspaceId: string, contractId: string, tier: TtlThresholdTier): boolean {
    if (tier === 'OK') return false;
    const key = `${workspaceId}:${contractId}:${tier}`;
    if (this.sent.has(key)) return false;
    this.sent.add(key);
    return true;
  }

  clearContract(workspaceId: string, contractId: string): void {
    for (const key of Array.from(this.sent)) {
      if (key.startsWith(`${workspaceId}:${contractId}:`)) {
        this.sent.delete(key);
      }
    }
  }
}

export async function fetchBatchedLedgerTtlEntries(
  rpcUrl: string,
  keys: string[],
  fetchImpl: typeof fetch = fetch,
  batchSize = 20,
): Promise<{
  latestLedger: number;
  entries: Array<{ key: string; liveUntilLedgerSeq?: number }>;
}> {
  let latestLedger = 0;
  const entries: Array<{ key: string; liveUntilLedgerSeq?: number }> = [];

  for (let i = 0; i < keys.length; i += batchSize) {
    const chunk = keys.slice(i, i + batchSize);
    const res = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `ttl-batch-${i}`,
        method: 'getLedgerEntries',
        params: { keys: chunk },
      }),
    });
    if (!res.ok) {
      throw new Error(`Soroban RPC getLedgerEntries failed with HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      result?: {
        latestLedger?: number;
        entries?: Array<{ key: string; liveUntilLedgerSeq?: number }>;
      };
    };
    if (typeof json.result?.latestLedger === 'number') {
      latestLedger = Math.max(latestLedger, json.result.latestLedger);
    }
    if (Array.isArray(json.result?.entries)) {
      entries.push(...json.result.entries);
    }
  }

  return { latestLedger, entries };
}
