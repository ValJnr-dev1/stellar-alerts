import { describe, expect, it } from 'vitest';
import { Address, Keypair, StrKey, nativeToScVal, xdr } from 'stellar-sdk';
import {
  AUTH_SENTINEL_HARD_MAX_DEPTH,
  analyzeAuthTree,
} from '../auth-tree-sentinel';

const SIGNER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
const ROUTER = StrKey.encodeContract(Buffer.alloc(32, 10));
const POOL = StrKey.encodeContract(Buffer.alloc(32, 11));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 12));
const ATTACKER_TOKEN = StrKey.encodeContract(Buffer.alloc(32, 13));

function call(
  contractId: string,
  fn: string,
  children: xdr.SorobanAuthorizedInvocation[] = [],
  args: xdr.ScVal[] = [nativeToScVal(1, { type: 'u32' })],
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(contractId).toScAddress(),
        functionName: fn,
        args,
      }),
    ),
    subInvocations: children,
  });
}

function entry(root: xdr.SorobanAuthorizedInvocation, nonce = '42', expiration = 1000) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(SIGNER).toScAddress(),
        nonce: xdr.Int64.fromString(nonce),
        signatureExpirationLedger: expiration,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: root,
  });
}

describe('AuthTreeSentinel (#1028)', () => {
  it('traverses a 3-level nested tree and flags a transfer on a foreign contract', () => {
    // root (ROUTER.swap, depth 0) -> POOL.route (depth 1) -> TOKEN.transfer (depth 2)
    const tree = call(ROUTER, 'swap', [call(POOL, 'route', [call(TOKEN, 'transfer')])]);
    const report = analyzeAuthTree([entry(tree)]);

    // Root target is ROUTER, transfer is on TOKEN: flagged even though it is 2 levels down.
    expect(report.findings).toHaveLength(1);
    const finding = report.findings[0];
    expect(finding.depth).toBe(2);
    expect(finding.invocationId).toBe('0.0.0');
    expect(finding.contractId).toBe(TOKEN);
    expect(finding.functionName).toBe('transfer');
    expect(report.deepestLevel).toBe(2);
    expect(report.truncated).toBe(false);
    expect(report.nodesVisited).toBe(3);
  });

  it('attaches signer, nonce, expiration and the full sub-call hierarchy to the finding', () => {
    const tree = call(ROUTER, 'swap', [call(POOL, 'route', [call(TOKEN, 'transfer')])]);
    const [finding] = analyzeAuthTree([entry(tree, '987654321', 5555)]).findings;

    expect(finding.signer.address).toBe(SIGNER);
    expect(finding.nonce).toBe('987654321');
    expect(finding.signatureExpirationLedger).toBe(5555);
    expect(finding.rootContractId).toBe(ROUTER);
    expect(finding.rootFunctionName).toBe('swap');
    expect(finding.callHierarchy.children[0].contractId).toBe(POOL);
    expect(finding.callHierarchy.children[0].children[0].functionName).toBe('transfer');
  });

  it('detects a hidden transfer inside a benign-looking root call', () => {
    const tree = call(ROUTER, 'get_price', [call(ATTACKER_TOKEN, 'transfer', [], [nativeToScVal(1000, { type: 'i128' })])]);
    const report = analyzeAuthTree([entry(tree)]);

    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].functionName).toBe('transfer');
    expect(report.findings[0].args[0]).toEqual({ type: 'i128', value: '1000' });
  });

  it('flags burn sub-invocations on a foreign contract', () => {
    const tree = call(ROUTER, 'noop', [call(TOKEN, 'burn')]);
    expect(analyzeAuthTree([entry(tree)]).findings.map((f) => f.functionName)).toEqual(['burn']);
  });

  it('ignores transfer when the sub-invocation targets the root contract itself', () => {
    const tree = call(TOKEN, 'transfer', [call(TOKEN, 'burn')]);
    expect(analyzeAuthTree([entry(tree)]).findings).toHaveLength(0);
  });

  it('ignores non-asset sub-invocations on foreign contracts', () => {
    const tree = call(ROUTER, 'swap', [call(POOL, 'approve')]);
    expect(analyzeAuthTree([entry(tree)]).findings).toHaveLength(0);
  });

  it('does not flag the root invocation itself', () => {
    const tree = call(TOKEN, 'transfer');
    expect(analyzeAuthTree([entry(tree)]).findings).toHaveLength(0);
  });

  it('stops at the depth limit and reports the truncation explicitly', () => {
    // Offending transfer sits at depth 3; cap traversal at depth 1.
    const tree = call(ROUTER, 'swap', [call(POOL, 'route', [call(POOL, 'hop', [call(TOKEN, 'transfer')])])]);
    const report = analyzeAuthTree([entry(tree)], { maxDepth: 1 });

    expect(report.findings).toHaveLength(0);
    expect(report.truncated).toBe(true);
    expect(report.truncationReasons).toEqual(['depth-limit']);
    expect(report.limits.maxDepth).toBe(1);
    expect(report.nodesVisited).toBe(2);
  });

  it('marks a finding from a capped entry as truncated', () => {
    const tree = call(ROUTER, 'swap', [
      call(TOKEN, 'transfer'),
      call(POOL, 'deep', [call(POOL, 'deeper', [call(POOL, 'deepest')])]),
    ]);
    // Depth cap 2 still cuts the POOL.deeper branch, so the finding carries the truncation flag.
    const report = analyzeAuthTree([entry(tree)], { maxDepth: 2 });
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].truncated).toBe(true);

    const complete = analyzeAuthTree([entry(call(ROUTER, 'swap', [call(TOKEN, 'transfer')]))], { maxDepth: 2 });
    expect(complete.findings[0].truncated).toBe(false);

    const capped = analyzeAuthTree([entry(tree)], { maxDepth: 1 });
    expect(capped.findings.every((f) => f.truncated)).toBe(true);
  });

  it('bounds very deep trees without overflowing the stack and reports the cap', () => {
    // 300 nested calls, deeper than the hard depth ceiling.
    let node = call(TOKEN, 'transfer');
    for (let i = 0; i < 299; i += 1) node = call(POOL, 'hop', [node]);
    const report = analyzeAuthTree([entry(call(ROUTER, 'swap', [node]))], { maxDepth: 10_000 });

    expect(report.limits.maxDepth).toBe(AUTH_SENTINEL_HARD_MAX_DEPTH);
    expect(report.truncated).toBe(true);
    expect(report.truncationReasons).toContain('depth-limit');
    // The transfer sits at depth 300, beyond the 256 ceiling, so it is not reported as seen.
    expect(report.findings).toHaveLength(0);
  });

  it('stops at the node limit and reports it', () => {
    const children = Array.from({ length: 20 }, () => call(POOL, 'noop'));
    const report = analyzeAuthTree([entry(call(ROUTER, 'swap', children))], { maxNodes: 5 });

    expect(report.truncated).toBe(true);
    expect(report.truncationReasons).toContain('node-limit');
    expect(report.nodesVisited).toBeLessThanOrEqual(5);
  });

  it('reports the operation index for entries from an envelope', () => {
    const tree = call(ROUTER, 'swap', [call(TOKEN, 'transfer')]);
    const report = analyzeAuthTree([{ entry: entry(tree), operationIndex: 2 }]);
    expect(report.findings[0].operationIndex).toBe(2);
    expect(report.entriesAnalyzed).toBe(1);
  });
});
