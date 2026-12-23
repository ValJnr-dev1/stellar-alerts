import { createHash } from 'node:crypto';
import { Address, StrKey, scValToNative, xdr } from 'stellar-sdk';

/**
 * Soroban footprint contention analyzer (#1164).
 *
 * Soroban applies transactions in parallel only when their read-write
 * footprints are disjoint. Two transactions in one ledger that both write the
 * same `LedgerKey` must be serialized, so a hot singleton key (a global
 * counter, the instance storage of a busy contract) caps throughput and drags
 * down inclusion rates.
 *
 * This module is pure: it decodes the `SorobanTransactionData` footprint of
 * each transaction, hashes every `LedgerKey` canonically (sha256 of its XDR),
 * finds keys written by more than one transaction in the same ledger, and
 * scores each contract's storage keys by the share of its invocations that
 * collided on them. When that share crosses a threshold (30% by default) it
 * emits a deduplicated alert to the registered handlers. Fetching ledgers and
 * delivering alerts live in `footprint-contention.ingestion.ts`.
 */

export const FOOTPRINT_CONTENTION_DEFAULTS = {
  /** Share of a contract's invocations in one ledger colliding on one key that triggers an alert. */
  threshold: 0.3,
  /** Share at which the alert becomes critical. */
  criticalThreshold: 0.6,
  /** A ledger needs at least this many invocations of the contract before it can alert. */
  minInvocations: 2,
  /** Rolling window kept per contract, in ledgers (~1 hour at 5 s per ledger). */
  windowLedgers: 720,
  /** One alert per contract + key within this period. */
  alertCooldownMs: 60 * 60 * 1000,
  /** Contracts tracked at once; the least recently seen are forgotten first. */
  maxTrackedContracts: 2000,
  /** Transaction hashes listed per hotspot in a ledger report. */
  maxTxHashesPerKey: 25,
} as const;

export type LedgerKeyType =
  | 'account'
  | 'trustline'
  | 'offer'
  | 'data'
  | 'claimableBalance'
  | 'liquidityPool'
  | 'contractData'
  | 'contractCode'
  | 'configSetting'
  | 'ttl'
  | 'unknown';

export interface FootprintKey {
  /** sha256 (hex) of the key's canonical XDR bytes. */
  hash: string;
  /** Base64 `LedgerKey` XDR. */
  xdr: string;
  type: LedgerKeyType;
  /** Human-readable description, e.g. `contractData C…:persistent:Symbol(Counter)`. */
  label: string;
  /** Owning contract for contractData keys. */
  contractId?: string;
  durability?: 'persistent' | 'temporary';
}

export interface TransactionFootprint {
  readOnly: FootprintKey[];
  readWrite: FootprintKey[];
}

export interface LedgerTransactionInput {
  txHash: string;
  /** Base64 TransactionEnvelope or a decoded envelope. */
  envelopeXdr?: string | xdr.TransactionEnvelope | null;
  /** Base64 SorobanTransactionData or decoded data; takes precedence over the envelope. */
  sorobanData?: string | xdr.SorobanTransactionData | null;
}

export interface LedgerInput {
  ledgerSeq: number;
  /** Ledger close time (ms since epoch), if known. */
  closedAt?: number;
  transactions: readonly LedgerTransactionInput[];
}

export interface KeyHotspot {
  keyHash: string;
  label: string;
  type: LedgerKeyType;
  contractId?: string;
  durability?: 'persistent' | 'temporary';
  /** Transactions in the ledger whose read-write footprint holds this key. */
  readWriteTxCount: number;
  /** Transactions that only read it (they also serialize behind the writers). */
  readOnlyTxCount: number;
  txHashes: string[];
}

export interface ContractKeyContention {
  keyHash: string;
  label: string;
  durability?: 'persistent' | 'temporary';
  /** The contract's invocations in this ledger that wrote the key while another transaction also wrote it. */
  collidingInvocations: number;
  /** collidingInvocations / contract invocations in the ledger. */
  ratio: number;
}

