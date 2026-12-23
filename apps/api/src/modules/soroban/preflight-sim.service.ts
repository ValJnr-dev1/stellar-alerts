import { Address, BASE_FEE, FeeBumpTransaction, SignerKey, StrKey, Transaction, TransactionBuilder, xdr } from 'stellar-sdk';
import type { rpc } from 'stellar-sdk';
import { stellarNetwork } from '../../config/network';
import {
  type AuthTreeNode,
  type AuthTreeParseResult,
  type DecodedScVal,
  type JsonValue,
  AuthTreeParseError,
  decodeScVal,
  parseAuthTree,
} from './auth-tree-parser';

/**
 * Soroban pre-flight simulation (#1166).
 *
 * Runs `simulateTransaction` on an unsigned envelope and turns the opaque
 * response into something a signer can review before signing:
 *
 *  - every ledger entry the transaction would create, update or delete, with
 *    decoded keys and a field-level before/after diff;
 *  - net balance movement per holder (classic XLM and trustline balances, and
 *    contract-held token balances such as Stellar Asset Contract vaults);
 *  - the exact resource and fee breakdown, plus any TTL restoration that must
 *    be submitted first;
 *  - the authorization tree (reusing the #1120 parser) and the contract events
 *    the simulation emitted;
 *  - warnings for behaviour a reviewer should not miss: admin/signer changes,
 *    contract upgrades, unlimited allowances and funds leaving an address that
 *    did not authorize the transaction.
 *
 * Nothing is signed or submitted. The report describes what the *simulation*
 * did against the ledger state the RPC node had at `latestLedger`; the real
 * result can differ if state changes between simulation and inclusion.
 */

export const PREFLIGHT_LIMITS = {
  /** State-change views returned; the rest are counted in `stateChangesTruncated`. */
  maxStateChanges: 200,
  maxEvents: 100,
  /** A decoded value whose JSON exceeds this many characters is replaced by a size marker. */
  maxValueChars: 4_000,
  maxWatchedAddresses: 50,
} as const;

/**
 * Allowance amounts at or above this are treated as "unlimited". 2^100 base
 * units is beyond any realistic supply, yet below `i128::MAX` (2^127 − 1), the
 * value wallets and dapps typically pass for "infinite". Anything in between is
 * still flagged so a deliberately large cap cannot hide just under the line.
 */
export const UNLIMITED_ALLOWANCE_THRESHOLD = 1n << 100n;

/** Instance-storage keys whose change hands control of a contract to someone else. */
const ADMIN_KEY_LABELS = new Set(['admin', 'owner']);

export class PreflightInputError extends Error {
  constructor(
    readonly code: 'INVALID_XDR' | 'NOT_SOROBAN' | 'MULTIPLE_OPERATIONS',
    message: string,
  ) {
    super(message);
    this.name = 'PreflightInputError';
  }
}

export type WarningCode =
  | 'ADMIN_KEY_MUTATION'
  | 'SIGNER_OR_THRESHOLD_CHANGE'
  | 'CONTRACT_UPGRADE'
  | 'UNLIMITED_ALLOWANCE'
  | 'UNEXPECTED_ASSET_OUTFLOW'
  | 'WATCHED_ADDRESS_OUTFLOW'
  | 'RESTORE_REQUIRED'
  | 'FEE_BELOW_ESTIMATE';

export interface PreflightWarning {
  code: WarningCode;
  severity: 'high' | 'medium' | 'info';
  message: string;
  /** What triggered it: a state-change index (`state:3`) or an auth node id (`auth:0.1`). */
  ref?: string;
}

export type ChangeKind = 'created' | 'updated' | 'deleted';

export interface FieldChange {
  field: string;
  before: JsonValue;
  after: JsonValue;
}

export interface StateChangeView {
  index: number;
  kind: ChangeKind;
  entryType: string;
  /** Short human label for the entry, e.g. `trustline GABC…:USDC`. */
  label: string;
  contractId?: string;
  durability?: 'persistent' | 'temporary';
  key: JsonValue;
  before: Record<string, JsonValue> | null;
  after: Record<string, JsonValue> | null;
  /** Only the fields that differ (`updated` entries). */
  changes: FieldChange[];
}

