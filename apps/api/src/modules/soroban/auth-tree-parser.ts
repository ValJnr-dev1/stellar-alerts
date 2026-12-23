import { Address, StrKey, scValToNative, xdr } from 'stellar-sdk';

/**
 * Soroban authorization tree parser (#1120).
 *
 * A `SorobanAuthorizationEntry` pairs one set of credentials (the transaction
 * source account, or an explicit G.../C... address with nonce, expiration and
 * signature) with a tree of `SorobanAuthorizedInvocation`s: the root call the
 * signer approved plus every nested cross-contract call it approved on their
 * behalf. This module turns those recursive XDR structures into a flat-to-read
 * JSON tree so reviewers can see who authorized which nested call with which
 * arguments, and which of those calls move funds or change control.
 *
 * Input can be a single entry, a list of entries (e.g. `simulateTransaction`'s
 * `result.auth`), or a whole transaction envelope whose `invokeHostFunction`
 * operations carry the entries. Traversal is bounded by depth and node count
 * so a hostile tree cannot exhaust the stack or the response size.
 */

/** Maximum invocation depth expanded. The root is depth 0, so at most 16 levels are returned. */
export const AUTH_TREE_MAX_DEPTH = 16;
/** Maximum invocation nodes returned across all entries of one parse. */
export const AUTH_TREE_MAX_NODES = 1000;
/** Maximum authorization entries accepted in one parse. */
export const AUTH_TREE_MAX_ENTRIES = 100;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface DecodedScVal {
  /** ScVal arm without the `scv` prefix, e.g. `i128`, `address`, `vec`. */
  type: string;
  value: JsonValue;
}

export type RiskLevel = 'high';

export interface InvocationRisk {
  level: RiskLevel;
  reason: string;
}

/** Functions whose authorization moves funds or changes control of a contract. */
export const HIGH_RISK_FUNCTIONS: Readonly<Record<string, string>> = {
  approve: 'Grants a spender an allowance over the signer’s tokens.',
  transfer: 'Moves tokens out of the signer’s balance.',
  transfer_from: 'Spends tokens from an allowance the signer granted.',
  upgrade: 'Replaces the contract’s WASM code.',
  set_admin: 'Hands administrative control of the contract to another address.',
};

export type AuthorizedFunctionKind = 'contractFn' | 'createContract' | 'createContractV2';

export interface CreateContractDetails {
  executable: { type: 'wasm'; wasmHash: string } | { type: 'stellarAsset' };
  preimage:
    | { type: 'address'; address: string; salt: string }
    | { type: 'asset'; asset: string };
  /** Constructor arguments; only present for `createContractV2`. */
  constructorArgs?: DecodedScVal[];
}

export interface AuthTreeNode {
  /** Dot-separated position, e.g. `0.2.1` = entry 0, root's third child, its second child. */
  id: string;
  depth: number;
  kind: AuthorizedFunctionKind;
  /** Called contract (C...) for `contractFn`; null for contract creation. */
  contractId: string | null;
  functionName: string | null;
  args: DecodedScVal[];
  createContract?: CreateContractDetails;
  risk: InvocationRisk | null;
  children: AuthTreeNode[];
  /** Sub-invocations present in the XDR but not expanded (depth or node limit). */
  truncatedChildren: number;
}

export interface SignatureSummary {
  present: boolean;
  /** ScVal arm of the signature, e.g. `vec` for classic account signatures. */
  type: string;
  /** Number of signatures when the value is a vector of signatures. */
  count?: number;
  /** Ed25519 public keys (G...) found in `{ public_key, signature }` maps. */
  publicKeys?: string[];
}

export type AuthCredentials =
  | { type: 'sourceAccount' }
  | {
      type: 'address';
      address: string;
      addressType: 'account' | 'contract';
      nonce: string;
      signatureExpirationLedger: number;
      signature: SignatureSummary;
    };

export interface ParsedAuthEntry {
  index: number;
  /** Operation index inside the envelope, when parsed from a transaction. */
  operationIndex?: number;
  credentials: AuthCredentials;
  root: AuthTreeNode;
  nodeCount: number;
  maxDepth: number;
  highRiskCount: number;
  truncated: boolean;
}

export interface AuthTreeParseResult {
  source: 'envelope' | 'authEntries';
  entries: ParsedAuthEntry[];
  totalNodes: number;
  highRiskCount: number;
  truncated: boolean;
  limits: { maxDepth: number; maxNodes: number };
}

export class AuthTreeParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthTreeParseError';
  }
}

export type AuthTreeInputKind = 'auto' | 'envelope' | 'authEntry';

