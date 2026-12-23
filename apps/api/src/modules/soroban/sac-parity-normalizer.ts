import { Asset, MuxedAccount, StrKey, scValToNative, xdr } from 'stellar-sdk';

/**
 * Stellar Asset Contract (SAC) parity normalizer (#1165).
 *
 * From Protocol 23 a classic operation that moves a Stellar asset (payment,
 * create_account, clawback, trust-line authorization) also emits the matching
 * SAC contract event (`transfer`, `mint`, `burn`, `clawback`, `set_authorized`).
 * A watcher that reads both Horizon operations and Soroban events therefore
 * sees one movement twice, and one that reads only one layer misses the other
 * side of a classic ↔ contract bridge.
 *
 * This module gives both layers one canonical shape and decides whether a
 * movement has already been seen:
 *
 *  1. {@link SacAssetResolver} maps a SAC contract id (C...) to its classic
 *     asset (`native` or `CODE:ISSUER`). The mapping is verified by
 *     recomputing the contract id from the asset and the network passphrase,
 *     so a contract that merely *claims* to be USDC (in its topics or in its
 *     instance storage) is never trusted.
 *  2. {@link SacParityNormalizer.normalizeEvent} / `normalizeClassicOperation`
 *     turn a SAC event or a Horizon operation into a {@link CanonicalTransfer}.
 *  3. {@link TransferParityGate} counts movements per transaction by content
 *     (kind, asset, from, to, amount), so a classic operation and its SAC
 *     event count once, while two genuinely identical operations in one
 *     transaction still count twice.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TransferKind = 'transfer' | 'mint' | 'burn' | 'clawback' | 'set_authorized';
export type TransferSource = 'classic' | 'sac-event';

export interface AssetRef {
  /** `native` or `CODE:ISSUER`. */
  canonical: string;
  code: string;
  issuer: string | null;
  native: boolean;
  /** Deterministic SAC contract id for this asset on the configured network. */
  contractId: string;
}

/** One movement, regardless of which layer reported it. Amounts are base units (7 decimals). */
export interface CanonicalTransfer {
  kind: TransferKind;
  source: TransferSource;
  txHash: string;
  /** Operation index within the transaction, when the source reports it. */
  opIndex: number | null;
  /** Event index within the transaction, for SAC events when reported. */
  eventIndex: number | null;
  ledger: number | null;
  asset: AssetRef;
  /** Account that loses the asset (transfer, burn, clawback). */
  from: string | null;
  /** Account that receives it (transfer, mint) or is authorized (set_authorized). */
  to: string | null;
  /** Issuer/admin that performed a mint, clawback or authorization change. */
  admin: string | null;
  /** Integer base units as a decimal string; null for `set_authorized`. */
  amount: string | null;
  /** The same amount with seven decimals, e.g. `25.0000000`. */
  amountDecimal: string | null;
  /** Authorization state set by `set_authorized`. */
  authorized: boolean | null;
  /** Memo-routing id when the destination was a muxed account (informational). */
  toMuxedId: string | null;
}

export interface SacEventInput {
  contractId: string;
  txHash: string;
  ledger?: number | null;
  opIndex?: number | null;
  eventIndex?: number | null;
  /** `xdr.ScVal`s, or already-decoded values (strings, `{symbol}`, bigint, objects). */
  topics: readonly unknown[];
  data: unknown;
}

/** The subset of a Horizon operation record the normalizer reads. */
export interface ClassicOperationRecord {
  type: string;
  id?: string;
  transaction_hash?: string;
  hash?: string;
  source_account?: string;
  amount?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  from?: string;
  to?: string;
  to_muxed_id?: string;
  funder?: string;
  account?: string;
  starting_balance?: string;
  trustor?: string;
  trustee?: string;
  authorize?: boolean | number;
  set_flags_s?: string[];
  clear_flags_s?: string[];
}

export type FetchInstanceAsset = (contractId: string) => Promise<string | null>;

export interface SacResolverOptions {
  networkPassphrase: string;
  /** Assets to recognise without any lookup (`native` is always included). */
  assets?: Iterable<string>;
  /** On-chain lookup for contract ids that are not registered. Its answer is verified before use. */
  fetchInstanceAsset?: FetchInstanceAsset;
  /** How long a failed or negative lookup is remembered. Default 5 minutes. */
  negativeTtlMs?: number;
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Amount helpers
// ---------------------------------------------------------------------------

const SCALE = 7;

/** `"25.5000000"` → `255000000n`. Rejects anything but a non-negative decimal with at most 7 places. */
export function decimalToBaseUnits(value: string | undefined | null): bigint | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(value.trim());
  if (!match) return null;
  return BigInt(match[1]! + (match[2] ?? '').padEnd(SCALE, '0'));
}