export interface ContractLedgerContention {
  contractId: string;
  /** Transactions in the ledger whose footprint touches the contract's storage. */
  invocations: number;
  keys: ContractKeyContention[];
}

export type ContentionSeverity = 'WARNING' | 'CRITICAL';

export interface FootprintContentionAlert {
  contractId: string;
  ledgerSeq: number;
  keyHash: string;
  label: string;
  durability?: 'persistent' | 'temporary';
  collidingInvocations: number;
  invocations: number;
  ratio: number;
  threshold: number;
  severity: ContentionSeverity;
  txHashes: string[];
  summary: string;
  timestamp: string;
}

export interface LedgerContentionReport {
  ledgerSeq: number;
  closedAt?: number;
  /** Transactions carrying a Soroban footprint. */
  sorobanTxCount: number;
  /** Transactions skipped (classic, or undecodable XDR). */
  skippedTxCount: number;
  /** Keys written by more than one transaction, hottest first. */
  hotspots: KeyHotspot[];
  /** Per-contract contention on keys the contract owns (only contracts with collisions). */
  contracts: ContractLedgerContention[];
  alerts: FootprintContentionAlert[];
}

export interface RankedHotspot {
  keyHash: string;
  label: string;
  durability?: 'persistent' | 'temporary';
  /** Colliding invocations summed over the window. */
  collidingInvocations: number;
  /** Ledgers in the window where the key was contended. */
  contendedLedgers: number;
  /** Highest single-ledger ratio seen. */
  peakRatio: number;
  /** collidingInvocations / total invocations of the contract over the window (0..1). */
  score: number;
}

export interface ContractHotspotRanking {
  contractId: string;
  fromLedger: number | null;
  toLedger: number | null;
  ledgersObserved: number;
  totalInvocations: number;
  hotspots: RankedHotspot[];
}

export interface FootprintContentionConfig {
  threshold: number;
  criticalThreshold: number;
  minInvocations: number;
  windowLedgers: number;
  alertCooldownMs: number;
  maxTrackedContracts: number;
  maxTxHashesPerKey: number;
}

export type ContentionAlertHandler = (alert: FootprintContentionAlert) => Promise<void> | void;
export type ContractPredicate = (contractId: string) => boolean;

// ── LedgerKey decoding ──────────────────────────────────────────────────────

function hashKey(raw: Buffer): string {
  return createHash('sha256').update(raw).digest('hex');
}

function scValLabel(value: xdr.ScVal): string {
  const arm = value.switch().name;
  if (arm === 'scvLedgerKeyContractInstance') return 'Instance';
  if (arm === 'scvLedgerKeyNonce') return `Nonce(${value.nonceKey().nonce().toString()})`;
  try {
    const native = scValToNative(value);
    const text = JSON.stringify(native, (_k, v: unknown) => {
      if (typeof v === 'bigint') return v.toString();
      if (v instanceof Uint8Array) return Buffer.from(v).toString('hex');
      return v;
    });
    const typeName = arm.replace(/^scv/, '');
    const shown = text === undefined ? String(native) : text;
    return `${typeName}(${shown.length > 80 ? `${shown.slice(0, 77)}...` : shown})`;
  } catch {
    return arm.replace(/^scv/, '');
  }
}

function assetLabel(asset: xdr.TrustLineAsset): string {
  switch (asset.switch().name) {
    case 'assetTypeNative':
      return 'native';
    case 'assetTypeCreditAlphanum4': {
      const a = asset.alphaNum4();
      return `${a.assetCode().toString('latin1').replace(/\0+$/, '')}:${StrKey.encodeEd25519PublicKey(a.issuer().ed25519())}`;
    }
    case 'assetTypeCreditAlphanum12': {
      const a = asset.alphaNum12();
      return `${a.assetCode().toString('latin1').replace(/\0+$/, '')}:${StrKey.encodeEd25519PublicKey(a.issuer().ed25519())}`;
    }
    case 'assetTypePoolShare':
      return `pool:${poolIdHex(asset.liquidityPoolId())}`;
    default:
      return asset.switch().name;
  }
}