export type BalanceKind = 'native' | 'trustline' | 'contract-balance';

export interface BalanceDelta {
  kind: BalanceKind;
  holder: string;
  /** `native`, `CODE:ISSUER`, or the token contract id (C...). */
  asset: string;
  /** Raw base units (stroops for classic assets), as decimal strings. */
  before: string;
  after: string;
  delta: string;
  /** Seven-decimal rendering for classic assets; omitted for contract tokens whose decimals are unknown. */
  deltaFormatted?: string;
  stateChangeIndex: number;
}

export interface EmittedEvent {
  contractId: string | null;
  topics: DecodedScVal[];
  data: DecodedScVal;
  inSuccessfulContractCall: boolean;
}

export interface FeeBreakdown {
  /** Minimum inclusion fee: base fee × operations. Surge pricing can raise the real figure. */
  inclusionFeeStroops: string;
  resourceFeeStroops: string;
  estimatedTotalFeeStroops: string;
  estimatedTotalFeeXlm: string;
  /** Fee the signer declared in the envelope. */
  declaredFeeStroops: string;
  declaredFeeCoversEstimate: boolean;
}

export interface ResourceUsage {
  instructions: number | null;
  readBytes: number | null;
  writeBytes: number | null;
  readOnlyEntries: number;
  readWriteEntries: number;
}

export interface RestorePreamble {
  minResourceFeeStroops: string;
  minResourceFeeXlm: string;
  /** Archived entries the separate RestoreFootprint transaction must bring back. */
  entries: Array<{ entryType: string; label: string }>;
}

export interface PreflightReport {
  status: 'success' | 'restore-required' | 'failed';
  network: string;
  latestLedger: number | null;
  /** Simulation error text when `status` is `failed`. */
  error?: string;
  source: string;
  operation: {
    type: string;
    contractId?: string;
    functionName?: string;
    args?: DecodedScVal[];
  };
  fee: FeeBreakdown | null;
  resources: ResourceUsage | null;
  restorePreamble: RestorePreamble | null;
  stateChanges: StateChangeView[];
  stateChangesTruncated: number;
  balanceDeltas: BalanceDelta[];
  authorization: AuthTreeParseResult | null;
  events: EmittedEvent[];
  eventsTruncated: number;
  warnings: PreflightWarning[];
  summary: string;
}

export interface PreflightRequest {
  /** Base64 TransactionEnvelope, unsigned. */
  xdr: string;
  /** Addresses (G... or C...) whose outflows should always be flagged, e.g. a treasury. */
  watchAddresses?: readonly string[];
}

export type SimulateFn = (tx: Transaction) => Promise<rpc.Api.SimulateTransactionResponse>;

export interface PreflightServiceOptions {
  simulate?: SimulateFn;
  networkPassphrase?: string;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function boundedJson(value: JsonValue): JsonValue {
  const size = JSON.stringify(value)?.length ?? 0;
  return size > PREFLIGHT_LIMITS.maxValueChars ? { truncated: true, characters: size } : value;
}

const stringifyKey = (value: JsonValue): string => (typeof value === 'string' ? value : JSON.stringify(value));

/** `["Balance","GABC"]` → `Balance["GABC"]`; plain strings stay as they are. */
function keyLabel(value: JsonValue): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value.length > 1 ? `${value[0]}${JSON.stringify(value.slice(1))}` : value[0];
  }
  return JSON.stringify(value);
}

/** The leading symbol of a storage key, lower-cased: `Admin`, `["Admin"]` and `Admin["x"]` → `admin`. */
function keyHead(value: JsonValue): string {
  if (typeof value === 'string') return value.toLowerCase();
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0].toLowerCase();
  return '';
}

