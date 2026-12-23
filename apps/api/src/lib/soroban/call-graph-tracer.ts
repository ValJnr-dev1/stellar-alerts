import { Address, scValToNative, xdr } from "stellar-sdk";

/**
 * Soroban cross-contract invocation call graph tracer (#725).
 *
 * `auth-tree-parser.ts` reconstructs what a transaction's signers *approved*
 * (the `SorobanAuthorizedInvocation` tree). This module reconstructs what the
 * host *actually executed*, from the `DiagnosticEvent`s Stellar Core emits
 * during a Soroban invocation. The host emits a `["fn_call", contractId,
 * functionName]` diagnostic event (data: the call's argument vector) when it
 * enters a contract function, and a matching `["fn_return", contractId,
 * functionName]` event (data: the return value) when it leaves - nested the
 * same way the actual call stack is nested. Pairing pushes/pops on that
 * stack rebuilds the real invocation tree, including calls a malicious or
 * buggy contract makes that were never in the authorization tree at all
 * (e.g. calls to contracts that don't require auth).
 *
 * Disclosure: Soroban's diagnostic events do not currently carry a
 * per-invocation gas/resource cost figure (resource metering is reported
 * transaction-wide, in `SorobanResources`/`sorobanData`, not per
 * sub-invocation). This acceptance criterion from the issue text
 * ("gas costs per node") cannot be filled with real data without
 * instrumenting the host itself, which is out of scope for an event parser.
 * Each node instead carries `resourceUsage: null` with a documented reason,
 * so callers don't mistake its absence for a bug, and `attachResourceUsage`
 * lets a caller later merge in whatever approximation of per-call cost they
 * do have (e.g. evenly dividing the transaction-wide resource fee).
 */

export const CALL_GRAPH_MAX_DEPTH = 32;
export const CALL_GRAPH_MAX_NODES = 2000;

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type CallStatus = "returned" | "unresolved";

export interface CallGraphNode {
  /** Dot-separated position, e.g. `0.1` = root's second call. */
  id: string;
  depth: number;
  contractId: string | null;
  functionName: string;
  args: JsonValue[];
  returnValue: JsonValue | null;
  /** False when the trace ended (or was truncated) before a matching fn_return was seen. */
  status: CallStatus;
  /** Whether the diagnostic event stream marked this hop part of a successful contract call. */
  inSuccessfulContractCall: boolean;
  /** Always null - see the module doc for why. */
  resourceUsage: { cpuInstructions: number; memoryBytes: number } | null;
  children: CallGraphNode[];
}

export interface CallGraphTraceResult {
  roots: CallGraphNode[];
  nodeCount: number;
  maxDepth: number;
  truncated: boolean;
  /** fn_return events seen with no matching fn_call on the stack (malformed/partial trace). */
  unmatchedReturns: number;
}

export class CallGraphTraceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CallGraphTraceError";
  }
}

function decodeTopicSymbol(topic: xdr.ScVal): string | null {
  return topic.switch().name === "scvSymbol" ? topic.sym().toString() : null;
}

function decodeContractId(contractId: unknown): string | null {
  if (!contractId || !Buffer.isBuffer(contractId)) return null;
  try {
    return Address.contract(contractId).toString();
  } catch {
    return contractId.toString("hex");
  }
}

function toJson(value: unknown, depth = 0): JsonValue {
  if (depth > 64) return "[nested too deep]";
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number")
    return Number.isFinite(value) ? value : String(value);
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (value instanceof Address) return value.toString();
  if (Array.isArray(value)) return value.map((item) => toJson(item, depth + 1));
  if (value instanceof Map) {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of value)
      out[String(toJson(k, depth + 1))] = toJson(v, depth + 1);
    return out;
  }
  if (typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) out[k] = toJson(v, depth + 1);
    return out;
  }
  return String(value);
}

export function decodeScValSafe(value: xdr.ScVal): JsonValue {
  try {
    return toJson(scValToNative(value));
  } catch {
    return value.toXDR("base64");
  }
}

interface PendingCall {
  node: CallGraphNode;
  functionName: string;
  contractId: string | null;
}