/** `PoolId` is a 32-byte opaque hash; the SDK types it loosely but it is a Buffer at runtime. */
function poolIdHex(id: xdr.PoolId): string {
  return Buffer.from(id as unknown as Uint8Array).toString('hex');
}

function accountId(id: xdr.AccountId): string {
  return StrKey.encodeEd25519PublicKey(id.ed25519());
}

/** Canonical hash, type and readable label of one ledger key. */
export function describeLedgerKey(key: xdr.LedgerKey): FootprintKey {
  const raw = key.toXDR();
  const base = { hash: hashKey(raw), xdr: raw.toString('base64') };
  switch (key.switch().name) {
    case 'contractData': {
      const data = key.contractData();
      const contractId = Address.fromScAddress(data.contract()).toString();
      const durability = data.durability().name === 'temporary' ? 'temporary' : 'persistent';
      return {
        ...base,
        type: 'contractData',
        contractId,
        durability,
        label: `contractData ${contractId}:${durability}:${scValLabel(data.key())}`,
      };
    }
    case 'contractCode':
      return { ...base, type: 'contractCode', label: `contractCode ${key.contractCode().hash().toString('hex')}` };
    case 'account':
      return { ...base, type: 'account', label: `account ${accountId(key.account().accountId())}` };
    case 'trustline': {
      const tl = key.trustLine();
      return { ...base, type: 'trustline', label: `trustline ${accountId(tl.accountId())}/${assetLabel(tl.asset())}` };
    }
    case 'offer':
      return { ...base, type: 'offer', label: `offer ${key.offer().offerId().toString()}` };
    case 'data':
      return { ...base, type: 'data', label: `data ${accountId(key.data().accountId())}/${key.data().dataName().toString()}` };
    case 'claimableBalance':
      return { ...base, type: 'claimableBalance', label: `claimableBalance ${key.claimableBalance().balanceId().toXDR('hex')}` };
    case 'liquidityPool':
      return { ...base, type: 'liquidityPool', label: `liquidityPool ${poolIdHex(key.liquidityPool().liquidityPoolId())}` };
    case 'configSetting':
      return { ...base, type: 'configSetting', label: `configSetting ${key.configSetting().configSettingId().name}` };
    case 'ttl':
      return { ...base, type: 'ttl', label: `ttl ${key.ttl().keyHash().toString('hex')}` };
    default:
      return { ...base, type: 'unknown', label: key.switch().name };
  }
}

function innerTransaction(envelope: xdr.TransactionEnvelope): xdr.Transaction | null {
  switch (envelope.switch().name) {
    case 'envelopeTypeTx':
      return envelope.v1().tx();
    case 'envelopeTypeTxFeeBump':
      return envelope.feeBump().tx().innerTx().v1().tx();
    default:
      return null;
  }
}

function sorobanDataOf(input: LedgerTransactionInput): xdr.SorobanTransactionData | null {
  if (input.sorobanData) {
    return typeof input.sorobanData === 'string'
      ? xdr.SorobanTransactionData.fromXDR(input.sorobanData, 'base64')
      : input.sorobanData;
  }
  if (!input.envelopeXdr) return null;
  const envelope =
    typeof input.envelopeXdr === 'string'
      ? xdr.TransactionEnvelope.fromXDR(input.envelopeXdr, 'base64')
      : input.envelopeXdr;
  const tx = innerTransaction(envelope);
  if (!tx) return null;
  const ext = tx.ext();
  return ext.switch() === 1 ? ext.sorobanData() : null;
}