const addr = (a: xdr.ScAddress): string => Address.fromScAddress(a).toString();
const accountIdToString = (id: xdr.AccountId): string => StrKey.encodeEd25519PublicKey(id.ed25519());
const trimCode = (code: Buffer): string => code.toString('utf8').replace(/\0+$/, '');

export function formatStroops(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

function describeTrustLineAsset(asset: xdr.TrustLineAsset): string {
  switch (asset.switch().name) {
    case 'assetTypeNative':
      return 'native';
    case 'assetTypeCreditAlphanum4': {
      const a = asset.alphaNum4();
      return `${trimCode(a.assetCode())}:${accountIdToString(a.issuer())}`;
    }
    case 'assetTypeCreditAlphanum12': {
      const a = asset.alphaNum12();
      return `${trimCode(a.assetCode())}:${accountIdToString(a.issuer())}`;
    }
    default:
      return `pool:${Buffer.from(asset.liquidityPoolId() as unknown as Uint8Array).toString('hex')}`;
  }
}

function bigIntFromDecoded(value: JsonValue): bigint | null {
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  return null;
}

// ---------------------------------------------------------------------------
// Ledger keys and entries
// ---------------------------------------------------------------------------

interface KeyInfo {
  entryType: string;
  label: string;
  contractId?: string;
  durability?: 'persistent' | 'temporary';
  /** Decoded storage key for contractData; null for other entry types. */
  storageKey: DecodedScVal | null;
  /** True for the contract-instance entry. */
  isInstance: boolean;
  account?: string;
  trustAsset?: string;
}

export function describeLedgerKey(key: xdr.LedgerKey): KeyInfo {
  switch (key.switch().name) {
    case 'account': {
      const account = accountIdToString(key.account().accountId());
      return { entryType: 'account', label: `account ${account}`, storageKey: null, isInstance: false, account };
    }
    case 'trustline': {
      const line = key.trustLine();
      const account = accountIdToString(line.accountId());
      const trustAsset = describeTrustLineAsset(line.asset());
      return {
        entryType: 'trustline',
        label: `trustline ${account} ${trustAsset}`,
        storageKey: null,
        isInstance: false,
        account,
        trustAsset,
      };
    }
    case 'contractData': {
      const data = key.contractData();
      const contractId = addr(data.contract());
      const scKey = data.key();
      const durability = data.durability().name === 'persistent' ? 'persistent' : 'temporary';
      const isInstance = scKey.switch().name === 'scvLedgerKeyContractInstance';
      const decoded = isInstance ? null : decodeScVal(scKey);
      return {
        entryType: isInstance ? 'contractInstance' : 'contractData',
        label: isInstance ? `contract instance ${contractId}` : `${contractId} ${keyLabel(decoded!.value)}`,
        contractId,
        durability,
        storageKey: decoded,
        isInstance,
      };
    }
    case 'contractCode':
      return {
        entryType: 'contractCode',
        label: `contract code ${key.contractCode().hash().toString('hex')}`,
        storageKey: null,
        isInstance: false,
      };
    default: {
      const name = key.switch().name;
      return { entryType: name, label: name, storageKey: null, isInstance: false };
    }
  }
}

function signerLabel(signerKey: xdr.SignerKey): string {
  try {
    return SignerKey.encodeSignerKey(signerKey);
  } catch {
    return signerKey.toXDR('base64');
  }
}

function describeEntry(entry: xdr.LedgerEntry): Record<string, JsonValue> {
  const data = entry.data();
  switch (data.switch().name) {
    case 'account': {
      const a = data.account();
      const thresholds = a.thresholds();
      return {
        balance: a.balance().toString(),
        seqNum: a.seqNum().toString(),
        numSubEntries: a.numSubEntries(),
        flags: a.flags(),
        homeDomain: a.homeDomain()?.toString() ?? null,
        inflationDest: a.inflationDest() ? accountIdToString(a.inflationDest()!) : null,
        thresholds: { master: thresholds[0] ?? 0, low: thresholds[1] ?? 0, medium: thresholds[2] ?? 0, high: thresholds[3] ?? 0 },
        signers: a
          .signers()
          .map((s) => ({ key: signerLabel(s.key()), weight: s.weight() }))
          .sort((x, y) => x.key.localeCompare(y.key)),
      };
    }
    case 'trustline': {
      const t = data.trustLine();
      return { balance: t.balance().toString(), limit: t.limit().toString(), flags: t.flags() };
    }
    case 'contractData': {
      const c = data.contractData();
      const val = c.val();
      if (val.switch().name === 'scvContractInstance') {
        const instance = val.instance();
        const executable = instance.executable();
        const out: Record<string, JsonValue> = {
          executable:
            executable.switch().name === 'contractExecutableWasm'
              ? `wasm:${executable.wasmHash().toString('hex')}`
              : 'stellarAsset',
        };
        // One field per storage key so a diff names exactly which key moved.
        for (const item of instance.storage() ?? []) {
          out[`storage.${keyLabel(decodeScVal(item.key()).value)}`] = boundedJson(decodeScVal(item.val()).value);
        }
        return out;
      }
      return { value: boundedJson(decodeScVal(val).value) };
    }
    case 'contractCode':
      return { hash: data.contractCode().hash().toString('hex'), codeBytes: data.contractCode().code().length };
    case 'ttl':
      return { liveUntilLedgerSeq: data.ttl().liveUntilLedgerSeq() };
    default:
      return { type: data.switch().name };
  }
}

function diffFields(before: Record<string, JsonValue>, after: Record<string, JsonValue>): FieldChange[] {
  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changes: FieldChange[] = [];
  for (const field of [...fields].sort()) {
    const b = before[field] ?? null;
    const a = after[field] ?? null;
    if (JSON.stringify(b) !== JSON.stringify(a)) changes.push({ field, before: b, after: a });
  }
  return changes;
}

// ---------------------------------------------------------------------------
// Balance extraction
// ---------------------------------------------------------------------------

/**
 * Token amount from a decoded contract value: Stellar Asset Contracts store
 * `{amount, authorized, clawback}` (balances) or `{amount, expiration_ledger}`
 * (allowances); other tokens store a bare integer.
 */
function amountFromJson(value: JsonValue): bigint | null {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return bigIntFromDecoded((value as Record<string, JsonValue>).amount ?? null);
  }
  return bigIntFromDecoded(value);
}

