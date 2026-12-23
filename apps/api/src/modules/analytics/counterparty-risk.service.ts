/**
 * Multi-hop counterparty risk scoring (#738).
 *
 * For a target account, the service walks the stored payment graph upstream for
 * at most two hops and checks every visited account against the flagged list
 * (`ThreatIndicator` rows of type `stellar_account`, active only):
 *
 *   flagged -> hop-1 counterparty -> target   (distance 1)
 *   flagged -> hop-2 counterparty -> hop-1 counterparty -> target   (distance 2)
 *
 * Scoring (fully deterministic, integer arithmetic on stroop amounts):
 *   distance  = 0 if the target itself is flagged, 1 for a direct link, 2 for an
 *               indirect link through one intermediate account, otherwise none.
 *   base      = { 0: 100, 1: 70, 2: 40 }[distance]; no link scores 0.
 *   exposure  = sum of the target's incoming volume from hop-1 accounts that are
 *               flagged or that have a flagged upstream account. A flagged target
 *               counts all of its incoming volume.
 *   volume    = floor(30 * exposure / totalIncomingVolume), capped at 30.
 *   score     = min(100, base + volume), in 0..100.
 *
 * Traversal limits keep the query count bounded: at most
 * `MAX_COUNTERPARTIES_PER_NODE` edges are read per visited account and at most
 * `MAX_HOP1_NODES` hop-1 accounts are expanded. Once `MAX_VISITED_NODES` is
 * reached the walk stops and the result is marked `truncated`.
 */
import { prisma } from '../../lib/prisma';

export const RISK_LIMITS = {
  maxCounterpartiesPerNode: 50,
  maxHop1Nodes: 50,
  maxVisitedNodes: 200,
} as const;

export const RISK_WEIGHTS = {
  distanceBase: { 0: 100, 1: 70, 2: 40 } as const,
  maxVolumePoints: 30,
} as const;

export type RiskDistance = 0 | 1 | 2;

export interface CounterpartyEdge {
  /** Account that received the payments (the downstream node). */
  recipient: string;
  /** Account that sent them (the upstream counterparty). */
  sender: string;
  /** Total volume in stroops (1 unit = 10^-7). */
  volumeStroops: bigint;
}

/** Read-only access to the stored payment graph and the flagged list. */
export interface CounterpartyGraphStore {
  incomingEdges(recipient: string, limit: number): Promise<CounterpartyEdge[]>;
  flaggedAddresses(addresses: string[]): Promise<Set<string>>;
}

export interface CounterpartyRiskResult {
  target: string;
  score: number;
  distance: RiskDistance | null;
  /** Flagged accounts reached within two hops (sorted). */
  flaggedAddresses: string[];
  exposedVolumeStroops: string;
  totalVolumeStroops: string;
  truncated: boolean;
}

export interface ExposureInput {
  distance: RiskDistance | null;
  exposedVolume: bigint;
  totalVolume: bigint;
}

/** Pure scoring function. Same input always yields the same score. */
export function scoreCounterpartyRisk({ distance, exposedVolume, totalVolume }: ExposureInput): number {
  if (distance === null) return 0;
  const base = RISK_WEIGHTS.distanceBase[distance];
  let volumePoints = 0;
  if (totalVolume > 0n && exposedVolume > 0n) {
    const raw = (exposedVolume * BigInt(RISK_WEIGHTS.maxVolumePoints)) / totalVolume;
    volumePoints = Math.min(RISK_WEIGHTS.maxVolumePoints, Number(raw));
  }
  return Math.min(100, base + volumePoints);
}

/** Converts a decimal amount string (e.g. "12.5") to stroops, truncating past 7 decimals. */
export function toStroops(decimal: string): bigint {
  const match = /^(\d+)(?:\.(\d*))?$/.exec(decimal.trim());
  if (!match) throw new Error(`Invalid amount: ${decimal}`);
  const whole = BigInt(match[1]);
  const fraction = (match[2] ?? '').padEnd(7, '0').slice(0, 7);
  return whole * 10_000_000n + BigInt(fraction || '0');
}

export class CounterpartyRiskService {
  constructor(private readonly store: CounterpartyGraphStore = createPrismaCounterpartyGraphStore()) {}

  /**
   * Reads at most `maxCounterpartiesPerNode` edges. One extra row is requested so
   * a cut-off can be detected and reported as `truncated`.
   */
  private async fetchIncoming(address: string): Promise<{ edges: CounterpartyEdge[]; truncated: boolean }> {
    const limit = RISK_LIMITS.maxCounterpartiesPerNode;
    const rows = await this.store.incomingEdges(address, limit + 1);
    return { edges: rows.slice(0, limit), truncated: rows.length > limit };
  }