/**
 * All readOnly and readWrite keys of a transaction's Soroban footprint, or
 * null when the transaction has none (classic) or its XDR cannot be decoded.
 */
export function extractFootprint(input: LedgerTransactionInput): TransactionFootprint | null {
  let data: xdr.SorobanTransactionData | null;
  try {
    data = sorobanDataOf(input);
  } catch {
    return null;
  }
  if (!data) return null;
  const footprint = data.resources().footprint();
  return {
    readOnly: footprint.readOnly().map(describeLedgerKey),
    readWrite: footprint.readWrite().map(describeLedgerKey),
  };
}

// ── Analyzer ────────────────────────────────────────────────────────────────

interface KeyMeta {
  label: string;
  durability?: 'persistent' | 'temporary';
}

interface LedgerSample {
  ledgerSeq: number;
  invocations: number;
  /** keyHash → colliding invocations in this ledger. */
  collisions: Map<string, number>;
}

interface ContractWindow {
  samples: LedgerSample[];
  keys: Map<string, KeyMeta>;
}

export class FootprintContentionAnalyzer {
  private readonly config: FootprintContentionConfig;
  private readonly handlers: ContentionAlertHandler[] = [];
  private readonly isMonitored: ContractPredicate;
  private readonly windows = new Map<string, ContractWindow>();
  private readonly lastAlertAt = new Map<string, number>();
  private readonly now: () => number;

  constructor(
    options: Partial<FootprintContentionConfig> & {
      handlers?: ContentionAlertHandler[];
      /** Only these contracts are scored and alerted on (default: every contract seen). */
      isMonitored?: ContractPredicate;
      now?: () => number;
    } = {},
  ) {
    const threshold = options.threshold ?? FOOTPRINT_CONTENTION_DEFAULTS.threshold;
    if (!(threshold > 0 && threshold < 1)) throw new RangeError('threshold must be between 0 and 1 (exclusive)');
    this.config = {
      threshold,
      criticalThreshold: Math.max(threshold, options.criticalThreshold ?? FOOTPRINT_CONTENTION_DEFAULTS.criticalThreshold),
      minInvocations: Math.max(2, options.minInvocations ?? FOOTPRINT_CONTENTION_DEFAULTS.minInvocations),
      windowLedgers: Math.max(1, options.windowLedgers ?? FOOTPRINT_CONTENTION_DEFAULTS.windowLedgers),
      alertCooldownMs: options.alertCooldownMs ?? FOOTPRINT_CONTENTION_DEFAULTS.alertCooldownMs,
      maxTrackedContracts: Math.max(1, options.maxTrackedContracts ?? FOOTPRINT_CONTENTION_DEFAULTS.maxTrackedContracts),
      maxTxHashesPerKey: Math.max(1, options.maxTxHashesPerKey ?? FOOTPRINT_CONTENTION_DEFAULTS.maxTxHashesPerKey),
    };
    this.handlers.push(...(options.handlers ?? []));
    this.isMonitored = options.isMonitored ?? (() => true);
    this.now = options.now ?? Date.now;
  }

  get settings(): Readonly<FootprintContentionConfig> {
    return this.config;
  }

  onAlert(handler: ContentionAlertHandler): void {
    this.handlers.push(handler);
  }

  /**
   * Analyzes one closed ledger without recording it or alerting; use for
   * ad-hoc queries over historical ranges.
   */
  inspectLedger(ledger: LedgerInput): LedgerContentionReport {
    return this.buildReport(ledger).report;
  }