function amountFromBalanceValue(val: xdr.ScVal): bigint | null {
  return amountFromJson(decodeScVal(val).value);
}

interface RawChange {
  kind: ChangeKind;
  key: xdr.LedgerKey;
  before: xdr.LedgerEntry | null;
  after: xdr.LedgerEntry | null;
}

function toBalanceDelta(change: RawChange, info: KeyInfo, index: number): BalanceDelta | null {
  const entry = change.after ?? change.before;
  if (!entry) return null;
  const type = entry.data().switch().name;

  let kind: BalanceKind;
  let holder: string;
  let asset: string;
  let before: bigint;
  let after: bigint;

  if (type === 'account' && info.account) {
    kind = 'native';
    holder = info.account;
    asset = 'native';
    before = change.before ? BigInt(change.before.data().account().balance().toString()) : 0n;
    after = change.after ? BigInt(change.after.data().account().balance().toString()) : 0n;
  } else if (type === 'trustline' && info.account && info.trustAsset) {
    kind = 'trustline';
    holder = info.account;
    asset = info.trustAsset;
    before = change.before ? BigInt(change.before.data().trustLine().balance().toString()) : 0n;
    after = change.after ? BigInt(change.after.data().trustLine().balance().toString()) : 0n;
  } else if (type === 'contractData' && info.contractId && info.storageKey && keyHead(info.storageKey.value) === 'balance') {
    const holderArg = Array.isArray(info.storageKey.value) ? info.storageKey.value[1] : undefined;
    if (typeof holderArg !== 'string') return null;
    kind = 'contract-balance';
    holder = holderArg;
    asset = info.contractId;
    const beforeAmount = change.before ? amountFromBalanceValue(change.before.data().contractData().val()) : 0n;
    const afterAmount = change.after ? amountFromBalanceValue(change.after.data().contractData().val()) : 0n;
    if (beforeAmount === null || afterAmount === null) return null;
    before = beforeAmount;
    after = afterAmount;
  } else {
    return null;
  }

  const delta = after - before;
  if (delta === 0n) return null;
  return {
    kind,
    holder,
    asset,
    before: before.toString(),
    after: after.toString(),
    delta: delta.toString(),
    ...(kind === 'contract-balance' ? {} : { deltaFormatted: formatStroops(delta) }),
    stateChangeIndex: index,
  };
}