export type AuthTreeInput =
  | string
  | readonly string[]
  | xdr.SorobanAuthorizationEntry
  | readonly xdr.SorobanAuthorizationEntry[]
  | xdr.TransactionEnvelope;

export interface AuthTreeParseOptions {
  /** How to interpret base64 strings. `auto` tries an envelope first, then an auth entry. */
  kind?: AuthTreeInputKind;
  maxDepth?: number;
  maxNodes?: number;
}

// ── ScVal → JSON ────────────────────────────────────────────────────────────

function toJson(value: unknown, depth = 0): JsonValue {
  if (depth > 64) return '[nested too deep]';
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex');
  if (value instanceof Address) return value.toString();
  if (Array.isArray(value)) return value.map((item) => toJson(item, depth + 1));
  if (value instanceof Map) {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of value) out[String(toJson(k, depth + 1))] = toJson(v, depth + 1);
    return out;
  }
  if (typeof value === 'object') {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) out[k] = toJson(v, depth + 1);
    return out;
  }
  return String(value);
}

/** Decodes an ScVal into JSON-safe form: bigints become strings, bytes hex, addresses strkeys. */
export function decodeScVal(value: xdr.ScVal): DecodedScVal {
  const type = value.switch().name.replace(/^scv/, '');
  const normalizedType = type.charAt(0).toLowerCase() + type.slice(1);
  try {
    return { type: normalizedType, value: toJson(scValToNative(value)) };
  } catch {
    // Values the SDK cannot convert (e.g. contract instances) fall back to raw XDR.
    return { type: normalizedType, value: value.toXDR('base64') };
  }
}

// ── Credentials ─────────────────────────────────────────────────────────────

function addressToString(address: xdr.ScAddress): { address: string; addressType: 'account' | 'contract' } {
  const encoded = Address.fromScAddress(address).toString();
  return { address: encoded, addressType: encoded.startsWith('C') ? 'contract' : 'account' };
}

function summarizeSignature(signature: xdr.ScVal): SignatureSummary {
  const decoded = decodeScVal(signature);
  if (signature.switch().name === 'scvVoid') return { present: false, type: decoded.type };

  const summary: SignatureSummary = { present: true, type: decoded.type };
  if (signature.switch().name === 'scvVec') {
    const items = signature.vec() ?? [];
    summary.count = items.length;
    const keys: string[] = [];
    for (const item of items) {
      if (item.switch().name !== 'scvMap') continue;
      for (const field of item.map() ?? []) {
        if (field.key().switch().name !== 'scvSymbol' || field.key().sym().toString() !== 'public_key') continue;
        if (field.val().switch().name !== 'scvBytes') continue;
        const raw = field.val().bytes();
        if (raw.length === 32) keys.push(StrKey.encodeEd25519PublicKey(raw));
      }
    }
    if (keys.length > 0) summary.publicKeys = keys;
  }
  return summary;
}

export function decodeCredentials(credentials: xdr.SorobanCredentials): AuthCredentials {
  if (credentials.switch().name === 'sorobanCredentialsSourceAccount') return { type: 'sourceAccount' };
  const creds = credentials.address();
  return {
    type: 'address',
    ...addressToString(creds.address()),
    nonce: creds.nonce().toString(),
    signatureExpirationLedger: creds.signatureExpirationLedger(),
    signature: summarizeSignature(creds.signature()),
  };
}

// ── Invocation tree ─────────────────────────────────────────────────────────

function decodeCreateContract(
  args: xdr.CreateContractArgs | xdr.CreateContractArgsV2,
  constructorArgs?: xdr.ScVal[],
): CreateContractDetails {
  const executable = args.executable();
  const preimage = args.contractIdPreimage();
  const details: CreateContractDetails = {
    executable:
      executable.switch().name === 'contractExecutableWasm'
        ? { type: 'wasm', wasmHash: executable.wasmHash().toString('hex') }
        : { type: 'stellarAsset' },
    preimage:
      preimage.switch().name === 'contractIdPreimageFromAddress'
        ? {
            type: 'address',
            address: addressToString(preimage.fromAddress().address()).address,
            salt: preimage.fromAddress().salt().toString('hex'),
          }
        : { type: 'asset', asset: describeAsset(preimage.fromAsset()) },
  };
  if (constructorArgs) details.constructorArgs = constructorArgs.map(decodeScVal);
  return details;
}

function describeAsset(asset: xdr.Asset): string {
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
    default:
      return asset.switch().name;
  }
}

export function classifyRisk(functionName: string | null): InvocationRisk | null {
  if (!functionName) return null;
  const reason = HIGH_RISK_FUNCTIONS[functionName];
  return reason ? { level: 'high', reason } : null;
}