  /**
   * Analyzes one closed ledger, records per-contract samples in the rolling
   * window and dispatches alerts for contracts above the threshold.
   */
  analyzeLedger(ledger: LedgerInput): LedgerContentionReport {
    const { report, samples } = this.buildReport(ledger);
    for (const [contractId, sample] of samples) this.record(contractId, sample.sample, sample.keys);

    for (const contract of report.contracts) {
      for (const key of contract.keys) {
        if (contract.invocations < this.config.minInvocations || key.ratio <= this.config.threshold) continue;
        if (!this.passesCooldown(`${contract.contractId}:${key.keyHash}`)) continue;
        const hotspot = report.hotspots.find((h) => h.keyHash === key.keyHash);
        const alert = this.buildAlert(report.ledgerSeq, contract, key, hotspot?.txHashes ?? []);
        report.alerts.push(alert);
        this.dispatch(alert);
      }
    }
    return report;
  }

  /** Hottest keys of one contract over the recorded window, optionally limited to a ledger range. */
  getHotspots(contractId: string, options: { fromLedger?: number; toLedger?: number; limit?: number } = {}): ContractHotspotRanking {
    const window = this.windows.get(contractId);
    const samples = (window?.samples ?? []).filter(
      (s) =>
        (options.fromLedger === undefined || s.ledgerSeq >= options.fromLedger) &&
        (options.toLedger === undefined || s.ledgerSeq <= options.toLedger),
    );
    const totalInvocations = samples.reduce((n, s) => n + s.invocations, 0);
    const byKey = new Map<string, { colliding: number; ledgers: number; peak: number }>();
    for (const sample of samples) {
      for (const [keyHash, colliding] of sample.collisions) {
        const agg = byKey.get(keyHash) ?? { colliding: 0, ledgers: 0, peak: 0 };
        agg.colliding += colliding;
        agg.ledgers += 1;
        agg.peak = Math.max(agg.peak, sample.invocations > 0 ? colliding / sample.invocations : 0);
        byKey.set(keyHash, agg);
      }
    }
    const hotspots: RankedHotspot[] = [...byKey.entries()]
      .map(([keyHash, agg]) => {
        const meta = window?.keys.get(keyHash);
        const ranked: RankedHotspot = {
          keyHash,
          label: meta?.label ?? keyHash,
          collidingInvocations: agg.colliding,
          contendedLedgers: agg.ledgers,
          peakRatio: round(agg.peak),
          score: round(totalInvocations > 0 ? agg.colliding / totalInvocations : 0),
        };
        if (meta?.durability) ranked.durability = meta.durability;
        return ranked;
      })
      .sort((a, b) => b.score - a.score || b.collidingInvocations - a.collidingInvocations || a.keyHash.localeCompare(b.keyHash))
      .slice(0, Math.max(1, options.limit ?? 20));

    return {
      contractId,
      fromLedger: samples.length > 0 ? samples[0].ledgerSeq : null,
      toLedger: samples.length > 0 ? samples[samples.length - 1].ledgerSeq : null,
      ledgersObserved: samples.length,
      totalInvocations,
      hotspots,
    };
  }

  /** Contracts that currently have samples in the window. */
  trackedContracts(): string[] {
    return [...this.windows.keys()];
  }

  // ── internals ─────────────────────────────────────────────────────────

