import type { DecodedScVal, JsonValue } from './auth-tree-parser';

/**
 * MulticallBundleAnalyzer (#1030).
 *
 * DeFi routers and batch dispatchers pack several sub-actions (approve, swap, deposit,
 * stake) into one `InvokeHostFunction` call. Watchers that only see the router address
 * miss what the bundle actually did. This module:
 *
 * 1. unpacks a router multicall argument into an ordered list of steps
 *    (target contract, function symbol, arguments);
 * 2. builds a net per-asset balance delta for one account from SEP-41 token events,
 *    and lists anything it could not measure instead of guessing a number;
 * 3. matches monitored contracts that were invoked as an inner step of a router.
 *
 * Inputs are decoded ScVal values (see `decodeScVal` in `auth-tree-parser.ts`) and
 * decoded contract events, so the analyzer is pure and needs no network access.
 */

export const MULTICALL_FUNCTIONS: ReadonlySet<string> = new Set([
  'multicall',
  'batch',
  'batch_execute',
  'aggregate',
  'execute_batch',
]);

const CONTRACT_ID_PATTERN = /^C[A-Z2-7]{55}$/;

export interface MulticallStep {
  /** Zero-based position of the step inside the bundle. */
  index: number;
  targetContractId: string;
  functionName: string;
  /** Step arguments as decoded JSON values, in the order the router receives them. */
  args: JsonValue[];
}

export interface MulticallUnpackError {
  index: number;
  reason: string;
}

export interface MulticallUnpackResult {
  routerContractId: string;
  isMulticall: boolean;
  steps: MulticallStep[];
  /** Steps that were present but could not be decoded; they are never guessed at. */
  errors: MulticallUnpackError[];
}

export interface MulticallInvocationInput {
  contractId: string;
  functionName: string;
  args: DecodedScVal[];
}

export interface UnpackOptions {
  multicallFunctions?: ReadonlySet<string>;
}

function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}


/** Accepts `[contract, function, args]` tuples or `{ contract, function, args }` maps. */
function parseStep(item: JsonValue): { contractId: unknown; functionName: unknown; args: JsonValue } | null {
  if (Array.isArray(item) && item.length === 3) {
    return { contractId: item[0], functionName: item[1], args: item[2] };
  }
  if (isRecord(item)) {
    const contractId = item.contract ?? item.contractId ?? item.target;
    const functionName = item.function ?? item.functionName ?? item.fn;
    return { contractId, functionName, args: item.args ?? [] };
  }
  return null;
}

/**
 * Unpacks a router invocation. A non-multicall function returns `isMulticall: false` and no
 * steps, so callers can pass every router invocation through the same path.
 */
export function unpackMulticall(
  invocation: MulticallInvocationInput,
  options: UnpackOptions = {},
): MulticallUnpackResult {
  const multicallFunctions = options.multicallFunctions ?? MULTICALL_FUNCTIONS;
  const base = { routerContractId: invocation.contractId, steps: [] as MulticallStep[], errors: [] as MulticallUnpackError[] };
  if (!multicallFunctions.has(invocation.functionName)) return { ...base, isMulticall: false };

  // The bundle is the first argument, a vector of step items.
  const bundle = invocation.args[0]?.value;
  if (!Array.isArray(bundle)) {
    return {
      ...base,
      isMulticall: true,
      errors: [{ index: -1, reason: 'bundle argument is not a vector of steps' }],
    };
  }

  const steps: MulticallStep[] = [];
  const errors: MulticallUnpackError[] = [];
  bundle.forEach((item, index) => {
    const parsed = parseStep(item);
    if (!parsed) {
      errors.push({ index, reason: 'step is neither a [contract, function, args] tuple nor a map' });
      return;
    }
    if (typeof parsed.contractId !== 'string' || !CONTRACT_ID_PATTERN.test(parsed.contractId)) {
      errors.push({ index, reason: 'step target is not a C... contract address' });
      return;
    }
    if (typeof parsed.functionName !== 'string' || parsed.functionName.length === 0) {
      errors.push({ index, reason: 'step function symbol is missing' });
      return;
    }
    if (!Array.isArray(parsed.args)) {
      errors.push({ index, reason: 'step arguments are not a vector' });
      return;
    }
    steps.push({
      index: steps.length,
      targetContractId: parsed.contractId,
      functionName: parsed.functionName,
      args: parsed.args,
    });
  });

  return { ...base, isMulticall: true, steps, errors };
}

// ── Balance deltas ──────────────────────────────────────────────────────────

