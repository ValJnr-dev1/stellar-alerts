/**
 * Conformance probes for Horizon and Soroban RPC providers (#1213).
 *
 * Reachability alone does not prove a provider serves the configured network
 * or the capabilities ingestion depends on. Each probe classifies a provider as
 * one of: healthy, unreachable, wrong-network, unsupported-capability.
 *
 * Failing providers are quarantined and excluded from new requests. A
 * quarantined provider returns to the pool only after `recoveryProbes`
 * consecutive healthy probes, so a single lucky response does not reinstate it.
 * Healthy pool members are never affected by another provider's quarantine.
 */

export type ProviderConformanceStatus =
  | 'healthy'
  | 'unreachable'
  | 'wrong-network'
  | 'unsupported-capability';

export interface ProviderConformanceResult {
  status: ProviderConformanceStatus;
  reason: string | null;
  ledgerSequence: number;
  checkedAt: number;
}

export interface HorizonRootLike {
  network_passphrase?: unknown;
  _links?: Record<string, unknown> | null;
}

/** Horizon root links that ingestion relies on. Every one must be advertised. */
export const HORIZON_REQUIRED_LINKS = ['ledgers', 'payments'] as const;

export interface HorizonConformanceInput {
  root: HorizonRootLike | null;
  expectedPassphrase: string;
  ledgerSequence: number;
  requiredLinks?: readonly string[];
}

/** Classifies the answers from Horizon's root document and one bounded ledger request. */
export function classifyHorizonConformance(input: HorizonConformanceInput): {
  status: ProviderConformanceStatus;
  reason: string | null;
} {
  if (!input.root) {
    return { status: 'unsupported-capability', reason: 'root document unavailable' };
  }
  if (typeof input.root.network_passphrase !== 'string') {
    return { status: 'unsupported-capability', reason: 'network passphrase not advertised' };
  }
  if (input.root.network_passphrase !== input.expectedPassphrase) {
    return { status: 'wrong-network', reason: 'network passphrase mismatch' };
  }
  const links = input.root._links ?? {};
  const missing = (input.requiredLinks ?? HORIZON_REQUIRED_LINKS).filter((name) => !(name in links));
  if (missing.length > 0) {
    return { status: 'unsupported-capability', reason: `missing capability: ${missing.join(', ')}` };
  }
  if (!(input.ledgerSequence > 0)) {
    return { status: 'unsupported-capability', reason: 'ledger progression unavailable' };
  }
  return { status: 'healthy', reason: null };
}

export interface RpcConformanceInput {
  /** Passphrase reported by getNetwork(); undefined when the provider does not expose it. */
  passphrase?: string;
  expectedPassphrase?: string;
  ledgerSequence: number;
  /** False when the provider lacks getNetwork/getLatestLedger style methods. */
  supportsNetworkQuery?: boolean;
}

/** Classifies a Soroban RPC response. The passphrase check runs only when both sides are known. */
export function classifySorobanConformance(input: RpcConformanceInput): {
  status: ProviderConformanceStatus;
  reason: string | null;
} {
  if (input.supportsNetworkQuery === false) {
    return { status: 'unsupported-capability', reason: 'network query not supported' };
  }
  if (input.expectedPassphrase !== undefined && input.passphrase !== undefined) {
    if (input.passphrase !== input.expectedPassphrase) {
      return { status: 'wrong-network', reason: 'network passphrase mismatch' };
    }
  }
  if (!(input.ledgerSequence > 0)) {
    return { status: 'unsupported-capability', reason: 'ledger progression unavailable' };
  }
  return { status: 'healthy', reason: null };
}

export interface ProviderQuarantineState {
  url: string;
  status: ProviderConformanceStatus;
  reason: string | null;
  quarantined: boolean;
  consecutiveHealthy: number;
  lastCheckedAt: number;
  ledgerSequence: number;
}

export class ProviderQuarantine {
  private readonly states = new Map<string, ProviderQuarantineState>();

  constructor(private readonly recoveryProbes: number = 2) {}

  /** Records one probe outcome. Any non-healthy result quarantines; recovery needs `recoveryProbes` healthy results in a row. */
  record(url: string, result: ProviderConformanceResult): ProviderQuarantineState {
    const previous = this.states.get(url);
    const healthy = result.status === 'healthy';
    const consecutiveHealthy = healthy ? (previous?.consecutiveHealthy ?? 0) + 1 : 0;
    const quarantined = healthy
      ? previous?.quarantined === true && consecutiveHealthy < this.recoveryProbes
      : true;
    const state: ProviderQuarantineState = {
      url,
      status: result.status,
      reason: result.reason,
      quarantined,
      consecutiveHealthy,
      lastCheckedAt: result.checkedAt,
      ledgerSequence: result.ledgerSequence,
    };
    this.states.set(url, state);
    return state;
  }

  isExcluded(url: string): boolean {
    return this.states.get(url)?.quarantined === true;
  }

  get(url: string): ProviderQuarantineState | undefined {
    return this.states.get(url);
  }

  snapshot(): ProviderQuarantineState[] {
    return Array.from(this.states.values()).map((state) => ({ ...state }));
  }
}

/** Resolves a promise or rejects after `ms`, so each probe request is bounded. */
export function withProbeTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} probe timed out after ${ms}ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export class ProviderPoolExhaustedError extends Error {
  constructor(pool: string) {
    super(`${pool}: every configured provider is quarantined by conformance probes`);
    this.name = 'ProviderPoolExhaustedError';
  }
}