  private buildReport(ledger: LedgerInput): {
    report: LedgerContentionReport;
    samples: Map<string, { sample: LedgerSample; keys: Map<string, KeyMeta> }>;
  } {
    const writers = new Map<string, { key: FootprintKey; txs: string[] }>();
    const readers = new Map<string, number>();
    /** contractId → transactions whose footprint touches its storage. */
    const involvement = new Map<string, Set<string>>();
    let sorobanTxCount = 0;
    let skippedTxCount = 0;

    for (const tx of ledger.transactions) {
      const footprint = extractFootprint(tx);
      if (!footprint) {
        skippedTxCount += 1;
        continue;
      }
      sorobanTxCount += 1;
      const seen = new Set<string>();
      for (const key of footprint.readWrite) {
        if (seen.has(key.hash)) continue;
        seen.add(key.hash);
        const entry = writers.get(key.hash) ?? { key, txs: [] };
        entry.txs.push(tx.txHash);
        writers.set(key.hash, entry);
      }
      for (const key of footprint.readOnly) {
        if (seen.has(key.hash)) continue;
        seen.add(key.hash);
        readers.set(key.hash, (readers.get(key.hash) ?? 0) + 1);
      }
      for (const key of [...footprint.readOnly, ...footprint.readWrite]) {
        if (!key.contractId) continue;
        const txs = involvement.get(key.contractId) ?? new Set<string>();
        txs.add(tx.txHash);
        involvement.set(key.contractId, txs);
      }
    }

    const hotspots: KeyHotspot[] = [];
    for (const [keyHash, { key, txs }] of writers) {
      if (txs.length < 2) continue;
      const hotspot: KeyHotspot = {
        keyHash,
        label: key.label,
        type: key.type,
        readWriteTxCount: txs.length,
        readOnlyTxCount: readers.get(keyHash) ?? 0,
        txHashes: txs.slice(0, this.config.maxTxHashesPerKey),
      };
      if (key.contractId) hotspot.contractId = key.contractId;
      if (key.durability) hotspot.durability = key.durability;
      hotspots.push(hotspot);
    }
    hotspots.sort((a, b) => b.readWriteTxCount - a.readWriteTxCount || a.keyHash.localeCompare(b.keyHash));

    const contracts: ContractLedgerContention[] = [];
    const samples = new Map<string, { sample: LedgerSample; keys: Map<string, KeyMeta> }>();
    for (const [contractId, txs] of involvement) {
      if (!this.isMonitored(contractId)) continue;
      const invocations = txs.size;
      const keys: ContractKeyContention[] = hotspots
        .filter((h) => h.contractId === contractId)
        .map((h) => {
          const k: ContractKeyContention = {
            keyHash: h.keyHash,
            label: h.label,
            collidingInvocations: h.readWriteTxCount,
            ratio: round(h.readWriteTxCount / invocations),
          };
          if (h.durability) k.durability = h.durability;
          return k;
        })
        .sort((a, b) => b.ratio - a.ratio || a.keyHash.localeCompare(b.keyHash));

      const sample: LedgerSample = {
        ledgerSeq: ledger.ledgerSeq,
        invocations,
        collisions: new Map(keys.map((k) => [k.keyHash, k.collidingInvocations])),
      };
      samples.set(contractId, {
        sample,
        keys: new Map(keys.map((k) => [k.keyHash, { label: k.label, durability: k.durability }])),
      });
      if (keys.length > 0) contracts.push({ contractId, invocations, keys });
    }
    contracts.sort((a, b) => (b.keys[0]?.ratio ?? 0) - (a.keys[0]?.ratio ?? 0) || a.contractId.localeCompare(b.contractId));

    const report: LedgerContentionReport = {
      ledgerSeq: ledger.ledgerSeq,
      sorobanTxCount,
      skippedTxCount,
      hotspots,
      contracts,
      alerts: [],
    };
    if (ledger.closedAt !== undefined) report.closedAt = ledger.closedAt;
    return { report, samples };
  }

  private record(contractId: string, sample: LedgerSample, keys: Map<string, KeyMeta>): void {
    let window = this.windows.get(contractId);
    if (window) {
      // Re-insert to mark the contract as most recently seen.
      this.windows.delete(contractId);
    } else {
      window = { samples: [], keys: new Map() };
    }
    this.windows.set(contractId, window);

    const existing = window.samples.findIndex((s) => s.ledgerSeq === sample.ledgerSeq);
    if (existing >= 0) window.samples[existing] = sample;
    else {
      window.samples.push(sample);
      window.samples.sort((a, b) => a.ledgerSeq - b.ledgerSeq);
    }
    for (const [hash, meta] of keys) window.keys.set(hash, meta);