export function baseUnitsToDecimal(units: bigint): string {
  const whole = units / 10n ** BigInt(SCALE);
  const frac = (units % 10n ** BigInt(SCALE)).toString().padStart(SCALE, '0');
  return `${whole}.${frac}`;
}

// ---------------------------------------------------------------------------
// Asset resolution
// ---------------------------------------------------------------------------

function parseAssetString(value: string): Asset | null {
  try {
    if (value === 'native') return Asset.native();
    const [code, issuer, ...rest] = value.split(':');
    if (!code || !issuer || rest.length > 0) return null;
    return new Asset(code, issuer);
  } catch {
    return null;
  }
}

/**
 * Reads the classic asset out of a Stellar Asset Contract's instance. SACs
 * keep it in instance storage under `AssetInfo` as `Native` or
 * `AlphaNum4|AlphaNum12 { asset_code, issuer }`. Returns an asset string, or
 * null when the value does not have that shape. The caller must still verify
 * the result against the contract id.
 */
export function assetStringFromInstance(instance: xdr.ScVal): string | null {
  if (instance.switch().name !== 'scvContractInstance') return null;
  const contractInstance = instance.instance();
  if (contractInstance.executable().switch().name !== 'contractExecutableStellarAsset') return null;
  for (const entry of contractInstance.storage() ?? []) {
    if (entry.key().switch().name !== 'scvSymbol' || entry.key().sym().toString() !== 'AssetInfo') continue;
    try {
      const native = scValToNative(entry.val()) as unknown;
      if (native === 'Native' || (Array.isArray(native) && native[0] === 'Native')) return 'native';
      if (Array.isArray(native) && typeof native[0] === 'string' && native[0].startsWith('AlphaNum')) {
        const info = native[1] as { asset_code?: unknown; issuer?: unknown } | undefined;
        const code = typeof info?.asset_code === 'string' ? info.asset_code : Buffer.isBuffer(info?.asset_code) ? info.asset_code.toString('utf8') : null;
        const issuer = info?.issuer;
        if (code && issuer instanceof Uint8Array && issuer.length === 32) {
          return `${code.replace(/\0+$/, '')}:${StrKey.encodeEd25519PublicKey(Buffer.from(issuer))}`;
        }
        if (code && typeof issuer === 'string') return `${code}:${issuer}`;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export class SacAssetResolver {
  private readonly passphrase: string;
  private readonly byContract = new Map<string, AssetRef>();
  private readonly byAsset = new Map<string, AssetRef>();
  private readonly misses = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<AssetRef | null>>();
  private readonly fetchInstanceAsset?: FetchInstanceAsset;
  private readonly negativeTtlMs: number;
  private readonly now: () => number;

  constructor(options: SacResolverOptions) {
    this.passphrase = options.networkPassphrase;
    this.fetchInstanceAsset = options.fetchInstanceAsset;
    this.negativeTtlMs = options.negativeTtlMs ?? 5 * 60_000;
    this.now = options.now ?? Date.now;
    this.register('native');
    for (const asset of options.assets ?? []) this.register(asset);
  }

  /** The reference for a classic asset, computing its SAC contract id. */
  forAsset(asset: Asset): AssetRef {
    const canonical = asset.isNative() ? 'native' : `${asset.getCode()}:${asset.getIssuer()}`;
    const cached = this.byAsset.get(canonical);
    if (cached) return cached;
    const ref: AssetRef = {
      canonical,
      code: asset.isNative() ? 'XLM' : asset.getCode(),
      issuer: asset.isNative() ? null : asset.getIssuer(),
      native: asset.isNative(),
      contractId: asset.contractId(this.passphrase),
    };
    this.byAsset.set(canonical, ref);
    this.byContract.set(ref.contractId, ref);
    return ref;
  }

  /** Registers `native` or `CODE:ISSUER`. Throws on a malformed asset string. */
  register(assetString: string): AssetRef {
    const asset = parseAssetString(assetString);
    if (!asset) throw new Error(`Invalid asset "${assetString}"`);
    return this.forAsset(asset);
  }

  /** Registered or already-verified asset for a contract id; never touches the network. */
  lookup(contractId: string): AssetRef | null {
    return this.byContract.get(contractId) ?? null;
  }

  /**
   * Resolves a contract id to its classic asset: the registry first, then the
   * on-chain instance, accepted only if the recomputed contract id matches.
   * Returns null for any contract that is not the SAC of a classic asset.
   */
  async resolve(contractId: string): Promise<AssetRef | null> {
    const known = this.lookup(contractId);
    if (known) return known;
    if (!this.fetchInstanceAsset || !StrKey.isValidContract(contractId)) return null;

    const missedAt = this.misses.get(contractId);
    if (missedAt !== undefined && this.now() - missedAt < this.negativeTtlMs) return null;

    const pending = this.inflight.get(contractId);
    if (pending) return pending;

    const lookup = (async () => {
      try {
        const claimed = await this.fetchInstanceAsset!(contractId);
        const asset = claimed ? parseAssetString(claimed) : null;
        // The claim is only an index into the hash: accept it iff it reproduces this contract id.
        if (asset && asset.contractId(this.passphrase) === contractId) return this.forAsset(asset);
      } catch {
        // Treated like any other miss; the negative cache stops a retry storm.
      }
      this.misses.set(contractId, this.now());
      return null;
    })().finally(() => this.inflight.delete(contractId));

    this.inflight.set(contractId, lookup);
    return lookup;
  }
}

/** Default on-chain lookup: reads the contract instance through the shared Soroban RPC client. */
export const fetchInstanceAssetFromRpc: FetchInstanceAsset = async (contractId) => {
  const { sorobanServer, getContractInstanceLedgerKey } = await import('../../lib/soroban');
  const response = await sorobanServer.getLedgerEntries(getContractInstanceLedgerKey(contractId));
  const entry = response.entries?.[0];
  if (!entry) return null;
  const data = entry.val as xdr.LedgerEntryData;
  return assetStringFromInstance(data.contractData().val());
};

// ---------------------------------------------------------------------------
// Event decoding
// ---------------------------------------------------------------------------

function toNative(value: unknown): unknown {
  if (value instanceof xdr.ScVal) {
    try {
      return scValToNative(value);
    } catch {
      return undefined;
    }
  }
  if (typeof value === 'object' && value !== null && 'symbol' in value && typeof (value as { symbol: unknown }).symbol === 'string') {
    return (value as { symbol: string }).symbol;
  }
  return value;
}

/** A `G...`/`C...` address, or the base of an `M...` muxed address with its id. */
function toAddress(value: unknown): { address: string; muxedId: string | null } | null {
  const native = toNative(value);
  if (typeof native !== 'string') return null;
  if (StrKey.isValidEd25519PublicKey(native) || StrKey.isValidContract(native)) return { address: native, muxedId: null };
  if (StrKey.isValidMed25519PublicKey(native)) {
    const muxed = MuxedAccount.fromAddress(native, '0');
    return { address: muxed.baseAccount().accountId(), muxedId: muxed.id() };
  }
  return null;
}

function toAmount(value: unknown): bigint | null {
  const native = toNative(value);
  if (typeof native === 'bigint') return native >= 0n ? native : null;
  if (typeof native === 'number') return Number.isSafeInteger(native) && native >= 0 ? BigInt(native) : null;
  if (typeof native === 'string' && /^\d+$/.test(native)) return BigInt(native);
  return null;
}

const KINDS: ReadonlySet<string> = new Set<TransferKind>(['transfer', 'mint', 'burn', 'clawback', 'set_authorized']);

function build(partial: Pick<CanonicalTransfer, 'kind' | 'source' | 'txHash' | 'asset'> & Partial<CanonicalTransfer>): CanonicalTransfer {
  const amount = partial.amount ?? null;
  return {
    opIndex: null,
    eventIndex: null,
    ledger: null,
    from: null,
    to: null,
    admin: null,
    authorized: null,
    toMuxedId: null,
    ...partial,
    amount,
    amountDecimal: amount === null ? null : baseUnitsToDecimal(BigInt(amount)),
  };
}

/** Index of an operation from a Horizon operation id (a TOID: ledger, tx order, then 1-based operation number). */
export function operationIndexFromId(id: string | undefined): number | null {
  if (!id || !/^\d+$/.test(id)) return null;
  const opNumber = Number(BigInt(id) & 0xfffn);
  return opNumber >= 1 ? opNumber - 1 : null;
}

// ---------------------------------------------------------------------------
// Parity gate
// ---------------------------------------------------------------------------

/**
 * Optional shared claim store (Redis `SET NX`, SQL unique insert, …) so that
 * replicas split between the two layers still fire a movement once.
 */
export interface ClaimStore {
  /** Resolves true when this caller claimed `key`, false when it was already claimed. */
  claim(key: string, ttlMs: number): Promise<boolean>;
}

export interface ParityGateOptions {
  /** Transactions remembered at once; the oldest are evicted first. Default 10000. */
  maxTransactions?: number;
  /** How long a transaction's counts are kept. Default 10 minutes. */
  ttlMs?: number;
  store?: ClaimStore;
  now?: () => number;
}

export interface ParityVerdict {
  /** True when this movement has not been seen from the other layer and should alert. */
  fresh: boolean;
  reason?: 'redelivery' | 'dual-emission';
  /** Undo the count when handling the movement failed, so the other layer can still deliver it. */
  release: () => void;
}

interface Bucket {
  classic: number;
  sac: number;
}

interface TxState {
  touchedAt: number;
  buckets: Map<string, Bucket>;
  identities: Set<string>;
}

/** Content that identifies a movement across layers. The muxed id and admin are excluded: not every layer reports them. */
export function contentKey(t: CanonicalTransfer): string {
  return [t.kind, t.asset.canonical, t.from ?? '', t.to ?? '', t.amount ?? '', t.authorized === null ? '' : String(t.authorized)].join('|');
}

export class TransferParityGate {
  private readonly txs = new Map<string, TxState>();
  private readonly maxTransactions: number;
  private readonly ttlMs: number;
  private readonly store?: ClaimStore;
  private readonly now: () => number;

  constructor(options: ParityGateOptions = {}) {
    this.maxTransactions = options.maxTransactions ?? 10_000;
    this.ttlMs = options.ttlMs ?? 10 * 60_000;
    this.store = options.store;
    this.now = options.now ?? Date.now;
  }

  /**
   * Records `transfer` and reports whether it is new. `scope` separates
   * independent consumers of the same transaction, e.g. one per watched wallet,
   * so one wallet's alert never suppresses another's.
   *
   * Counting rule: with `c` classic and `s` SAC sightings of the same content in
   * a transaction, the number of distinct movements is `max(c, s)`. A sighting
   * is fresh exactly when it raises that maximum.
   */
  async admit(transfer: CanonicalTransfer, scope = ''): Promise<ParityVerdict> {
    const state = this.stateFor(`${scope}|${transfer.txHash}`);
    const key = contentKey(transfer);

    // The same operation/event delivered again is a redelivery, not a second movement.
    if (transfer.opIndex !== null) {
      const identity = `${transfer.source}|${transfer.opIndex}|${transfer.eventIndex ?? ''}|${key}`;
      if (state.identities.has(identity)) return { fresh: false, reason: 'redelivery', release: () => undefined };
      state.identities.add(identity);
    }

    const bucket = state.buckets.get(key) ?? { classic: 0, sac: 0 };
    state.buckets.set(key, bucket);
    const before = Math.max(bucket.classic, bucket.sac);
    if (transfer.source === 'classic') bucket.classic += 1;
    else bucket.sac += 1;
    const after = Math.max(bucket.classic, bucket.sac);

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (transfer.source === 'classic') bucket.classic = Math.max(0, bucket.classic - 1);
      else bucket.sac = Math.max(0, bucket.sac - 1);
      if (transfer.opIndex !== null) {
        state.identities.delete(`${transfer.source}|${transfer.opIndex}|${transfer.eventIndex ?? ''}|${key}`);
      }
    };

    if (after === before) return { fresh: false, reason: 'dual-emission', release };

    if (this.store) {
      const claimed = await this.store.claim(`sac-parity|${scope}|${transfer.txHash}|${key}|${after}`, this.ttlMs);
      if (!claimed) return { fresh: false, reason: 'dual-emission', release };
    }
    return { fresh: true, release };
  }

  get size(): number {
    return this.txs.size;
  }

  private stateFor(id: string): TxState {
    const now = this.now();
    for (const [key, state] of this.txs) {
      if (now - state.touchedAt <= this.ttlMs) break;
      this.txs.delete(key);
    }
    let state = this.txs.get(id);
    if (!state) {
      state = { touchedAt: now, buckets: new Map(), identities: new Set() };
      this.txs.set(id, state);
      while (this.txs.size > this.maxTransactions) {
        const oldest = this.txs.keys().next().value;
        if (oldest === undefined) break;
        this.txs.delete(oldest);
      }
    } else {
      state.touchedAt = now;
    }
    return state;
  }
}

// ---------------------------------------------------------------------------
// Normalizer
// ---------------------------------------------------------------------------

export interface SacParityNormalizerOptions extends SacResolverOptions {
  gate?: ParityGateOptions;
}

/** A Horizon operation or a SAC event record as the watcher passes it around. */
export interface ParityRecord {
  type?: string;
  id?: string;
  transaction_hash?: string;
  hash?: string;
  contractId?: string;
  ledger?: number;
  topic?: unknown[];
  value?: unknown;
  data?: unknown;
  [key: string]: unknown;
}

const TX_HASH = /^[0-9a-fA-F]{64}$/;

export class SacParityNormalizer {
  readonly resolver: SacAssetResolver;
  readonly gate: TransferParityGate;

  constructor(options: SacParityNormalizerOptions) {
    this.resolver = new SacAssetResolver(options);
    this.gate = new TransferParityGate(options.gate);
  }

  /**
   * Normalizes a SAC event. Returns null when the emitting contract is not the
   * SAC of a classic asset (a custom token, a forgery), or the event is not one
   * of the five SAC kinds or is malformed.
   */
  async normalizeEvent(input: SacEventInput): Promise<CanonicalTransfer | null> {
    const asset = await this.resolver.resolve(input.contractId);
    if (!asset) return null;

    const action = toNative(input.topics[0]);
    if (typeof action !== 'string' || !KINDS.has(action)) return null;
    const kind = action as TransferKind;

    // CAP-67 transfer events carry the asset name as a 4th topic. It must agree with the
    // verified contract; a mismatch means the event is not what it claims to be.
    const named = input.topics[3] === undefined ? null : toNative(input.topics[3]);
    if (typeof named === 'string' && parseAssetString(named) && named !== asset.canonical) return null;

    const base = {
      kind,
      source: 'sac-event' as const,
      txHash: input.txHash,
      asset,
      opIndex: input.opIndex ?? null,
      eventIndex: input.eventIndex ?? null,
      ledger: input.ledger ?? null,
    };
    const addressAt = (i: number) => (input.topics[i] === undefined ? null : toAddress(input.topics[i]));

    switch (kind) {
      case 'transfer': {
        const from = addressAt(1);
        const to = addressAt(2);
        const data = toNative(input.data);
        const amount = toAmount(typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>).amount : data);
        if (!from || !to || amount === null) return null;
        const muxed = typeof data === 'object' && data !== null ? (data as Record<string, unknown>).to_muxed_id : undefined;
        return build({
          ...base,
          from: from.address,
          to: to.address,
          amount: amount.toString(),
          toMuxedId: muxed !== undefined ? String(muxed) : to.muxedId,
        });
      }
      case 'mint': {
        const admin = addressAt(1);
        const to = addressAt(2);
        const amount = toAmount(input.data);
        if (!admin || !to || amount === null) return null;
        return build({ ...base, admin: admin.address, to: to.address, amount: amount.toString(), toMuxedId: to.muxedId });
      }
      case 'burn': {
        const from = addressAt(1);
        const amount = toAmount(input.data);
        if (!from || amount === null) return null;
        return build({ ...base, from: from.address, amount: amount.toString() });
      }
      case 'clawback': {
        const admin = addressAt(1);
        const from = addressAt(2);
        const amount = toAmount(input.data);
        if (!admin || !from || amount === null) return null;
        return build({ ...base, admin: admin.address, from: from.address, amount: amount.toString() });
      }
      case 'set_authorized': {
        const admin = addressAt(1);
        const id = addressAt(2);
        const authorized = toNative(input.data);
        if (!admin || !id || typeof authorized !== 'boolean') return null;
        return build({ ...base, admin: admin.address, to: id.address, authorized });
      }
    }
  }

  /**
   * Normalizes a Horizon operation: `payment` (issuer-sent is a mint,
   * issuer-received a burn), `create_account`, `clawback`, `set_trust_line_flags`
   * and `allow_trust`. Other operation types, including path payments, return an
   * empty list: they cannot be matched one-to-one with SAC events.
   */
  normalizeClassicOperation(op: ClassicOperationRecord): CanonicalTransfer[] {
    const txHash = op.transaction_hash ?? op.hash;
    if (!txHash) return [];
    const opIndex = operationIndexFromId(op.id);
    const common = { source: 'classic' as const, txHash, opIndex };

    const assetOf = (): AssetRef | null => {
      if (op.asset_type === 'native') return this.resolver.forAsset(Asset.native());
      if (!op.asset_code || !op.asset_issuer) return null;
      try {
        return this.resolver.forAsset(new Asset(op.asset_code, op.asset_issuer));
      } catch {
        return null;
      }
    };

    switch (op.type) {
      case 'payment': {
        const asset = assetOf();
        const amount = decimalToBaseUnits(op.amount);
        if (!asset || amount === null || !op.from || !op.to) return [];
        const toMuxedId = op.to_muxed_id ?? null;
        if (asset.issuer && op.from === asset.issuer) {
          return [build({ ...common, kind: 'mint', asset, admin: op.from, to: op.to, amount: amount.toString(), toMuxedId })];
        }
        if (asset.issuer && op.to === asset.issuer) {
          return [build({ ...common, kind: 'burn', asset, from: op.from, amount: amount.toString() })];
        }
        return [build({ ...common, kind: 'transfer', asset, from: op.from, to: op.to, amount: amount.toString(), toMuxedId })];
      }
      case 'create_account': {
        const amount = decimalToBaseUnits(op.starting_balance);
        if (amount === null || !op.funder || !op.account) return [];
        return [
          build({ ...common, kind: 'transfer', asset: this.resolver.forAsset(Asset.native()), from: op.funder, to: op.account, amount: amount.toString() }),
        ];
      }
      case 'clawback': {
        const asset = assetOf();
        const amount = decimalToBaseUnits(op.amount);
        if (!asset || amount === null || !op.from) return [];
        return [build({ ...common, kind: 'clawback', asset, admin: op.source_account ?? asset.issuer, from: op.from, amount: amount.toString() })];
      }
      case 'set_trust_line_flags':
      case 'allow_trust': {
        const asset = assetOf();
        if (!asset || !op.trustor) return [];
        let authorized: boolean | null = null;
        if (op.type === 'allow_trust') {
          if (op.authorize !== undefined) authorized = op.authorize === true || op.authorize === 1;
        } else if (op.set_flags_s?.includes('authorized')) authorized = true;
        else if (op.clear_flags_s?.includes('authorized')) authorized = false;
        if (authorized === null) return [];
        return [build({ ...common, kind: 'set_authorized', asset, admin: op.source_account ?? op.trustee ?? asset.issuer, to: op.trustor, authorized })];
      }
      default:
        return [];
    }
  }

  /** Normalizes whatever the watcher holds: a Horizon operation or a SAC contract-event record. */
  async normalizeRecord(record: ParityRecord): Promise<CanonicalTransfer[]> {
    if (record.type === 'contract_event' || (Array.isArray(record.topic) && typeof record.contractId === 'string')) {
      const txHash = record.transaction_hash ?? record.hash;
      if (typeof record.contractId !== 'string' || typeof txHash !== 'string' || !Array.isArray(record.topic)) return [];
      const event = await this.normalizeEvent({
        contractId: record.contractId,
        txHash,
        ledger: typeof record.ledger === 'number' ? record.ledger : null,
        topics: record.topic,
        data: record.value ?? record.data,
      });
      return event ? [event] : [];
    }
    return this.normalizeClassicOperation(record as ClassicOperationRecord);
  }

  /**
   * Decides whether the watcher should process `record`. Records that are not a
   * recognised SAC-bridged movement, or that carry no real transaction hash,
   * are always admitted: this gate only ever suppresses a proven duplicate.
   * Call `release()` if processing then fails so the other layer can retry.
   */
  async admit(record: ParityRecord, scope = ''): Promise<{ admit: boolean; reason?: ParityVerdict['reason']; release: () => void }> {
    const txHash = record.transaction_hash ?? record.hash;
    if (typeof txHash !== 'string' || !TX_HASH.test(txHash)) return { admit: true, release: () => undefined };

    const transfers = await this.normalizeRecord(record);
    if (transfers.length === 0) return { admit: true, release: () => undefined };

    const verdicts: ParityVerdict[] = [];
    for (const transfer of transfers) verdicts.push(await this.gate.admit(transfer, scope));
    const fresh = verdicts.some((v) => v.fresh);
    const release = () => verdicts.forEach((v) => v.release());
    return fresh ? { admit: true, release } : { admit: false, reason: verdicts[0]?.reason, release };
  }
}

/** Convenience for the common case: classic bytes + RPC-backed resolution on the configured network. */
export function createSacParityNormalizer(networkPassphrase: string, extra: Partial<SacParityNormalizerOptions> = {}): SacParityNormalizer {
  return new SacParityNormalizer({ networkPassphrase, fetchInstanceAsset: fetchInstanceAssetFromRpc, ...extra });
}

