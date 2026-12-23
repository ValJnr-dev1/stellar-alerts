import { describe, expect, it } from 'vitest';
import { Address, Keypair, StrKey, xdr } from 'stellar-sdk';
import { decodeScVal } from '../auth-tree-parser';
import {
  type DecodedContractEvent,
  computeBalanceDeltas,
  matchMonitoredInnerSteps,
  unpackMulticall,
} from '../multicall-analyzer';

const ACCOUNT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();
const ROUTER = StrKey.encodeContract(Buffer.alloc(32, 20));
const TOKEN_A = StrKey.encodeContract(Buffer.alloc(32, 21));
const TOKEN_B = StrKey.encodeContract(Buffer.alloc(32, 22));
const POOL = StrKey.encodeContract(Buffer.alloc(32, 23));
const LP_POOL = StrKey.encodeContract(Buffer.alloc(32, 24));
const LP_TOKEN = StrKey.encodeContract(Buffer.alloc(32, 25));
const STAKING = StrKey.encodeContract(Buffer.alloc(32, 26));

const addr = (contract: string) => new Address(contract).toScVal();
const sym = (name: string) => xdr.ScVal.scvSymbol(name);
const i128 = (n: bigint) => xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString('0'), lo: xdr.Uint64.fromString(n.toString()) }));
const step = (contract: string, fn: string, args: xdr.ScVal[]) =>
  xdr.ScVal.scvVec([addr(contract), sym(fn), xdr.ScVal.scvVec(args)]);

/** Four-step bundle: Approve -> Swap -> Deposit LP -> Stake, as the router receives it. */
function fourStepBundle(): xdr.ScVal {
  return xdr.ScVal.scvVec([
    step(TOKEN_A, 'approve', [addr(POOL), i128(100n)]),
    step(POOL, 'swap', [addr(TOKEN_A), i128(100n), i128(97n)]),
    step(LP_POOL, 'deposit', [i128(50n), i128(40n)]),
    step(STAKING, 'stake', [addr(LP_TOKEN), i128(90n)]),
  ]);
}

const routerInvocation = (bundle: xdr.ScVal) => ({
  contractId: ROUTER,
  functionName: 'multicall',
  args: [decodeScVal(bundle)],
});

describe('MulticallBundleAnalyzer (#1030)', () => {
  it('unpacks a 4-step XDR bundle into ordered steps with target, function and arguments', () => {
    const result = unpackMulticall(routerInvocation(fourStepBundle()));

    expect(result.isMulticall).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.steps.map((s) => [s.index, s.targetContractId, s.functionName])).toEqual([
      [0, TOKEN_A, 'approve'],
      [1, POOL, 'swap'],
      [2, LP_POOL, 'deposit'],
      [3, STAKING, 'stake'],
    ]);
    expect(result.steps[1].args).toEqual([TOKEN_A, '100', '97']);
  });

  it('returns no steps for a non-multicall function on the router', () => {
    const result = unpackMulticall({ contractId: ROUTER, functionName: 'swap', args: [] });
    expect(result.isMulticall).toBe(false);
    expect(result.steps).toEqual([]);
  });

  it('records malformed steps as errors instead of guessing them', () => {
    const bundle = xdr.ScVal.scvVec([
      step(TOKEN_A, 'approve', []),
      xdr.ScVal.scvVec([sym('not-a-contract'), sym('swap'), xdr.ScVal.scvVec([])]),
      xdr.ScVal.scvVec([addr(POOL), xdr.ScVal.scvVoid(), xdr.ScVal.scvVec([])]),
    ]);
    const result = unpackMulticall(routerInvocation(bundle));

    expect(result.steps.map((s) => s.functionName)).toEqual(['approve']);
    expect(result.errors.map((e) => e.index)).toEqual([1, 2]);
    expect(result.errors[0].reason).toContain('not a C...');
  });

  it('nets balance deltas per asset for the account across the whole bundle', () => {
    const events: DecodedContractEvent[] = [
      // Swap: pay 100 TOKEN_A into POOL, receive 97 TOKEN_B back.
      { contractId: TOKEN_A, topics: ['transfer', ACCOUNT, POOL], data: '100' },
      { contractId: TOKEN_B, topics: ['transfer', POOL, ACCOUNT], data: '97' },
      // Deposit LP: pay 50 TOKEN_A and 40 TOKEN_B, mint 90 LP to the account.
      { contractId: TOKEN_A, topics: ['transfer', ACCOUNT, LP_POOL], data: '50' },
      { contractId: TOKEN_B, topics: ['transfer', ACCOUNT, LP_POOL], data: '40' },
      { contractId: LP_TOKEN, topics: ['mint', ACCOUNT], data: '90' },
      // Stake: move the 90 LP into the staking contract.
      { contractId: LP_TOKEN, topics: ['transfer', ACCOUNT, STAKING], data: '90' },
      // Unrelated event between two other parties: must not affect the account.
      { contractId: TOKEN_A, topics: ['transfer', POOL, LP_POOL], data: '999' },
    ];
    const table = computeBalanceDeltas(ACCOUNT, events);

    expect(table.complete).toBe(true);
    expect(table.indeterminate).toEqual([]);
    // Rows are sorted by asset contract id.
    expect(table.deltas).toEqual([
      { assetContractId: TOKEN_A, netDelta: '-150', transfersIn: 0, transfersOut: 2 },
      { assetContractId: TOKEN_B, netDelta: '57', transfersIn: 1, transfersOut: 1 },
      { assetContractId: LP_TOKEN, netDelta: '0', transfersIn: 1, transfersOut: 1 },
    ]);
  });

  it('reports an unmeasurable balance effect as indeterminate instead of counting it as zero', () => {
    const events: DecodedContractEvent[] = [
      { contractId: TOKEN_A, topics: ['transfer', ACCOUNT, POOL], data: { amount: 'opaque' } },
      { contractId: TOKEN_B, topics: ['transfer', ACCOUNT, POOL], data: '5' },
    ];
    const table = computeBalanceDeltas(ACCOUNT, events);

    expect(table.complete).toBe(false);
    expect(table.indeterminate).toEqual([
      { assetContractId: TOKEN_A, eventIndex: 0, reason: 'transfer amount is not an integer' },
    ]);
    expect(table.deltas.find((d) => d.assetContractId === TOKEN_A)).toBeUndefined();
    expect(table.deltas.find((d) => d.assetContractId === TOKEN_B)?.netDelta).toBe('-5');
  });

  it('matches a monitored contract invoked as an inner step of an external router', () => {
    const unpacked = unpackMulticall(routerInvocation(fourStepBundle()));
    const matches = matchMonitoredInnerSteps(unpacked, new Set([STAKING]));

    expect(matches).toEqual([
      { stepIndex: 3, routerContractId: ROUTER, monitoredContractId: STAKING, functionName: 'stake' },
    ]);
  });

  it('does not match when the monitored contract is the router itself', () => {
    const unpacked = unpackMulticall(routerInvocation(fourStepBundle()));
    expect(matchMonitoredInnerSteps(unpacked, new Set([ROUTER]))).toEqual([]);
  });
});