    const latest = window.samples[window.samples.length - 1].ledgerSeq;
    const oldestAllowed = latest - this.config.windowLedgers + 1;
    while (window.samples.length > 0 && window.samples[0].ledgerSeq < oldestAllowed) window.samples.shift();
    if (window.keys.size > 0) {
      const live = new Set<string>();
      for (const s of window.samples) for (const hash of s.collisions.keys()) live.add(hash);
      for (const hash of window.keys.keys()) if (!live.has(hash)) window.keys.delete(hash);
    }

    while (this.windows.size > this.config.maxTrackedContracts) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }

  private buildAlert(
    ledgerSeq: number,
    contract: ContractLedgerContention,
    key: ContractKeyContention,
    txHashes: string[],
  ): FootprintContentionAlert {
    const severity: ContentionSeverity = key.ratio >= this.config.criticalThreshold ? 'CRITICAL' : 'WARNING';
    const pct = (key.ratio * 100).toFixed(0);
    const alert: FootprintContentionAlert = {
      contractId: contract.contractId,
      ledgerSeq,
      keyHash: key.keyHash,
      label: key.label,
      collidingInvocations: key.collidingInvocations,
      invocations: contract.invocations,
      ratio: key.ratio,
      threshold: this.config.threshold,
      severity,
      txHashes,
      summary:
        `${pct}% of ${contract.invocations} invocations of ${contract.contractId} in ledger ${ledgerSeq} ` +
        `wrote the same storage key (${key.label}); these transactions cannot run in parallel.`,
      timestamp: new Date(this.now()).toISOString(),
    };
    if (key.durability) alert.durability = key.durability;
    return alert;
  }

  private passesCooldown(id: string): boolean {
    const now = this.now();
    const last = this.lastAlertAt.get(id);
    if (last !== undefined && now - last < this.config.alertCooldownMs) return false;
    this.lastAlertAt.set(id, now);
    if (this.lastAlertAt.size > this.config.maxTrackedContracts * 20) {
      for (const [k, at] of this.lastAlertAt) if (now - at >= this.config.alertCooldownMs) this.lastAlertAt.delete(k);
    }
    return true;
  }

  private dispatch(alert: FootprintContentionAlert): void {
    // Handlers start synchronously but are never awaited: delivery failures are
    // logged by the handler, and one bad channel never blocks analysis.
    for (const handler of this.handlers) {
      try {
        Promise.resolve(handler(alert)).catch(() => undefined);
      } catch {
        // A handler that throws synchronously is isolated the same way.
      }
    }
  }
}

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

// ── Alert payloads ──────────────────────────────────────────────────────────

export const FOOTPRINT_CONTENTION_EVENT = 'soroban.footprint_contention';

export function buildFootprintContentionWebhookPayload(alert: FootprintContentionAlert): Record<string, unknown> {
  return {
    event: FOOTPRINT_CONTENTION_EVENT,
    severity: alert.severity,
    contractId: alert.contractId,
    ledgerSeq: alert.ledgerSeq,
    storageKey: { hash: alert.keyHash, label: alert.label, durability: alert.durability ?? null },
    collidingInvocations: alert.collidingInvocations,
    invocations: alert.invocations,
    contentionRatio: alert.ratio,
    threshold: alert.threshold,
    transactionHashes: alert.txHashes,
    summary: alert.summary,
    timestamp: alert.timestamp,
  };
}

export function buildFootprintContentionTelegramMessage(alert: FootprintContentionAlert, escape: (s: string) => string): string {
  return [
    `<b>Soroban storage contention</b> (${alert.severity})`,
    `<b>Contract:</b> <code>${escape(alert.contractId)}</code>`,
    `<b>Key:</b> <code>${escape(alert.label)}</code>`,
    escape(
      `${alert.collidingInvocations} of ${alert.invocations} invocations (${(alert.ratio * 100).toFixed(0)}%) in ledger ${alert.ledgerSeq} wrote this key and were serialized.`,
    ),
    'Consider sharding this key (e.g. per-user or per-bucket entries) so invocations can run in parallel.',
  ].join('\n');
}
