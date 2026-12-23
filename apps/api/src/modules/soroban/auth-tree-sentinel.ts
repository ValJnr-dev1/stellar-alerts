import { Address, xdr } from 'stellar-sdk';
import {
  AuthCredentials,
  DecodedScVal,
  decodeCredentials,
  decodeScVal,
} from './auth-tree-parser';

/**
 * AuthTreeSentinel (#1028).
 *
 * Walks the `SorobanAuthorizedInvocation` trees of a transaction's authorization
 * entries and flags a root invocation the signer approved when a nested
 * sub-invocation moves or destroys tokens (`transfer` / `burn`) on a contract other
 * than the root target. That is the phishing pattern where a benign-looking root
 * call hides a token drain behind a sub-invocation the user never reviewed.
 *
 * Unlike the display-oriented parser in `auth-tree-parser.ts`, the traversal here is
 * iterative and bounded by its own depth and node caps, so a hostile tree of any
 * depth cannot exhaust the stack. Every cap that is hit is reported through
 * `truncated` / `truncationReasons` instead of silently ignoring the rest of the tree.
 */

/** Sub-invocation functions that move or destroy tokens. */
export const AUTH_SENTINEL_ASSET_FUNCTIONS: ReadonlySet<string> = new Set(['transfer', 'burn']);

export const AUTH_SENTINEL_DEFAULT_MAX_DEPTH = 64;
/** Upper bound for a caller-supplied depth cap. */
export const AUTH_SENTINEL_HARD_MAX_DEPTH = 256;
export const AUTH_SENTINEL_DEFAULT_MAX_NODES = 10_000;

export type AuthTreeTruncationReason = 'depth-limit' | 'node-limit';

export interface AuthCallHierarchyNode {
  /** Dot-separated position, e.g. `0.1.0` = entry 0, root's second child, its first child. */
  id: string;
  depth: number;
  contractId: string | null;
  functionName: string | null;
  /** Sub-invocations that exist in the XDR but were not expanded because of a cap. */
  truncatedChildren: number;
  children: AuthCallHierarchyNode[];
}

export interface AuthTreeSentinelFinding {
  type: 'root_authorizes_asset_movement_elsewhere';
  severity: 'critical';
  entryIndex: number;
  operationIndex?: number;
  rootContractId: string | null;
  rootFunctionName: string | null;
  /** Position of the offending sub-invocation inside the entry's tree. */
  invocationId: string;
  depth: number;
  contractId: string | null;
  functionName: string;
  args: DecodedScVal[];
  signer: {
    /** Address whose credentials authorized the tree (G... or C...); null for source-account credentials. */
    address: string | null;
    /** Ed25519 public keys found in the signature payload. */
    publicKeys: string[];
  };
  nonce: string | null;
  signatureExpirationLedger: number | null;
  /** Full sub-call hierarchy of the entry the finding belongs to. */
  callHierarchy: AuthCallHierarchyNode;
  /** True when this entry's traversal hit a cap, so other sub-invocations may be unseen. */
  truncated: boolean;
}

export interface AuthTreeSentinelReport {
  findings: AuthTreeSentinelFinding[];
  entriesAnalyzed: number;
  nodesVisited: number;
  deepestLevel: number;
  truncated: boolean;
  truncationReasons: AuthTreeTruncationReason[];
  limits: { maxDepth: number; maxNodes: number };
}

export interface AuthTreeSentinelOptions {
  maxDepth?: number;
  maxNodes?: number;
}