/** A decoded contract event as delivered by the RPC (topics and data already decoded to JSON). */
export interface DecodedContractEvent {
  /** Token (asset) contract that emitted the event. */
  contractId: string;
  topics: JsonValue[];
  data: JsonValue;
}

export interface AssetBalanceDelta {
  assetContractId: string;
  /** Net change for the tracked account, in stroops-like base units, as a decimal string. */
  netDelta: string;
  transfersIn: number;
  transfersOut: number;
}

export interface IndeterminateDelta {
  assetContractId: string;
  eventIndex: number;
  reason: string;
}

export interface BalanceDeltaTable {
  account: string;
  deltas: AssetBalanceDelta[];
  /** Events that touched the account but whose effect could not be measured. */
  indeterminate: IndeterminateDelta[];
  /** False whenever `indeterminate` is non-empty; callers must not treat the table as exact then. */
  complete: boolean;
}

function parseAmount(value: JsonValue): bigint | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  return null;
}

/**
 * Builds the net balance delta for `account` across every token event emitted during the bundle.
 * Recognised SEP-41 shapes: `transfer(from, to, amount)`, `mint(to, amount)`, `burn(from, amount)`.
 * Any other event is ignored; a recognised event whose amount cannot be parsed is reported as
 * indeterminate rather than counted as zero.
 */
export function computeBalanceDeltas(account: string, events: readonly DecodedContractEvent[]): BalanceDeltaTable {
  const byAsset = new Map<string, { net: bigint; transfersIn: number; transfersOut: number }>();
  const indeterminate: IndeterminateDelta[] = [];

  const bump = (asset: string): { net: bigint; transfersIn: number; transfersOut: number } => {
    let row = byAsset.get(asset);
    if (!row) {
      row = { net: 0n, transfersIn: 0, transfersOut: 0 };
      byAsset.set(asset, row);
    }
    return row;
  };

  events.forEach((event, eventIndex) => {
    const [name, ...rest] = event.topics;
    if (typeof name !== 'string') return;
    const topicAddresses = rest.filter((v): v is string => typeof v === 'string');
    const amount = name === 'transfer' || name === 'mint' || name === 'burn' ? parseAmount(event.data) : null;

    if (name === 'transfer') {
      const [from, to] = topicAddresses;
      if (!from || !to) {
        indeterminate.push({ assetContractId: event.contractId, eventIndex, reason: 'transfer event without from/to' });
        return;
      }
      if (amount === null) {
        if (from === account || to === account) {
          indeterminate.push({ assetContractId: event.contractId, eventIndex, reason: 'transfer amount is not an integer' });
        }
        return;
      }
      if (from === account) {
        const row = bump(event.contractId);
        row.net -= amount;
        row.transfersOut += 1;
      }
      if (to === account) {
        const row = bump(event.contractId);
        row.net += amount;
        row.transfersIn += 1;
      }
      return;
    }

    if (name === 'mint' || name === 'burn') {
      const [holder] = topicAddresses;
      if (holder !== account) return;
      if (amount === null) {
        indeterminate.push({ assetContractId: event.contractId, eventIndex, reason: `${name} amount is not an integer` });
        return;
      }
      const row = bump(event.contractId);
      if (name === 'mint') {
        row.net += amount;
        row.transfersIn += 1;
      } else {
        row.net -= amount;
        row.transfersOut += 1;
      }
    }
  });

  const deltas: AssetBalanceDelta[] = [...byAsset.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([assetContractId, row]) => ({
      assetContractId,
      netDelta: row.net.toString(),
      transfersIn: row.transfersIn,
      transfersOut: row.transfersOut,
    }));

  return { account, deltas, indeterminate, complete: indeterminate.length === 0 };
}

// ── Alert matching ──────────────────────────────────────────────────────────

export interface InnerStepMatch {
  stepIndex: number;
  routerContractId: string;
  monitoredContractId: string;
  functionName: string;
}

/**
 * Matches monitored contracts that were invoked as an inner step of an external router
 * multicall. A step that targets the router itself is not an inner step and is not matched.
 */
export function matchMonitoredInnerSteps(
  unpacked: MulticallUnpackResult,
  monitoredContractIds: ReadonlySet<string>,
): InnerStepMatch[] {
  if (!unpacked.isMulticall) return [];
  return unpacked.steps
    .filter((step) => step.targetContractId !== unpacked.routerContractId && monitoredContractIds.has(step.targetContractId))
    .map((step) => ({
      stepIndex: step.index,
      routerContractId: unpacked.routerContractId,
      monitoredContractId: step.targetContractId,
      functionName: step.functionName,
    }));
}