function decodeFunction(fn: xdr.SorobanAuthorizedFunction): Pick<
  AuthTreeNode,
  'kind' | 'contractId' | 'functionName' | 'args' | 'createContract'
> {
  switch (fn.switch().name) {
    case 'sorobanAuthorizedFunctionTypeContractFn': {
      const call = fn.contractFn();
      return {
        kind: 'contractFn',
        contractId: addressToString(call.contractAddress()).address,
        functionName: call.functionName().toString(),
        args: call.args().map(decodeScVal),
      };
    }
    case 'sorobanAuthorizedFunctionTypeCreateContractHostFn':
      return {
        kind: 'createContract',
        contractId: null,
        functionName: null,
        args: [],
        createContract: decodeCreateContract(fn.createContractHostFn()),
      };
    case 'sorobanAuthorizedFunctionTypeCreateContractV2HostFn': {
      const v2 = fn.createContractV2HostFn();
      return {
        kind: 'createContractV2',
        contractId: null,
        functionName: null,
        args: [],
        createContract: decodeCreateContract(v2, v2.constructorArgs()),
      };
    }
    default:
      throw new AuthTreeParseError(`Unsupported authorized function type: ${fn.switch().name}`);
  }
}

interface WalkState {
  remainingNodes: number;
  maxDepth: number;
  nodeCount: number;
  deepest: number;
  highRisk: number;
  truncated: boolean;
}

/**
 * Builds one node and its children. Recursion is bounded by `maxDepth`, which
 * is itself capped at AUTH_TREE_MAX_DEPTH, so the JS stack stays shallow no
 * matter how deep the XDR is.
 */
function walk(invocation: xdr.SorobanAuthorizedInvocation, id: string, depth: number, state: WalkState): AuthTreeNode {
  state.remainingNodes -= 1;
  state.nodeCount += 1;
  state.deepest = Math.max(state.deepest, depth);

  const decoded = decodeFunction(invocation.function());
  const risk = decoded.kind === 'contractFn' ? classifyRisk(decoded.functionName) : null;
  if (risk) state.highRisk += 1;

  const node: AuthTreeNode = { id, depth, ...decoded, risk, children: [], truncatedChildren: 0 };
  const subs = invocation.subInvocations();
  for (let i = 0; i < subs.length; i += 1) {
    if (depth + 1 >= state.maxDepth || state.remainingNodes <= 0) {
      node.truncatedChildren = subs.length - i;
      state.truncated = true;
      break;
    }
    node.children.push(walk(subs[i], `${id}.${i}`, depth + 1, state));
  }
  return node;
}

export function parseAuthEntry(
  entry: xdr.SorobanAuthorizationEntry,
  index: number,
  options: { maxDepth?: number; remainingNodes?: number; operationIndex?: number } = {},
): ParsedAuthEntry {
  const state: WalkState = {
    remainingNodes: Math.max(1, options.remainingNodes ?? AUTH_TREE_MAX_NODES),
    maxDepth: clampDepth(options.maxDepth),
    nodeCount: 0,
    deepest: 0,
    highRisk: 0,
    truncated: false,
  };
  const root = walk(entry.rootInvocation(), String(index), 0, state);
  const parsed: ParsedAuthEntry = {
    index,
    credentials: decodeCredentials(entry.credentials()),
    root,
    nodeCount: state.nodeCount,
    maxDepth: state.deepest,
    highRiskCount: state.highRisk,
    truncated: state.truncated,
  };
  if (options.operationIndex !== undefined) parsed.operationIndex = options.operationIndex;
  return parsed;
}

function clampDepth(depth: number | undefined): number {
  if (depth === undefined || !Number.isFinite(depth)) return AUTH_TREE_MAX_DEPTH;
  return Math.min(AUTH_TREE_MAX_DEPTH, Math.max(1, Math.floor(depth)));
}

// ── Input decoding ──────────────────────────────────────────────────────────

interface LocatedEntry {
  entry: xdr.SorobanAuthorizationEntry;
  operationIndex?: number;
}

/** Auth entries of every `invokeHostFunction` operation, unwrapping fee-bump envelopes. */
export function extractAuthEntriesFromEnvelope(envelope: xdr.TransactionEnvelope): LocatedEntry[] {
  let operations: xdr.Operation[];
  switch (envelope.switch().name) {
    case 'envelopeTypeTx':
      operations = envelope.v1().tx().operations();
      break;
    case 'envelopeTypeTxFeeBump':
      operations = envelope.feeBump().tx().innerTx().v1().tx().operations();
      break;
    default:
      // v0 envelopes predate Soroban and cannot carry host functions.
      operations = [];
  }
  const out: LocatedEntry[] = [];
  operations.forEach((op, operationIndex) => {
    const body = op.body();
    if (body.switch().name !== 'invokeHostFunction') return;
    for (const entry of body.invokeHostFunctionOp().auth()) out.push({ entry, operationIndex });
  });
  return out;
}