/**
 * Reconstructs the call graph from an ordered list of `DiagnosticEvent`s
 * (e.g. `transactionMeta.v3().sorobanMeta().diagnosticEvents()`). Events
 * must be in emission order - the order the host actually produced them in,
 * which is also the order they appear in `SorobanTransactionMeta`.
 */
export function traceCallGraph(
  events: readonly xdr.DiagnosticEvent[],
  options: { maxDepth?: number; maxNodes?: number } = {},
): CallGraphTraceResult {
  const maxDepth = Math.max(
    1,
    Math.min(
      CALL_GRAPH_MAX_DEPTH,
      Math.floor(options.maxDepth ?? CALL_GRAPH_MAX_DEPTH),
    ),
  );
  const maxNodes = Math.max(
    1,
    Math.min(
      CALL_GRAPH_MAX_NODES,
      Math.floor(options.maxNodes ?? CALL_GRAPH_MAX_NODES),
    ),
  );

  const roots: CallGraphNode[] = [];
  const stack: PendingCall[] = [];
  let nodeCount = 0;
  let maxDepthSeen = 0;
  let truncated = false;
  let unmatchedReturns = 0;

  const childCounters: number[] = [];

  for (const diagEvent of events) {
    let v0: xdr.ContractEventV0;
    try {
      v0 = diagEvent.event().body().v0();
    } catch {
      continue; // Not a V0 contract event body; nothing this tracer understands.
    }

    const topics = v0.topics();
    const kind = topics.length > 0 ? decodeTopicSymbol(topics[0]) : null;
    if (kind !== "fn_call" && kind !== "fn_return") continue;

    const functionName =
      topics.length > 2
        ? (decodeTopicSymbol(topics[2]) ?? "<unknown>")
        : "<unknown>";
    const contractId = decodeContractId(diagEvent.event().contractId());

    if (kind === "fn_call") {
      if (nodeCount >= maxNodes || stack.length >= maxDepth) {
        truncated = true;
        continue;
      }

      const depth = stack.length;
      const parentChildIndex = childCounters[depth] ?? 0;
      childCounters[depth] = parentChildIndex + 1;
      childCounters.length = depth + 1; // reset deeper counters when we pop back up to this depth

      const parent = stack[stack.length - 1];
      const id = parent
        ? `${parent.node.id}.${parentChildIndex}`
        : String(parentChildIndex);

      const decodedData = decodeScValSafe(v0.data());
      const node: CallGraphNode = {
        id,
        depth,
        contractId,
        functionName,
        args: Array.isArray(decodedData) ? decodedData : [decodedData],
        returnValue: null,
        status: "unresolved",
        inSuccessfulContractCall: diagEvent.inSuccessfulContractCall(),
        resourceUsage: null,
        children: [],
      };

      nodeCount += 1;
      maxDepthSeen = Math.max(maxDepthSeen, depth);

      if (parent) {
        parent.node.children.push(node);
      } else {
        roots.push(node);
      }
      stack.push({ node, functionName, contractId });
    } else {
      // fn_return
      const top = stack[stack.length - 1];
      if (
        !top ||
        top.functionName !== functionName ||
        top.contractId !== contractId
      ) {
        unmatchedReturns += 1;
        continue;
      }
      top.node.returnValue = decodeScValSafe(v0.data());
      top.node.status = "returned";
      stack.pop();
    }
  }

  if (stack.length > 0) truncated = true;

  return {
    roots,
    nodeCount,
    maxDepth: maxDepthSeen,
    truncated,
    unmatchedReturns,
  };
}

/**
 * Merges an externally-computed per-node resource estimate into a traced
 * graph, for callers who have some approximation of per-call cost (e.g.
 * splitting the transaction's total CPU instructions across nodes
 * proportional to their subtree size). Does not mutate the input.
 */
export function attachResourceUsage(
  node: CallGraphNode,
  estimate: (
    node: CallGraphNode,
  ) => { cpuInstructions: number; memoryBytes: number } | null,
): CallGraphNode {
  return {
    ...node,
    resourceUsage: estimate(node),
    children: node.children.map((child) =>
      attachResourceUsage(child, estimate),
    ),
  };
}
