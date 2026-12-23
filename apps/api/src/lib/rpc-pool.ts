import * as StellarSdk from 'stellar-sdk';
import {
  ProviderPoolExhaustedError,
  ProviderQuarantine,
  ProviderQuarantineState,
  classifySorobanConformance,
  withProbeTimeout,
} from './provider-conformance';

export interface RpcProviderStats {
  url: string;
  healthy: boolean;
  ledgerSequence: number;
  ledgerHash: string | null;
  ewmaLatencyMs: number;
  consecutiveFailures: number;
  quarantined: boolean;
  lastCheckedAt: number;
  lastError: string | null;
}

interface RpcLedgerLike {
  sequence?: number | string;
  headerHash?: string;
  id?: string;
}

interface RpcNetworkLike {
  passphrase?: string;
}

export interface RpcQuorumOptions {
  endpoints?: string[];
  maxLagLedgers?: number;
  ewmaAlpha?: number;
  probeTimeoutMs?: number;
  probe?: (url: string) => Promise<{ sequence: number; hash?: string; passphrase?: string }>;
  /** Network passphrase the providers must report. When unset the passphrase check is skipped (#1213). */
  expectedPassphrase?: string;
  /** Consecutive healthy probes before a quarantined provider is reinstated (#1213). */
  recoveryProbes?: number;
}

export function splitRpcEndpoints(...values: Array<string | undefined>): string[] {
  return Array.from(new Set(values.flatMap((value) => (value || '').split(',')).map((value) => value.trim()).filter(Boolean)));
}

export class RpcQuorumPool {
  public readonly endpoints: string[];
  public readonly stats = new Map<string, RpcProviderStats>();
  private readonly maxLagLedgers: number;
  private readonly ewmaAlpha: number;
  private readonly probeTimeoutMs: number;
  private readonly probeFn?: RpcQuorumOptions['probe'];
  private readonly expectedPassphrase?: string;
  private readonly conformance: ProviderQuarantine;

  constructor(options: RpcQuorumOptions = {}) {
    this.endpoints = options.endpoints ?? [];
    this.expectedPassphrase = options.expectedPassphrase;
    this.conformance = new ProviderQuarantine(options.recoveryProbes ?? 2);
    this.maxLagLedgers = options.maxLagLedgers ?? 3;
    this.ewmaAlpha = options.ewmaAlpha ?? 0.2;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 10_000;
    this.probeFn = options.probe;
    for (const url of this.endpoints) {
      this.stats.set(url, {
        url, healthy: true, ledgerSequence: 0, ledgerHash: null, ewmaLatencyMs: 0,
        consecutiveFailures: 0, quarantined: false, lastCheckedAt: 0, lastError: null,
      });
    }
  }

  public markSuccess(url: string, sequence: number, hash: string | null = null, latencyMs = 0): RpcProviderStats {
    const stats = this.stats.get(url) ?? { url, healthy: true, ledgerSequence: 0, ledgerHash: null, ewmaLatencyMs: 0, consecutiveFailures: 0, quarantined: false, lastCheckedAt: 0, lastError: null };
    stats.healthy = !stats.quarantined;
    stats.ledgerSequence = sequence;
    stats.ledgerHash = hash;
    stats.ewmaLatencyMs = stats.ewmaLatencyMs === 0 ? latencyMs : this.ewmaAlpha * latencyMs + (1 - this.ewmaAlpha) * stats.ewmaLatencyMs;
    stats.consecutiveFailures = 0;
    stats.lastError = null;
    stats.lastCheckedAt = Date.now();
    this.stats.set(url, stats);
    this.reconcileQuorum();
    return stats;
  }

  public markFailure(url: string, error?: unknown): RpcProviderStats {
    const stats = this.stats.get(url) ?? { url, healthy: false, ledgerSequence: 0, ledgerHash: null, ewmaLatencyMs: 0, consecutiveFailures: 0, quarantined: false, lastCheckedAt: 0, lastError: null };
    stats.consecutiveFailures++;
    stats.lastError = error instanceof Error ? error.message : String(error ?? 'RPC failure');
    stats.lastCheckedAt = Date.now();
    if (stats.consecutiveFailures >= 2) stats.healthy = false;
    this.stats.set(url, stats);
    return stats;
  }