export interface LocatedAuthEntry {
  entry: xdr.SorobanAuthorizationEntry;
  operationIndex?: number;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function contractIdOf(invocation: xdr.SorobanAuthorizedInvocation): {
  contractId: string | null;
  functionName: string | null;
  args: xdr.ScVal[];
} {
  const fn = invocation.function();
  if (fn.switch().name !== 'sorobanAuthorizedFunctionTypeContractFn') {
    return { contractId: null, functionName: null, args: [] };
  }
  const call = fn.contractFn();
  return {
    contractId: Address.fromScAddress(call.contractAddress()).toString(),
    functionName: call.functionName().toString(),
    args: call.args(),
  };
}

function signerOf(credentials: AuthCredentials): AuthTreeSentinelFinding['signer'] {
  if (credentials.type !== 'address') return { address: null, publicKeys: [] };
  return { address: credentials.address, publicKeys: credentials.signature.publicKeys ?? [] };
}

/**
 * Analyzes authorization entries (e.g. `simulateTransaction().result.auth`, or the entries of
 * an envelope's `invokeHostFunction` operations) for root invocations that authorize a
 * `transfer` / `burn` sub-invocation on a contract other than the root target.
 */
export function analyzeAuthTreeEntries(
  located: readonly LocatedAuthEntry[],
  options: AuthTreeSentinelOptions = {},
): AuthTreeSentinelReport {
  const maxDepth = clampInt(options.maxDepth, AUTH_SENTINEL_DEFAULT_MAX_DEPTH, 0, AUTH_SENTINEL_HARD_MAX_DEPTH);
  const maxNodes = clampInt(options.maxNodes, AUTH_SENTINEL_DEFAULT_MAX_NODES, 1, Number.MAX_SAFE_INTEGER);

  const findings: AuthTreeSentinelFinding[] = [];
  const reasons = new Set<AuthTreeTruncationReason>();
  let nodesVisited = 0;
  let deepestLevel = 0;
  let entriesAnalyzed = 0;

  for (let entryIndex = 0; entryIndex < located.length; entryIndex += 1) {
    if (nodesVisited >= maxNodes) {
      reasons.add('node-limit');
      break;
    }
    const { entry, operationIndex } = located[entryIndex];
    const credentials = entry.credentials();
    const decodedCredentials = decodeCredentials(credentials);
    const nonce = decodedCredentials.type === 'address' ? decodedCredentials.nonce : null;
    const expiration =
      decodedCredentials.type === 'address' ? decodedCredentials.signatureExpirationLedger : null;
    const signer = signerOf(decodedCredentials);

    const rootInvocation = entry.rootInvocation();
    const rootInfo = contractIdOf(rootInvocation);
    const rootContractId = rootInfo.contractId;

    // Iterative pre-order traversal. Each frame carries its hierarchy node so the
    // hierarchy is built alongside the walk without recursion.
    const rootHierarchy: AuthCallHierarchyNode = {
      id: `${entryIndex}`,
      depth: 0,
      contractId: rootInfo.contractId,
      functionName: rootInfo.functionName,
      truncatedChildren: 0,
      children: [],
    };
    interface Frame {
      invocation: xdr.SorobanAuthorizedInvocation;
      hierarchy: AuthCallHierarchyNode;
      depth: number;
    }
    const stack: Frame[] = [{ invocation: rootInvocation, hierarchy: rootHierarchy, depth: 0 }];
    const offending: Array<{ hierarchy: AuthCallHierarchyNode; args: xdr.ScVal[]; depth: number }> = [];
    let entryTruncated = false;

    while (stack.length > 0) {
      const frame = stack.pop() as Frame;
      nodesVisited += 1;
      deepestLevel = Math.max(deepestLevel, frame.depth);

      const info = contractIdOf(frame.invocation);
      if (frame.depth > 0 && info.functionName && AUTH_SENTINEL_ASSET_FUNCTIONS.has(info.functionName)) {
        if (info.contractId !== rootContractId) {
          offending.push({ hierarchy: frame.hierarchy, args: info.args, depth: frame.depth });
        }
      }

      const subInvocations = frame.invocation.subInvocations();
      if (subInvocations.length === 0) continue;
      if (frame.depth >= maxDepth) {
        frame.hierarchy.truncatedChildren = subInvocations.length;
        entryTruncated = true;
        reasons.add('depth-limit');
        continue;
      }

      // Children are pushed in reverse so they pop in XDR order.
      const children: Frame[] = [];
      for (let i = 0; i < subInvocations.length; i += 1) {
        if (nodesVisited + children.length >= maxNodes) {
          frame.hierarchy.truncatedChildren = subInvocations.length - i;
          entryTruncated = true;
          reasons.add('node-limit');
          break;
        }
        const childInfo = contractIdOf(subInvocations[i]);
        const childHierarchy: AuthCallHierarchyNode = {
          id: `${frame.hierarchy.id}.${i}`,
          depth: frame.depth + 1,
          contractId: childInfo.contractId,
          functionName: childInfo.functionName,
          truncatedChildren: 0,
          children: [],
        };
        frame.hierarchy.children.push(childHierarchy);
        children.push({ invocation: subInvocations[i], hierarchy: childHierarchy, depth: frame.depth + 1 });
      }
      for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
    }

    entriesAnalyzed += 1;
    for (const hit of offending) {
      const { hierarchy, args, depth } = hit;
      findings.push({
        type: 'root_authorizes_asset_movement_elsewhere',
        severity: 'critical',
        entryIndex,
        ...(operationIndex !== undefined ? { operationIndex } : {}),
        rootContractId,
        rootFunctionName: rootInfo.functionName,
        invocationId: hierarchy.id,
        depth,
        contractId: hierarchy.contractId,
        functionName: hierarchy.functionName ?? '',
        args: args.map(decodeScVal),
        signer,
        nonce,
        signatureExpirationLedger: expiration,
        callHierarchy: rootHierarchy,
        truncated: entryTruncated,
      });
    }
  }

  const truncationReasons = [...reasons];
  return {
    findings,
    entriesAnalyzed,
    nodesVisited,
    deepestLevel,
    truncated: truncationReasons.length > 0,
    truncationReasons,
    limits: { maxDepth, maxNodes },
  };
}

/** Convenience wrapper for a whole transaction envelope or a flat list of entries. */
export function analyzeAuthTree(
  input: xdr.SorobanAuthorizationEntry[] | LocatedAuthEntry[],
  options: AuthTreeSentinelOptions = {},
): AuthTreeSentinelReport {
  const located: LocatedAuthEntry[] = input.map((item) =>
    item instanceof xdr.SorobanAuthorizationEntry ? { entry: item } : item,
  );
  return analyzeAuthTreeEntries(located, options);
}