  async assess(target: string): Promise<CounterpartyRiskResult> {
    let truncated = false;
    // Every account whose flag status is checked: the target, hop-1 and hop-2 senders.
    const nodes = new Set<string>([target]);

    const incoming = await this.fetchIncoming(target);
    if (incoming.truncated) truncated = true;
    const totalVolume = sumVolume(incoming.edges);
    const hop1All = incoming.edges.filter((edge) => edge.sender !== target);
    const hop1 = hop1All.slice(0, RISK_LIMITS.maxHop1Nodes);
    if (hop1All.length > hop1.length) truncated = true;
    for (const edge of hop1) {
      if (nodes.size >= RISK_LIMITS.maxVisitedNodes) {
        truncated = true;
        break;
      }
      nodes.add(edge.sender);
    }

    // Upstream senders of each hop-1 counterparty (hop 2 from the target).
    const upstream = new Map<string, CounterpartyEdge[]>();
    const admittedHop1 = hop1.filter((edge) => nodes.has(edge.sender));
    for (const edge of admittedHop1) {
      if (nodes.size >= RISK_LIMITS.maxVisitedNodes) {
        truncated = true;
        break;
      }
      const upstreamFetch = await this.fetchIncoming(edge.sender);
      if (upstreamFetch.truncated) truncated = true;
      const kept: CounterpartyEdge[] = [];
      for (const up of upstreamFetch.edges) {
        if (up.sender === edge.sender || up.sender === target) continue;
        if (!nodes.has(up.sender)) {
          if (nodes.size >= RISK_LIMITS.maxVisitedNodes) {
            truncated = true;
            continue;
          }
          nodes.add(up.sender);
        }
        kept.push(up);
      }
      upstream.set(edge.sender, kept);
    }

    const flagged = await this.store.flaggedAddresses([...nodes]);
    const flaggedAddresses = [...nodes].filter((a) => flagged.has(a)).sort();

    let distance: RiskDistance | null = null;
    let exposedVolume = 0n;
    if (flagged.has(target)) {
      distance = 0;
      exposedVolume = totalVolume;
    } else {
      const hop1Exposed = admittedHop1.filter((edge) => {
        if (flagged.has(edge.sender)) return true;
        return (upstream.get(edge.sender) ?? []).some((e) => flagged.has(e.sender));
      });
      if (admittedHop1.some((edge) => flagged.has(edge.sender))) distance = 1;
      else if (hop1Exposed.length > 0) distance = 2;
      exposedVolume = sumVolume(hop1Exposed);
    }

    const score = scoreCounterpartyRisk({ distance, exposedVolume, totalVolume });
    return {
      target,
      score,
      distance,
      flaggedAddresses,
      exposedVolumeStroops: exposedVolume.toString(),
      totalVolumeStroops: totalVolume.toString(),
      truncated,
    };
  }
}

function sumVolume(edges: CounterpartyEdge[]): bigint {
  return edges.reduce((sum, edge) => sum + edge.volumeStroops, 0n);
}

/** Prisma-backed store. Reads `Payment` joined to `Wallet` (the recipient) and `ThreatIndicator`. */
export function createPrismaCounterpartyGraphStore(): CounterpartyGraphStore {
  return {
    async incomingEdges(recipient, limit) {
      const rows = await prisma.$queryRaw<Array<{ sender: string; volume: string }>>`
        SELECT p."fromAddress" AS sender, SUM(p."amount")::text AS volume
        FROM "Payment" p
        JOIN "Wallet" w ON w."id" = p."walletId"
        WHERE w."publicKey" = ${recipient} AND w."deletedAt" IS NULL
        GROUP BY p."fromAddress"
        ORDER BY SUM(p."amount") DESC, p."fromAddress" ASC
        LIMIT ${limit}`;
      return rows.map((row) => ({
        recipient,
        sender: row.sender,
        volumeStroops: toStroops(row.volume),
      }));
    },
    async flaggedAddresses(addresses) {
      if (addresses.length === 0) return new Set();
      const rows = await prisma.threatIndicator.findMany({
        where: { type: 'stellar_account', active: true, value: { in: addresses } },
        select: { value: true },
      });
      return new Set(rows.map((row) => row.value));
    },
  };
}
