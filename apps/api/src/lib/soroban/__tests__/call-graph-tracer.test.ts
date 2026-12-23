import { describe, expect, it } from 'vitest';
import { StrKey, nativeToScVal, xdr } from 'stellar-sdk';
import {
  attachResourceUsage,
  CALL_GRAPH_MAX_DEPTH,
  traceCallGraph,
} from '../call-graph-tracer';

// ── XDR fixture builders ────────────────────────────────────────────────────

const ROUTER = Buffer.alloc(32, 10);
const POOL = Buffer.alloc(32, 11);
const TOKEN = Buffer.alloc(32, 12);

function sym(value: string): xdr.ScVal {
  return xdr.ScVal.scvSymbol(value);
}

function diagnosticEvent(
  inSuccessfulContractCall: boolean,
  contractId: Buffer | null,
  topics: xdr.ScVal[],
  data: xdr.ScVal,
): xdr.DiagnosticEvent {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId,
      type: xdr.ContractEventType.diagnostic(),
      body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({ topics, data })),
    }),
  });
}

function fnCall(contractId: Buffer, functionName: string, args: xdr.ScVal[] = []): xdr.DiagnosticEvent {
  return diagnosticEvent(
    true,
    contractId,
    [sym('fn_call'), xdr.ScVal.scvBytes(contractId), sym(functionName)],
    xdr.ScVal.scvVec(args),
  );
}

function fnReturn(contractId: Buffer, functionName: string, returnValue: xdr.ScVal): xdr.DiagnosticEvent {
  return diagnosticEvent(
    true,
    contractId,
    [sym('fn_return'), xdr.ScVal.scvBytes(contractId), sym(functionName)],
    returnValue,
  );
}