function decodeBase64(input: string, kind: AuthTreeInputKind): { source: AuthTreeParseResult['source']; entries: LocatedEntry[] } {
  const text = input.trim();
  if (!text || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    throw new AuthTreeParseError('Input is not valid base64 XDR');
  }
  if (kind !== 'authEntry') {
    try {
      const envelope = xdr.TransactionEnvelope.fromXDR(text, 'base64');
      return { source: 'envelope', entries: extractAuthEntriesFromEnvelope(envelope) };
    } catch (err) {
      if (kind === 'envelope') throw new AuthTreeParseError(`Invalid TransactionEnvelope XDR: ${errorMessage(err)}`);
    }
  }
  try {
    return { source: 'authEntries', entries: [{ entry: xdr.SorobanAuthorizationEntry.fromXDR(text, 'base64') }] };
  } catch (err) {
    throw new AuthTreeParseError(
      kind === 'authEntry'
        ? `Invalid SorobanAuthorizationEntry XDR: ${errorMessage(err)}`
        : 'Input is neither a TransactionEnvelope nor a SorobanAuthorizationEntry',
    );
  }
}

function errorMessage(err: unknown): string {
  // Stack exhaustion from absurdly nested XDR surfaces as a RangeError; report it as malformed input.
  return err instanceof Error ? err.message : String(err);
}

function isEnvelope(value: unknown): value is xdr.TransactionEnvelope {
  return value instanceof xdr.TransactionEnvelope;
}

function locate(input: AuthTreeInput, kind: AuthTreeInputKind): { source: AuthTreeParseResult['source']; entries: LocatedEntry[] } {
  if (typeof input === 'string') return decodeBase64(input, kind);
  if (isEnvelope(input)) return { source: 'envelope', entries: extractAuthEntriesFromEnvelope(input) };
  if (input instanceof xdr.SorobanAuthorizationEntry) return { source: 'authEntries', entries: [{ entry: input }] };

  const entries: LocatedEntry[] = [];
  for (const item of input) {
    if (typeof item === 'string') {
      entries.push(...decodeBase64(item, kind === 'auto' ? 'authEntry' : kind).entries);
    } else {
      entries.push({ entry: item });
    }
  }
  return { source: 'authEntries', entries };
}

/**
 * Parses authorization trees from base64 XDR (envelope or auth entry), a list
 * of base64 auth entries, or already-decoded XDR objects. Throws
 * AuthTreeParseError on malformed input.
 */
export function parseAuthTree(input: AuthTreeInput, options: AuthTreeParseOptions = {}): AuthTreeParseResult {
  const maxNodes = Math.max(1, Math.min(AUTH_TREE_MAX_NODES, Math.floor(options.maxNodes ?? AUTH_TREE_MAX_NODES)));
  const maxDepth = clampDepth(options.maxDepth);

  let located: ReturnType<typeof locate>;
  try {
    located = locate(input, options.kind ?? 'auto');
  } catch (err) {
    if (err instanceof AuthTreeParseError) throw err;
    throw new AuthTreeParseError(`Malformed XDR: ${errorMessage(err)}`);
  }
  if (located.entries.length > AUTH_TREE_MAX_ENTRIES) {
    throw new AuthTreeParseError(`Too many authorization entries (max ${AUTH_TREE_MAX_ENTRIES})`);
  }

  const entries: ParsedAuthEntry[] = [];
  let remaining = maxNodes;
  let truncated = false;
  for (let i = 0; i < located.entries.length; i += 1) {
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const { entry, operationIndex } = located.entries[i];
    let parsed: ParsedAuthEntry;
    try {
      parsed = parseAuthEntry(entry, i, { maxDepth, remainingNodes: remaining, operationIndex });
    } catch (err) {
      if (err instanceof AuthTreeParseError) throw err;
      throw new AuthTreeParseError(`Malformed authorization entry ${i}: ${errorMessage(err)}`);
    }
    remaining -= parsed.nodeCount;
    truncated = truncated || parsed.truncated;
    entries.push(parsed);
  }

  return {
    source: located.source,
    entries,
    totalNodes: entries.reduce((n, e) => n + e.nodeCount, 0),
    highRiskCount: entries.reduce((n, e) => n + e.highRiskCount, 0),
    truncated,
    limits: { maxDepth, maxNodes },
  };
}