  public reconcileQuorum(): void {
    const observed = [...this.stats.values()].filter((s) => s.ledgerSequence > 0 && !s.quarantined);
    if (!observed.length) return;
    const highest = Math.max(...observed.map((s) => s.ledgerSequence));
    for (const stats of observed) {
      if (highest - stats.ledgerSequence > this.maxLagLedgers) stats.healthy = false;
    }
  }

  public quarantineDivergence(url: string): void {
    const stats = this.stats.get(url);
    if (!stats) return;
    stats.quarantined = true;
    stats.healthy = false;
    stats.lastError = 'Ledger header hash divergence';
    this.stats.set(url, stats);
  }

  public verifyLedgerHashes(): string[] {
    const hashes = new Map<string, Set<string>>();
    for (const stats of this.stats.values()) {
      if (stats.ledgerHash && !stats.quarantined) {
        if (!hashes.has(stats.ledgerHash)) hashes.set(stats.ledgerHash, new Set());
        hashes.get(stats.ledgerHash)!.add(stats.url);
      }
    }
    if (hashes.size < 2) return [];
    const majority = [...hashes.entries()].sort((a, b) => b[1].size - a[1].size)[0];
    const diverged: string[] = [];
    for (const [hash, urls] of hashes) {
      if (hash !== majority[0]) {
        for (const url of urls) { this.quarantineDivergence(url); diverged.push(url); }
      }
    }
    return diverged;
  }

  public getActiveNode(): string | null {
    // Providers failing conformance probes receive no new requests (#1213).
    const eligible = this.endpoints.filter((url) => !this.conformance.isExcluded(url));
    if (eligible.length === 0) return null;
    const candidates = eligible
      .map((url) => this.stats.get(url))
      .filter((s): s is RpcProviderStats => !!s && s.healthy && !s.quarantined)
      .sort((a, b) => b.ledgerSequence - a.ledgerSequence || a.ewmaLatencyMs - b.ewmaLatencyMs);
    return candidates[0]?.url ?? eligible.find((url) => !this.stats.get(url)?.quarantined) ?? null;
  }

  /** Strict variant for callers that must not continue without a provider (#1213). */
  public requireActiveNode(): string {
    const url = this.getActiveNode();
    if (!url) throw new ProviderPoolExhaustedError('RpcQuorumPool');
    return url;
  }

  /** Per-provider conformance and quarantine state for health and metrics output (#1213). */
  public conformanceSnapshot(): ProviderQuarantineState[] {
    return this.conformance.snapshot();
  }

  public async probeAll(): Promise<RpcProviderStats[]> {
    return Promise.all(this.endpoints.map(async (url) => {
      const started = Date.now();
      try {
        let sequence = 0;
        let hash: string | undefined;
        let passphrase: string | undefined;
        if (this.probeFn) {
          const result = await withProbeTimeout(this.probeFn(url), this.probeTimeoutMs, 'RPC');
          sequence = result.sequence;
          hash = result.hash;
          passphrase = result.passphrase;
        } else {
          const server = new StellarSdk.rpc.Server(url);
          const latest = await withProbeTimeout<RpcLedgerLike>(server.getLatestLedger(), this.probeTimeoutMs, 'RPC ledger');
          sequence = Number(latest.sequence ?? 0);
          hash = latest.headerHash ?? latest.id;
          const network = await withProbeTimeout<RpcNetworkLike>(server.getNetwork(), this.probeTimeoutMs, 'RPC network');
          passphrase = network?.passphrase;
        }
        const verdict = classifySorobanConformance({
          passphrase,
          expectedPassphrase: this.expectedPassphrase,
          ledgerSequence: sequence,
        });
        this.conformance.record(url, { ...verdict, ledgerSequence: sequence, checkedAt: Date.now() });
        if (verdict.status !== 'healthy') {
          const stats = this.markFailure(url, verdict.reason ?? verdict.status);
          stats.healthy = false;
          return stats;
        }
        return this.markSuccess(url, sequence, hash ?? null, Date.now() - started);
      } catch (error) {
        this.conformance.record(url, {
          status: 'unreachable',
          reason: error instanceof Error ? error.message : String(error),
          ledgerSequence: 0,
          checkedAt: Date.now(),
        });
        return this.markFailure(url, error);
      }
    }).map(async (promise) => promise)).then((results) => {
      this.verifyLedgerHashes();
      this.reconcileQuorum();
      return results;
    });
  }
}