describe('traceCallGraph (#725)', () => {
  it('reconstructs a single-call invocation as one root node', () => {
    const events = [
      fnCall(ROUTER, 'swap', [nativeToScVal(100, { type: 'i128' })]),
      fnReturn(ROUTER, 'swap', nativeToScVal(true, { type: 'bool' })),
    ];

    const result = traceCallGraph(events);

    expect(result.roots).toHaveLength(1);
    expect(result.nodeCount).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.unmatchedReturns).toBe(0);

    const root = result.roots[0];
    expect(root.functionName).toBe('swap');
    expect(root.contractId).toBe(StrKey.encodeContract(ROUTER));
    expect(root.status).toBe('returned');
    expect(root.returnValue).toBe(true);
    expect(root.args).toEqual(['100']);
    expect(root.children).toHaveLength(0);
  });

  it('nests a cross-contract call as a child of the caller that made it', () => {
    const events = [
      fnCall(ROUTER, 'swap'),
      fnCall(POOL, 'execute_swap'),
      fnCall(TOKEN, 'transfer'),
      fnReturn(TOKEN, 'transfer', xdr.ScVal.scvVoid()),
      fnReturn(POOL, 'execute_swap', xdr.ScVal.scvVoid()),
      fnReturn(ROUTER, 'swap', xdr.ScVal.scvVoid()),
    ];

    const result = traceCallGraph(events);

    expect(result.nodeCount).toBe(3);
    expect(result.maxDepth).toBe(2);
    expect(result.roots).toHaveLength(1);

    const root = result.roots[0];
    expect(root.functionName).toBe('swap');
    expect(root.id).toBe('0');
    expect(root.children).toHaveLength(1);

    const pool = root.children[0];
    expect(pool.functionName).toBe('execute_swap');
    expect(pool.id).toBe('0.0');
    expect(pool.children).toHaveLength(1);

    const token = pool.children[0];
    expect(token.functionName).toBe('transfer');
    expect(token.id).toBe('0.0.0');
    expect(token.status).toBe('returned');
  });

  it('reconstructs sibling calls under the same parent with distinct ids', () => {
    const events = [
      fnCall(ROUTER, 'batch'),
      fnCall(POOL, 'swap_a'),
      fnReturn(POOL, 'swap_a', xdr.ScVal.scvVoid()),
      fnCall(POOL, 'swap_b'),
      fnReturn(POOL, 'swap_b', xdr.ScVal.scvVoid()),
      fnReturn(ROUTER, 'batch', xdr.ScVal.scvVoid()),
    ];

    const result = traceCallGraph(events);
    const root = result.roots[0];

    expect(root.children).toHaveLength(2);
    expect(root.children[0].functionName).toBe('swap_a');
    expect(root.children[0].id).toBe('0.0');
    expect(root.children[1].functionName).toBe('swap_b');
    expect(root.children[1].id).toBe('0.1');
  });

  it('reconstructs multiple top-level invocations as separate roots', () => {
    const events = [
      fnCall(ROUTER, 'swap'),
      fnReturn(ROUTER, 'swap', xdr.ScVal.scvVoid()),
      fnCall(POOL, 'deposit'),
      fnReturn(POOL, 'deposit', xdr.ScVal.scvVoid()),
    ];

    const result = traceCallGraph(events);
    expect(result.roots).toHaveLength(2);
    expect(result.roots[0].id).toBe('0');
    expect(result.roots[1].id).toBe('1');
  });

  it('marks a node unresolved and the trace truncated when its fn_return is missing', () => {
    const events = [fnCall(ROUTER, 'swap')];

    const result = traceCallGraph(events);

    expect(result.roots[0].status).toBe('unresolved');
    expect(result.roots[0].returnValue).toBeNull();
    expect(result.truncated).toBe(true);
  });

  it('counts a mismatched fn_return as unmatched rather than corrupting the tree', () => {
    const events = [
      fnCall(ROUTER, 'swap'),
      fnReturn(POOL, 'execute_swap', xdr.ScVal.scvVoid()), // never called
      fnReturn(ROUTER, 'swap', xdr.ScVal.scvVoid()),
    ];

    const result = traceCallGraph(events);

    expect(result.unmatchedReturns).toBe(1);
    expect(result.roots[0].status).toBe('returned');
  });

  it('ignores diagnostic events that are not fn_call/fn_return (e.g. plain log events)', () => {
    const logEvent = diagnosticEvent(
      true,
      ROUTER,
      [sym('log')],
      xdr.ScVal.scvString('debug message'),
    );
    const events = [logEvent, fnCall(ROUTER, 'swap'), fnReturn(ROUTER, 'swap', xdr.ScVal.scvVoid())];

    const result = traceCallGraph(events);
    expect(result.nodeCount).toBe(1);
    expect(result.roots[0].functionName).toBe('swap');
  });

  it('truncates once maxDepth is reached, without throwing', () => {
    const events: xdr.DiagnosticEvent[] = [];
    for (let i = 0; i < CALL_GRAPH_MAX_DEPTH + 5; i += 1) {
      events.push(fnCall(ROUTER, `level_${i}`));
    }

    const result = traceCallGraph(events, { maxDepth: 3 });
    expect(result.truncated).toBe(true);
    expect(result.maxDepth).toBeLessThanOrEqual(2);
  });

  it('every node starts with resourceUsage: null (no real per-call gas data exists)', () => {
    const events = [fnCall(ROUTER, 'swap'), fnReturn(ROUTER, 'swap', xdr.ScVal.scvVoid())];
    const result = traceCallGraph(events);
    expect(result.roots[0].resourceUsage).toBeNull();
  });
});

describe('attachResourceUsage (#725)', () => {
  it('merges a caller-supplied resource estimate into every node without mutating the input', () => {
    const events = [
      fnCall(ROUTER, 'swap'),
      fnCall(POOL, 'execute_swap'),
      fnReturn(POOL, 'execute_swap', xdr.ScVal.scvVoid()),
      fnReturn(ROUTER, 'swap', xdr.ScVal.scvVoid()),
    ];
    const result = traceCallGraph(events);
    const root = result.roots[0];

    const withUsage = attachResourceUsage(root, (node) => ({
      cpuInstructions: node.depth === 0 ? 1000 : 500,
      memoryBytes: 64,
    }));

    expect(withUsage.resourceUsage).toEqual({ cpuInstructions: 1000, memoryBytes: 64 });
    expect(withUsage.children[0].resourceUsage).toEqual({ cpuInstructions: 500, memoryBytes: 64 });
    expect(root.resourceUsage).toBeNull(); // original untouched
  });
});