// ---------------------------------------------------------------------------
// Warnings
// ---------------------------------------------------------------------------

function walkAuth(nodes: readonly AuthTreeNode[], visit: (node: AuthTreeNode, entryIndex: number) => void, entryIndex: number) {
  for (const node of nodes) {
    visit(node, entryIndex);
    walkAuth(node.children, visit, entryIndex);
  }
}

/** Amount argument of an allowance-granting call, as a bigint, when present and numeric. */
function allowanceAmount(node: AuthTreeNode): bigint | null {
  if (node.functionName !== 'approve' && node.functionName !== 'increase_allowance') return null;
  const arg = node.args[2];
  return arg ? bigIntFromDecoded(arg.value) : null;
}

export interface WarningInput {
  views: readonly StateChangeView[];
  infos: readonly KeyInfo[];
  deltas: readonly BalanceDelta[];
  auth: AuthTreeParseResult | null;
  source: string;
  authorizers: ReadonlySet<string>;
  watch: ReadonlySet<string>;
  restore: RestorePreamble | null;
  fee: FeeBreakdown | null;
}

export function collectWarnings(input: WarningInput): PreflightWarning[] {
  const warnings: PreflightWarning[] = [];
  const seen = new Set<string>();
  const add = (warning: PreflightWarning) => {
    const id = `${warning.code}|${warning.ref ?? ''}`;
    if (!seen.has(id)) {
      seen.add(id);
      warnings.push(warning);
    }
  };

  input.views.forEach((view, i) => {
    const info = input.infos[i]!;
    const ref = `state:${view.index}`;

    if (view.entryType === 'account') {
      const control = view.changes.filter((c) => c.field === 'signers' || c.field === 'thresholds');
      if (control.length > 0 && view.kind === 'updated') {
        add({
          code: 'SIGNER_OR_THRESHOLD_CHANGE',
          severity: 'high',
          message: `Changes the ${control.map((c) => c.field).join(' and ')} of ${info.account}, altering who can control the account.`,
          ref,
        });
      }
    }

    if (view.entryType === 'contractInstance') {
      for (const change of view.changes) {
        if (change.field.startsWith('storage.') && ADMIN_KEY_LABELS.has(keyHead(change.field.slice('storage.'.length)))) {
          add({
            code: 'ADMIN_KEY_MUTATION',
            severity: 'high',
            message: `Changes the "${change.field.slice('storage.'.length)}" of contract ${view.contractId}.`,
            ref,
          });
        }
        if (change.field === 'executable') {
          add({
            code: 'CONTRACT_UPGRADE',
            severity: 'high',
            message: `Replaces the code of contract ${view.contractId} (${String(change.before)} → ${String(change.after)}).`,
            ref,
          });
        }
      }
    }

    if (view.entryType === 'contractData' && info.storageKey && keyHead(info.storageKey.value) === 'allowance' && view.after) {
      const amount = amountFromJson(view.after.value ?? null);
      if (amount !== null && amount >= UNLIMITED_ALLOWANCE_THRESHOLD) {
        add({
          code: 'UNLIMITED_ALLOWANCE',
          severity: 'high',
          message: `Sets an allowance of ${amount.toString()} on ${view.contractId}, effectively unlimited.`,
          ref,
        });
      }
    }
  });

  if (input.auth) {
    input.auth.entries.forEach((entry) => {
      walkAuth([entry.root], (node) => {
        const ref = `auth:${node.id}`;
        if (node.functionName === 'set_admin') {
          add({
            code: 'ADMIN_KEY_MUTATION',
            severity: 'high',
            message: `Authorizes set_admin on ${node.contractId}, handing administrative control to another address.`,
            ref,
          });
        }
        if (node.functionName === 'upgrade') {
          add({ code: 'CONTRACT_UPGRADE', severity: 'high', message: `Authorizes upgrade of ${node.contractId}.`, ref });
        }
        const amount = allowanceAmount(node);
        if (amount !== null && amount >= UNLIMITED_ALLOWANCE_THRESHOLD) {
          add({
            code: 'UNLIMITED_ALLOWANCE',
            severity: 'high',
            message: `Authorizes ${node.functionName} of ${amount.toString()} on ${node.contractId}, effectively unlimited.`,
            ref,
          });
        }
      }, entry.index);
    });
  }

  for (const delta of input.deltas) {
    if (BigInt(delta.delta) >= 0n) continue;
    const ref = `state:${delta.stateChangeIndex}`;
    const isClassicAccount = delta.holder.startsWith('G');
    if (isClassicAccount && delta.holder !== input.source && !input.authorizers.has(delta.holder)) {
      add({
        code: 'UNEXPECTED_ASSET_OUTFLOW',
        severity: 'high',
        message:
          `${delta.holder} loses ${delta.delta.slice(1)} of ${delta.asset} without having authorized this transaction ` +
          '(for example a clawback or an admin-forced burn).',
        ref,
      });
    }
    if (input.watch.has(delta.holder)) {
      add({
        code: 'WATCHED_ADDRESS_OUTFLOW',
        severity: 'medium',
        message: `Watched address ${delta.holder} sends out ${delta.delta.slice(1)} of ${delta.asset}.`,
        ref,
      });
    }
  }

  if (input.restore) {
    add({
      code: 'RESTORE_REQUIRED',
      severity: 'medium',
      message: `${input.restore.entries.length} archived ledger ${input.restore.entries.length === 1 ? 'entry' : 'entries'} must be restored first (extra fee ${input.restore.minResourceFeeXlm} XLM).`,
    });
  }
  if (input.fee && !input.fee.declaredFeeCoversEstimate) {
    add({
      code: 'FEE_BELOW_ESTIMATE',
      severity: 'medium',
      message: `Declared fee ${input.fee.declaredFeeStroops} stroops is below the estimated ${input.fee.estimatedTotalFeeStroops}; the transaction would fail.`,
    });
  }
  return warnings;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

const SOROBAN_OPERATIONS = new Set(['invokeHostFunction', 'extendFootprintTtl', 'restoreFootprint']);

function parseEnvelope(base64: string, networkPassphrase: string): Transaction {
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(base64, networkPassphrase);
  } catch {
    throw new PreflightInputError('INVALID_XDR', 'xdr is not a valid base64 TransactionEnvelope');
  }
  const tx = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
  if (tx.operations.length !== 1) {
    throw new PreflightInputError(
      'MULTIPLE_OPERATIONS',
      `A Soroban transaction carries exactly one operation; this one has ${tx.operations.length}.`,
    );
  }
  if (!SOROBAN_OPERATIONS.has(tx.operations[0]!.type)) {
    throw new PreflightInputError('NOT_SOROBAN', `Operation "${tx.operations[0]!.type}" is not a Soroban operation.`);
  }
  return tx;
}

