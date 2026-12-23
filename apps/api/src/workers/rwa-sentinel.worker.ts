import { prisma } from '../lib/prisma';
import { createLogger } from '../lib/logger';
import { fetchContractEvents, getSorobanLatestLedger } from '../lib/soroban';
import {
  RwaVaultSentinel,
  type RwaVaultAlert,
  type RwaVaultEvent,
} from '../modules/soroban/rwa-vault-sentinel';
import { registerSupervisorHeartbeat } from './supervisor';

const log = createLogger({ module: 'RwaVaultSentinelWorker' });

const POLL_INTERVAL_MS = 30_000;
const DEFAULT_LOOKBACK_LEDGERS = 100;
const RWA_VAULT_TOPICS = ['nav_update', 'redemption_queue_update', 'compliance_freeze'] as const;

export type RwaVaultNotifier = (alert: RwaVaultAlert) => Promise<void> | void;

export const defaultRwaVaultNotifier: RwaVaultNotifier = (alert) => {
  log.warn(
    { type: alert.type, severity: alert.severity, contractId: alert.contractId, txHash: alert.txHash },
    alert.summary,
  );
};

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function topicName(topic: unknown): string {
  if (typeof topic === 'string') return topic.toLowerCase();
  const sym = recordOf(topic).symbol;
  return typeof sym === 'string' ? sym.toLowerCase() : '';
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint'
    ? String(value)
    : undefined;
}

function num(value: unknown): bigint | string | number | undefined {
  if (typeof value === 'bigint' || typeof value === 'number' || typeof value === 'string') return value;
  return undefined;
}

function toMs(value: unknown): number | undefined {
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string') {
    const asDate = Date.parse(value);
    if (!Number.isNaN(asDate)) return asDate;
    const asNumber = Number(value);
    if (!Number.isNaN(asNumber)) return asNumber < 1e12 ? asNumber * 1000 : asNumber;
  }
  return undefined;
}

/**
 * Normalizes a decoded Soroban RWA vault event into an RwaVaultEvent.
 * Returns null for unrelated events or events missing required fields.
 */
export function parseRwaVaultEvent(raw: unknown, fallbackContractId: string): RwaVaultEvent | null {
  const event = recordOf(raw);
  const topics = Array.isArray(event.topic) ? event.topic.map(topicName) : [];
  const kind = RWA_VAULT_TOPICS.find((name) => topics.includes(name));
  if (!kind) return null;

  const data = recordOf(event.value ?? event.data);
  const txHash = str(event.txHash ?? event.transactionHash);
  const ledgerSeq = Number(event.ledgerSeq ?? event.ledger);
  const timestampMs = toMs(event.ledgerClosedAt ?? event.timestamp) ?? Date.now();
  const contractId = str(event.contractId) ?? fallbackContractId;
  if (!txHash || !Number.isFinite(ledgerSeq)) return null;

  const base = { contractId, txHash, ledgerSeq, timestampMs };

  if (kind === 'nav_update') {
    const totalAssets = num(data.totalAssets ?? data.total_assets);
    const totalSupply = num(data.totalSupply ?? data.total_supply);
    if (totalAssets === undefined || totalSupply === undefined) return null;
    return { ...base, kind, totalAssets, totalSupply };
  }

  if (kind === 'redemption_queue_update') {
    const queuedRedemptions = num(data.queuedRedemptions ?? data.queued_redemptions);
    const liquidReserve = num(data.liquidReserve ?? data.liquid_reserve);
    if (queuedRedemptions === undefined || liquidReserve === undefined) return null;
    return { ...base, kind, queuedRedemptions, liquidReserve };
  }

  const address = str(data.address ?? data.account);
  const frozen = data.frozen === true || data.frozen === 1 || data.action === 'freeze';
  if (!address) return null;
  return { ...base, kind, address, frozen };
}

export function getRwaVaultContractIds(): string[] {
  return Array.from(
    new Set(
      (process.env.RWA_VAULT_CONTRACT_IDS || '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  );
}

/** Feeds a batch of raw events to the sentinel in ledger order. */
export async function processRwaVaultEventBatch(
  sentinel: RwaVaultSentinel,
  rawEvents: unknown[],
  contractId: string,
): Promise<RwaVaultAlert[]> {
  const parsed = rawEvents
    .map((raw) => parseRwaVaultEvent(raw, contractId))
    .filter((event): event is RwaVaultEvent => event !== null)
    .sort((a, b) => a.ledgerSeq - b.ledgerSeq);

  const alerts: RwaVaultAlert[] = [];
  for (const event of parsed) alerts.push(...(await sentinel.processEvent(event)));
  return alerts;
}

export async function runRwaVaultSentinelPass(
  sentinel: RwaVaultSentinel,
  cursors: Map<string, number>,
): Promise<void> {
  const contractIds = getRwaVaultContractIds();
  if (contractIds.length === 0) {
    const subscriptions = await prisma.sorobanContractSubscription.findMany({
      where: { isActive: true, topic: { in: [...RWA_VAULT_TOPICS] } },
      select: { contractId: true },
    });
    for (const { contractId } of subscriptions) {
      if (!contractIds.includes(contractId)) contractIds.push(contractId);
    }
  }
  if (contractIds.length === 0) return;

  const latestLedger = await getSorobanLatestLedger();
  if (latestLedger === 0) {
    log.warn('Could not fetch latest Soroban ledger this pass, skipping');
    return;
  }

  for (const contractId of contractIds) {
    try {
      const startLedger = cursors.get(contractId) ?? Math.max(1, latestLedger - DEFAULT_LOOKBACK_LEDGERS);
      if (startLedger > latestLedger) continue;
      const events = await fetchContractEvents(contractId, startLedger);
      await processRwaVaultEventBatch(sentinel, events, contractId);
      cursors.set(contractId, latestLedger + 1);
    } catch (err) {
      log.error({ contractId, err: err instanceof Error ? err.message : String(err) }, 'RWA vault sentinel pass failed');
    }
  }
}

export async function runRwaVaultSentinelWorker(notify: RwaVaultNotifier = defaultRwaVaultNotifier) {
  log.info('Starting Soroban RWA vault sentinel');
  const sentinel = new RwaVaultSentinel();
  sentinel.subscribe(notify);
  const cursors = new Map<string, number>();

  const poll = async () => {
    try {
      await runRwaVaultSentinelPass(sentinel, cursors);
    } catch (err) {
      log.error({ err: err instanceof Error ? err.message : String(err) }, 'RWA vault sentinel polling error');
    }
  };

  await poll();
  setInterval(poll, POLL_INTERVAL_MS);
}

if (require.main === module) {
  registerSupervisorHeartbeat();
  runRwaVaultSentinelWorker();
}