function describeOperation(tx: Transaction): PreflightReport['operation'] {
  const op = tx.operations[0]! as unknown as { type: string; func?: xdr.HostFunction };
  if (op.type !== 'invokeHostFunction' || !op.func) return { type: op.type };
  if (op.func.switch().name !== 'hostFunctionTypeInvokeContract') {
    return { type: 'invokeHostFunction', functionName: op.func.switch().name.replace(/^hostFunctionType/, '') };
  }
  const call = op.func.invokeContract();
  return {
    type: 'invokeHostFunction',
    contractId: addr(call.contractAddress()),
    functionName: call.functionName().toString(),
    args: call.args().map(decodeScVal),
  };
}

function resourceUsage(data: xdr.SorobanTransactionData): ResourceUsage {
  const resources = data.resources();
  const footprint = resources.footprint();
  return {
    instructions: resources.instructions(),
    readBytes: resources.readBytes(),
    writeBytes: resources.writeBytes(),
    readOnlyEntries: footprint.readOnly().length,
    readWriteEntries: footprint.readWrite().length,
  };
}

function describeEvents(events: readonly xdr.DiagnosticEvent[]): { events: EmittedEvent[]; truncated: number } {
  const contractEvents: EmittedEvent[] = [];
  for (const diagnostic of events) {
    const event = diagnostic.event();
    if (event.type().name !== 'contract') continue;
    const body = event.body().v0();
    const contractId = event.contractId();
    contractEvents.push({
      contractId: contractId ? StrKey.encodeContract(contractId as unknown as Buffer) : null,
      topics: body.topics().map(decodeScVal),
      data: decodeScVal(body.data()),
      inSuccessfulContractCall: diagnostic.inSuccessfulContractCall(),
    });
  }
  const kept = contractEvents.slice(0, PREFLIGHT_LIMITS.maxEvents);
  return { events: kept, truncated: contractEvents.length - kept.length };
}

function isErrorResponse(sim: rpc.Api.SimulateTransactionResponse): sim is rpc.Api.SimulateTransactionErrorResponse {
  return 'error' in sim && typeof (sim as { error?: unknown }).error === 'string';
}

export class SorobanPreflightService {
  private readonly simulate: SimulateFn;
  private readonly passphrase: string;

  constructor(options: PreflightServiceOptions = {}) {
    this.passphrase = options.networkPassphrase ?? stellarNetwork.networkPassphrase;
    this.simulate =
      options.simulate ??
      (async (tx) => {
        // Loaded lazily so the pure decoding code and its tests never need Prisma/env.
        const { sorobanServer } = await import('../../lib/soroban');
        return sorobanServer.simulateTransaction(tx);
      });
  }

  async preflight(request: PreflightRequest): Promise<PreflightReport> {
    const watchList = request.watchAddresses ?? [];
    if (watchList.length > PREFLIGHT_LIMITS.maxWatchedAddresses) {
      throw new PreflightInputError('INVALID_XDR', `At most ${PREFLIGHT_LIMITS.maxWatchedAddresses} watch addresses are allowed.`);
    }
    const tx = parseEnvelope(request.xdr, this.passphrase);
    const operation = describeOperation(tx);
    const base = { network: stellarNetwork.profile, source: tx.source, operation };

    const sim = await this.simulate(tx);

    if (isErrorResponse(sim)) {
      const events = describeEvents(sim.events ?? []);
      const report: PreflightReport = {
        ...base,
        status: 'failed',
        latestLedger: sim.latestLedger ?? null,
        error: sim.error,
        fee: null,
        resources: null,
        restorePreamble: null,
        stateChanges: [],
        stateChangesTruncated: 0,
        balanceDeltas: [],
        authorization: null,
        events: events.events,
        eventsTruncated: events.truncated,
        warnings: [],
        summary: `Simulation failed: ${sim.error}`,
      };
      return report;
    }

    const success = sim as rpc.Api.SimulateTransactionSuccessResponse;
    const restore = 'restorePreamble' in sim && (sim as rpc.Api.SimulateTransactionRestoreResponse).restorePreamble
      ? (sim as rpc.Api.SimulateTransactionRestoreResponse).restorePreamble
      : null;

    // State changes. `type` from the RPC is ignored: before/after presence is unambiguous.
    const raw: RawChange[] = (success.stateChanges ?? []).map((c) => ({
      kind: c.before === null ? 'created' : c.after === null ? 'deleted' : 'updated',
      key: c.key,
      before: c.before,
      after: c.after,
    }));
    const infos = raw.map((c) => describeLedgerKey(c.key));
    const allViews: StateChangeView[] = raw.map((c, index) => {
      const info = infos[index]!;
      const before = c.before ? describeEntry(c.before) : null;
      const after = c.after ? describeEntry(c.after) : null;
      return {
        index,
        kind: c.kind,
        entryType: info.entryType,
        label: info.label,
        ...(info.contractId ? { contractId: info.contractId } : {}),
        ...(info.durability ? { durability: info.durability } : {}),
        key: info.storageKey ? info.storageKey.value : info.label,
        before,
        after,
        changes: before && after ? diffFields(before, after) : [],
      };
    });
    const views = allViews.slice(0, PREFLIGHT_LIMITS.maxStateChanges);
    const balanceDeltas = raw
      .map((c, i) => toBalanceDelta(c, infos[i]!, i))
      .filter((d): d is BalanceDelta => d !== null);

    // Fees and resources.
    const resourceFee = BigInt(success.minResourceFee ?? '0');
    const inclusion = BigInt(BASE_FEE) * BigInt(tx.operations.length);
    const total = inclusion + resourceFee;
    const declared = BigInt(tx.fee);
    const fee: FeeBreakdown = {
      inclusionFeeStroops: inclusion.toString(),
      resourceFeeStroops: resourceFee.toString(),
      estimatedTotalFeeStroops: total.toString(),
      estimatedTotalFeeXlm: formatStroops(total),
      declaredFeeStroops: declared.toString(),
      declaredFeeCoversEstimate: declared >= total,
    };
    const resources = success.transactionData ? resourceUsage(success.transactionData.build()) : null;

    const restorePreamble: RestorePreamble | null = restore
      ? {
          minResourceFeeStroops: String(restore.minResourceFee),
          minResourceFeeXlm: formatStroops(BigInt(restore.minResourceFee)),
          entries: restore.transactionData
            .build()
            .resources()
            .footprint()
            .readWrite()
            .map((key) => {
              const info = describeLedgerKey(key);
              return { entryType: info.entryType, label: info.label };
            }),
        }
      : null;

    // Authorization tree, reusing the #1120 parser.
    let authorization: AuthTreeParseResult | null = null;
    const authEntries = success.result?.auth ?? [];
    if (authEntries.length > 0) {
      try {
        authorization = parseAuthTree(authEntries, { kind: 'authEntry' });
      } catch (error) {
        if (!(error instanceof AuthTreeParseError)) throw error;
      }
    }
    const authorizers = new Set<string>();
    for (const entry of authorization?.entries ?? []) {
      if (entry.credentials.type === 'address') authorizers.add(entry.credentials.address);
    }

    const emitted = describeEvents(success.events ?? []);
    const warnings = collectWarnings({
      views,
      infos: infos.slice(0, views.length),
      deltas: balanceDeltas,
      auth: authorization,
      source: tx.source,
      authorizers,
      watch: new Set(watchList),
      restore: restorePreamble,
      fee,
    });

    const status = restorePreamble ? 'restore-required' : 'success';
    const target = operation.functionName
      ? `${operation.functionName}${operation.contractId ? ` on ${operation.contractId}` : ''}`
      : operation.type;
    const high = warnings.filter((w) => w.severity === 'high').length;

    return {
      ...base,
      status,
      latestLedger: success.latestLedger ?? null,
      fee,
      resources,
      restorePreamble,
      stateChanges: views,
      stateChangesTruncated: allViews.length - views.length,
      balanceDeltas,
      authorization,
      events: emitted.events,
      eventsTruncated: emitted.truncated,
      warnings,
      summary:
        `${target}: ${allViews.length} ledger ${allViews.length === 1 ? 'entry' : 'entries'} modified, ` +
        `estimated fee ${fee.estimatedTotalFeeXlm} XLM, ` +
        `${warnings.length === 0 ? 'no warnings' : `${warnings.length} warning${warnings.length === 1 ? '' : 's'} (${high} high)`}.`,
    };
  }
}
