import {
  Account,
  Address,
  Asset,
  FeeBumpTransaction,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from 'stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  PREFLIGHT_LIMITS,
  PreflightInputError,
  SorobanPreflightService,
  UNLIMITED_ALLOWANCE_THRESHOLD,
  describeLedgerKey,
  formatStroops,
  type PreflightReport,
} from '../preflight-sim.service';

// ── Addresses ───────────────────────────────────────────────────────────────
const g = (n: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const c = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const SOURCE = g(1);
const ALICE = g(2);
const BOB = g(3);
const ISSUER = g(4);
const TOKEN = c(10);
const VAULT = c(11);
const SPENDER = g(5);

const pk = (account: string) => xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(account));
const i64 = (v: bigint | number) => xdr.Int64.fromString(v.toString());
const i128 = (v: bigint) => nativeToScVal(v, { type: 'i128' });
const sym = xdr.ScVal.scvSymbol;
const scAddress = (a: string) => new Address(a).toScVal();

// ── Ledger entry builders ───────────────────────────────────────────────────
function entryOf(data: xdr.LedgerEntryData): xdr.LedgerEntry {
  return new xdr.LedgerEntry({ lastModifiedLedgerSeq: 100, data, ext: new xdr.LedgerEntryExt(0) });
}

function accountEntry(
  account: string,
  balance: bigint,
  opts: { thresholds?: number[]; signers?: Array<{ key: string; weight: number }>; homeDomain?: string } = {},
): xdr.LedgerEntry {
  return entryOf(
    xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId: pk(account),
        balance: i64(balance),
        seqNum: xdr.SequenceNumber.fromString('5'),
        numSubEntries: 0,
        inflationDest: null,
        flags: 0,
        homeDomain: opts.homeDomain ?? '',
        thresholds: Buffer.from(opts.thresholds ?? [1, 0, 0, 0]),
        signers: (opts.signers ?? []).map(
          (s) => new xdr.Signer({ key: xdr.SignerKey.signerKeyTypeEd25519(StrKey.decodeEd25519PublicKey(s.key)), weight: s.weight }),
        ),
        ext: new xdr.AccountEntryExt(0),
      }),
    ),
  );
}

const usdc = () => xdr.TrustLineAsset.assetTypeCreditAlphanum4(new xdr.AlphaNum4({ assetCode: Buffer.from('USDC'), issuer: pk(ISSUER) }));

function trustlineEntry(account: string, balance: bigint): xdr.LedgerEntry {
  return entryOf(
    xdr.LedgerEntryData.trustline(
      new xdr.TrustLineEntry({
        accountId: pk(account),
        asset: usdc(),
        balance: i64(balance),
        limit: i64(10_000_000_000n),
        flags: 1,
        ext: new xdr.TrustLineEntryExt(0),
      }),
    ),
  );
}

function contractDataEntry(contract: string, key: xdr.ScVal, val: xdr.ScVal): xdr.LedgerEntry {
  return entryOf(
    xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: new xdr.ExtensionPoint(0),
        contract: new Address(contract).toScAddress(),
        key,
        durability: xdr.ContractDataDurability.persistent(),
        val,
      }),
    ),
  );
}

const INSTANCE_KEY = () => xdr.ScVal.scvLedgerKeyContractInstance();

function instanceEntry(contract: string, wasmByte: number, storage: Array<[xdr.ScVal, xdr.ScVal]>): xdr.LedgerEntry {
  return contractDataEntry(
    contract,
    INSTANCE_KEY(),
    xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, wasmByte)),
        storage: storage.map(([key, val]) => new xdr.ScMapEntry({ key, val })),
      }),
    ),
  );
}

const sacBalance = (amount: bigint) =>
  xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: sym('amount'), val: i128(amount) }),
    new xdr.ScMapEntry({ key: sym('authorized'), val: xdr.ScVal.scvBool(true) }),
    new xdr.ScMapEntry({ key: sym('clawback'), val: xdr.ScVal.scvBool(false) }),
  ]);
const balanceKey = (holder: string) => xdr.ScVal.scvVec([sym('Balance'), scAddress(holder)]);
const allowanceKey = (from: string, spender: string) =>
  xdr.ScVal.scvVec([
    sym('Allowance'),
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: sym('from'), val: scAddress(from) }),
      new xdr.ScMapEntry({ key: sym('spender'), val: scAddress(spender) }),
    ]),
  ]);
const allowanceValue = (amount: bigint) =>
  xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: sym('amount'), val: i128(amount) }),
    new xdr.ScMapEntry({ key: sym('expiration_ledger'), val: nativeToScVal(500_000, { type: 'u32' }) }),
  ]);

// ── Ledger keys ─────────────────────────────────────────────────────────────
const accountKey = (account: string) => xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: pk(account) }));
const trustlineKey = (account: string) => xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: pk(account), asset: usdc() }));
const dataKey = (contract: string, key: xdr.ScVal) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );

interface Change {
  key: xdr.LedgerKey;
  before: xdr.LedgerEntry | null;
  after: xdr.LedgerEntry | null;
}
// The RPC `type` is deliberately wrong (0) to prove the service ignores it.
const rawChange = (c: Change) => ({ type: 0, key: c.key, before: c.before, after: c.after });

// ── Auth entries ────────────────────────────────────────────────────────────
function invocation(contract: string, fn: string, args: xdr.ScVal[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: [],
  });
}
const authEntry = (signer: string | null, root: xdr.SorobanAuthorizedInvocation) =>
  new xdr.SorobanAuthorizationEntry({
    credentials: signer
      ? xdr.SorobanCredentials.sorobanCredentialsAddress(
          new xdr.SorobanAddressCredentials({
            address: new Address(signer).toScAddress(),
            nonce: i64(1),
            signatureExpirationLedger: 1000,
            signature: xdr.ScVal.scvVoid(),
          }),
        )
      : xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: root,
  });

// ── Transaction + simulation fixtures ───────────────────────────────────────
function envelope(opts: { fee?: string; contract?: string; fn?: string; args?: xdr.ScVal[]; classic?: boolean; twoOps?: boolean; feeBump?: boolean } = {}): string {
  const source = new Account(SOURCE, '41');
  const builder = new TransactionBuilder(source, { fee: opts.fee ?? '1000000', networkPassphrase: Networks.TESTNET });
  if (opts.classic) builder.addOperation(Operation.payment({ destination: BOB, asset: Asset.native(), amount: '1' }));
  else {
    builder.addOperation(
      Operation.invokeContractFunction({ contract: opts.contract ?? TOKEN, function: opts.fn ?? 'transfer', args: opts.args ?? [] }),
    );
    if (opts.twoOps) builder.addOperation(Operation.payment({ destination: BOB, asset: Asset.native(), amount: '1' }));
  }
  const tx = builder.setTimeout(30).build();
  if (opts.feeBump) {
    return TransactionBuilder.buildFeeBumpTransaction(g(9), '2000000', tx, Networks.TESTNET).toXDR();
  }
  return tx.toXDR();
}

function diag(type: 'contract' | 'diagnostic', contract: string | null, topics: xdr.ScVal[], data: xdr.ScVal) {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: true,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: contract ? StrKey.decodeContract(contract) : null,
      type: type === 'contract' ? xdr.ContractEventType.contract() : xdr.ContractEventType.diagnostic(),
      body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({ topics, data })),
    }),
  });
}

interface SimOptions {
  changes?: Change[];
  auth?: xdr.SorobanAuthorizationEntry[];
  events?: xdr.DiagnosticEvent[];
  minResourceFee?: string;
  restore?: { fee: string; keys: xdr.LedgerKey[] } | null;
}

function simSuccess(opts: SimOptions = {}) {
  const data = new SorobanDataBuilder()
    .setResources(2_500_000, 3_000, 1_200)
    .setFootprint([dataKey(TOKEN, sym('Meta'))], [accountKey(ALICE), trustlineKey(BOB)]);
  const restore = opts.restore
    ? {
        minResourceFee: opts.restore.fee,
        transactionData: new SorobanDataBuilder().setFootprint([], opts.restore.keys),
      }
    : undefined;
  return {
    id: '1',
    latestLedger: 777,
    _parsed: true,
    events: opts.events ?? [],
    transactionData: data,
    minResourceFee: opts.minResourceFee ?? '58181',
    result: { auth: opts.auth ?? [], retval: xdr.ScVal.scvVoid() },
    stateChanges: (opts.changes ?? []).map(rawChange),
    ...(restore ? { restorePreamble: restore } : {}),
  };
}

function service(sim: unknown) {
  const simulate = vi.fn(async () => sim as never);
  return { svc: new SorobanPreflightService({ simulate, networkPassphrase: Networks.TESTNET }), simulate };
}

async function run(opts: SimOptions & { tx?: Parameters<typeof envelope>[0]; watch?: string[] } = {}): Promise<PreflightReport> {
  const { svc } = service(simSuccess(opts));
  return svc.preflight({ xdr: envelope(opts.tx), watchAddresses: opts.watch });
}

const codes = (r: PreflightReport) => r.warnings.map((w) => w.code);

// ───────────────────────────────────────────────────────────────────────────

describe('input validation', () => {
  it('rejects XDR that is not a transaction envelope', async () => {
    const { svc, simulate } = service(simSuccess());
    await expect(svc.preflight({ xdr: 'not-xdr' })).rejects.toMatchObject({ code: 'INVALID_XDR' });
    expect(simulate).not.toHaveBeenCalled();
  });

  it('rejects classic operations, since there is nothing to simulate', async () => {
    const { svc } = service(simSuccess());
    await expect(svc.preflight({ xdr: envelope({ classic: true }) })).rejects.toMatchObject({ code: 'NOT_SOROBAN' });
  });

  it('rejects more than one operation', async () => {
    const { svc } = service(simSuccess());
    await expect(svc.preflight({ xdr: envelope({ twoOps: true }) })).rejects.toMatchObject({ code: 'MULTIPLE_OPERATIONS' });
  });

  it('unwraps a fee-bump envelope and simulates the inner transaction', async () => {
    const { svc, simulate } = service(simSuccess());
    const report = await svc.preflight({ xdr: envelope({ feeBump: true }) });
    expect(report.source).toBe(SOURCE);
    const simulated = (simulate.mock.calls[0] as unknown[])[0];
    expect(simulated).not.toBeInstanceOf(FeeBumpTransaction);
  });

  it('rejects more watch addresses than the limit', async () => {
    const { svc } = service(simSuccess());
    const watch = Array.from({ length: PREFLIGHT_LIMITS.maxWatchedAddresses + 1 }, (_, i) => g(i + 20));
    await expect(svc.preflight({ xdr: envelope(), watchAddresses: watch })).rejects.toBeInstanceOf(PreflightInputError);
  });
});

describe('operation, fee and resources', () => {
  it('decodes the invoked function and its arguments', async () => {
    const report = await run({ tx: { args: [scAddress(ALICE), scAddress(BOB), i128(5_000_000n)] } });
    expect(report.operation).toMatchObject({
      type: 'invokeHostFunction',
      contractId: TOKEN,
      functionName: 'transfer',
      args: [
        { type: 'address', value: ALICE },
        { type: 'address', value: BOB },
        { type: 'i128', value: '5000000' },
      ],
    });
  });

  it('reports the fee breakdown in stroops and XLM', async () => {
    const report = await run({ minResourceFee: '58181' });
    expect(report.fee).toEqual({
      inclusionFeeStroops: '100',
      resourceFeeStroops: '58181',
      estimatedTotalFeeStroops: '58281',
      estimatedTotalFeeXlm: '0.0058281',
      declaredFeeStroops: '1000000',
      declaredFeeCoversEstimate: true,
    });
  });

  it('exposes metered resources and footprint sizes', async () => {
    const report = await run();
    expect(report.resources).toEqual({
      instructions: 2_500_000,
      readBytes: 3_000,
      writeBytes: 1_200,
      readOnlyEntries: 1,
      readWriteEntries: 2,
    });
    expect(report.latestLedger).toBe(777);
    expect(report.status).toBe('success');
  });

  it('warns when the declared fee would not cover the estimate', async () => {
    const report = await run({ tx: { fee: '100' }, minResourceFee: '58181' });
    expect(report.fee?.declaredFeeCoversEstimate).toBe(false);
    expect(codes(report)).toContain('FEE_BELOW_ESTIMATE');
  });

  it('formats stroops without floating point error', () => {
    expect(formatStroops(1n)).toBe('0.0000001');
    expect(formatStroops(123_456_789n)).toBe('12.3456789');
    expect(formatStroops(-5_000_000n)).toBe('-0.5000000');
    expect(formatStroops(10n ** 18n)).toBe('100000000000.0000000');
  });
});

describe('state change decoding', () => {
  it('classifies created / updated / deleted from before and after, not the RPC type', async () => {
    const report = await run({
      changes: [
        { key: accountKey(ALICE), before: null, after: accountEntry(ALICE, 100n) },
        { key: accountKey(BOB), before: accountEntry(BOB, 100n), after: accountEntry(BOB, 200n) },
        { key: accountKey(SOURCE), before: accountEntry(SOURCE, 100n), after: null },
      ],
    });
    expect(report.stateChanges.map((s) => s.kind)).toEqual(['created', 'updated', 'deleted']);
    expect(report.stateChanges[0]).toMatchObject({ before: null, entryType: 'account' });
    expect(report.stateChanges[2]).toMatchObject({ after: null });
  });

  it('diffs only the fields that changed on an updated account', async () => {
    const report = await run({
      changes: [{ key: accountKey(ALICE), before: accountEntry(ALICE, 100n), after: accountEntry(ALICE, 250n) }],
    });
    expect(report.stateChanges[0]!.changes).toEqual([{ field: 'balance', before: '100', after: '250' }]);
  });

  it('decodes a trustline key and entry', async () => {
    const report = await run({
      changes: [{ key: trustlineKey(ALICE), before: trustlineEntry(ALICE, 10n), after: trustlineEntry(ALICE, 30n) }],
    });
    expect(report.stateChanges[0]).toMatchObject({
      entryType: 'trustline',
      label: `trustline ${ALICE} USDC:${ISSUER}`,
      changes: [{ field: 'balance', before: '10', after: '30' }],
    });
  });

  it('decodes contract data keys and values', async () => {
    const key = xdr.ScVal.scvVec([sym('Counter'), nativeToScVal(7, { type: 'u32' })]);
    const report = await run({
      changes: [
        {
          key: dataKey(VAULT, key),
          before: contractDataEntry(VAULT, key, nativeToScVal(1, { type: 'u32' })),
          after: contractDataEntry(VAULT, key, nativeToScVal(2, { type: 'u32' })),
        },
      ],
    });
    expect(report.stateChanges[0]).toMatchObject({
      entryType: 'contractData',
      contractId: VAULT,
      durability: 'persistent',
      key: ['Counter', 7],
      changes: [{ field: 'value', before: 1, after: 2 }],
    });
  });

  it('diffs contract instance storage per key and names the executable', async () => {
    const before = instanceEntry(VAULT, 1, [[sym('Admin'), scAddress(ALICE)], [sym('Fee'), nativeToScVal(30, { type: 'u32' })]]);
    const after = instanceEntry(VAULT, 1, [[sym('Admin'), scAddress(ALICE)], [sym('Fee'), nativeToScVal(50, { type: 'u32' })]]);
    const report = await run({ changes: [{ key: dataKey(VAULT, INSTANCE_KEY()), before, after }] });
    expect(report.stateChanges[0]).toMatchObject({ entryType: 'contractInstance' });
    expect(report.stateChanges[0]!.changes).toEqual([{ field: 'storage.Fee', before: 30, after: 50 }]);
    expect(report.stateChanges[0]!.before!.executable).toBe(`wasm:${Buffer.alloc(32, 1).toString('hex')}`);
  });

  it('caps the returned views and reports how many were dropped', async () => {
    const total = PREFLIGHT_LIMITS.maxStateChanges + 7;
    const changes: Change[] = Array.from({ length: total }, (_, i) => {
      const key = nativeToScVal(i, { type: 'u32' });
      return { key: dataKey(VAULT, key), before: null, after: contractDataEntry(VAULT, key, nativeToScVal(i, { type: 'u32' })) };
    });
    const report = await run({ changes });
    expect(report.stateChanges).toHaveLength(PREFLIGHT_LIMITS.maxStateChanges);
    expect(report.stateChangesTruncated).toBe(7);
  });

  it('replaces an oversized value with a size marker rather than returning it', async () => {
    const key = sym('Blob');
    const big = nativeToScVal('x'.repeat(PREFLIGHT_LIMITS.maxValueChars + 10), { type: 'string' });
    const report = await run({ changes: [{ key: dataKey(VAULT, key), before: null, after: contractDataEntry(VAULT, key, big) }] });
    expect(report.stateChanges[0]!.after!.value).toMatchObject({ truncated: true });
  });

  it('describes a liquidity pool share trustline by pool id', () => {
    const poolKey = xdr.LedgerKey.trustline(
      new xdr.LedgerKeyTrustLine({ accountId: pk(ALICE), asset: xdr.TrustLineAsset.assetTypePoolShare(Buffer.alloc(32, 0xab)) }),
    );
    expect(describeLedgerKey(poolKey).label).toBe(`trustline ${ALICE} pool:${'ab'.repeat(32)}`);
  });

  it('describes ledger keys of other entry types without throwing', () => {
    const info = describeLedgerKey(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 3) })));
    expect(info).toMatchObject({ entryType: 'contractCode' });
  });
});

describe('balance deltas', () => {
  it('reports native XLM movement for classic accounts', async () => {
    const report = await run({
      changes: [
        { key: accountKey(ALICE), before: accountEntry(ALICE, 100_000_000n), after: accountEntry(ALICE, 90_000_000n) },
        { key: accountKey(BOB), before: accountEntry(BOB, 0n), after: accountEntry(BOB, 10_000_000n) },
      ],
    });
    expect(report.balanceDeltas).toEqual([
      expect.objectContaining({ kind: 'native', holder: ALICE, asset: 'native', delta: '-10000000', deltaFormatted: '-1.0000000' }),
      expect.objectContaining({ kind: 'native', holder: BOB, delta: '10000000', deltaFormatted: '1.0000000' }),
    ]);
  });

  it('reports classic trustline balances for a Stellar Asset', async () => {
    const report = await run({
      changes: [{ key: trustlineKey(BOB), before: trustlineEntry(BOB, 5n), after: trustlineEntry(BOB, 50_000_005n) }],
    });
    expect(report.balanceDeltas).toEqual([
      expect.objectContaining({ kind: 'trustline', holder: BOB, asset: `USDC:${ISSUER}`, delta: '50000000' }),
    ]);
  });

  it('reads SAC contract balances ({amount, authorized, clawback}) per holder', async () => {
    const report = await run({
      changes: [
        {
          key: dataKey(TOKEN, balanceKey(VAULT)),
          before: contractDataEntry(TOKEN, balanceKey(VAULT), sacBalance(1_000n)),
          after: contractDataEntry(TOKEN, balanceKey(VAULT), sacBalance(400n)),
        },
        { key: dataKey(TOKEN, balanceKey(ALICE)), before: null, after: contractDataEntry(TOKEN, balanceKey(ALICE), sacBalance(600n)) },
      ],
    });
    expect(report.balanceDeltas).toEqual([
      expect.objectContaining({ kind: 'contract-balance', holder: VAULT, asset: TOKEN, before: '1000', after: '400', delta: '-600' }),
      expect.objectContaining({ kind: 'contract-balance', holder: ALICE, before: '0', after: '600', delta: '600' }),
    ]);
    expect(report.balanceDeltas[0]).not.toHaveProperty('deltaFormatted');
  });

  it('reads a bare-integer token balance', async () => {
    const report = await run({
      changes: [
        {
          key: dataKey(TOKEN, balanceKey(ALICE)),
          before: contractDataEntry(TOKEN, balanceKey(ALICE), i128(10n)),
          after: contractDataEntry(TOKEN, balanceKey(ALICE), i128(25n)),
        },
      ],
    });
    expect(report.balanceDeltas[0]).toMatchObject({ delta: '15' });
  });

  it('treats a deleted balance entry as going to zero', async () => {
    const report = await run({
      changes: [{ key: dataKey(TOKEN, balanceKey(VAULT)), before: contractDataEntry(TOKEN, balanceKey(VAULT), sacBalance(75n)), after: null }],
    });
    expect(report.balanceDeltas[0]).toMatchObject({ before: '75', after: '0', delta: '-75' });
  });

  it('omits entries whose balance did not move, such as a flag-only change', async () => {
    const report = await run({
      changes: [{ key: accountKey(ALICE), before: accountEntry(ALICE, 100n), after: accountEntry(ALICE, 100n, { homeDomain: 'example.com' }) }],
    });
    expect(report.balanceDeltas).toEqual([]);
  });

  it('handles i128 amounts beyond Number.MAX_SAFE_INTEGER exactly', async () => {
    const huge = 2n ** 100n + 12345n;
    const report = await run({
      changes: [{ key: dataKey(TOKEN, balanceKey(ALICE)), before: null, after: contractDataEntry(TOKEN, balanceKey(ALICE), sacBalance(huge)) }],
    });
    expect(report.balanceDeltas[0]!.delta).toBe(huge.toString());
  });
});

describe('warnings', () => {
  it('flags a changed contract admin in instance storage', async () => {
    const before = instanceEntry(VAULT, 1, [[sym('Admin'), scAddress(ALICE)]]);
    const after = instanceEntry(VAULT, 1, [[sym('Admin'), scAddress(BOB)]]);
    const report = await run({ changes: [{ key: dataKey(VAULT, INSTANCE_KEY()), before, after }] });
    expect(report.warnings).toEqual([expect.objectContaining({ code: 'ADMIN_KEY_MUTATION', severity: 'high', ref: 'state:0' })]);
  });

  it('does not flag other instance storage changes', async () => {
    const before = instanceEntry(VAULT, 1, [[sym('Fee'), nativeToScVal(1, { type: 'u32' })]]);
    const after = instanceEntry(VAULT, 1, [[sym('Fee'), nativeToScVal(2, { type: 'u32' })]]);
    const report = await run({ changes: [{ key: dataKey(VAULT, INSTANCE_KEY()), before, after }] });
    expect(report.warnings).toEqual([]);
  });

  it('flags set_admin in the authorization tree', async () => {
    const report = await run({ auth: [authEntry(ALICE, invocation(TOKEN, 'set_admin', [scAddress(BOB)]))] });
    expect(codes(report)).toEqual(['ADMIN_KEY_MUTATION']);
    expect(report.warnings[0]!.ref).toBe('auth:0');
  });

  it('flags a contract upgrade via the instance executable and via the auth tree', async () => {
    const before = instanceEntry(VAULT, 1, []);
    const after = instanceEntry(VAULT, 2, []);
    const viaState = await run({ changes: [{ key: dataKey(VAULT, INSTANCE_KEY()), before, after }] });
    expect(codes(viaState)).toEqual(['CONTRACT_UPGRADE']);
    const viaAuth = await run({ auth: [authEntry(ALICE, invocation(VAULT, 'upgrade', [nativeToScVal(Buffer.alloc(32), { type: 'bytes' })]))] });
    expect(codes(viaAuth)).toEqual(['CONTRACT_UPGRADE']);
  });

  it('flags signer and threshold changes on an account', async () => {
    const report = await run({
      changes: [
        {
          key: accountKey(ALICE),
          before: accountEntry(ALICE, 100n),
          after: accountEntry(ALICE, 100n, { signers: [{ key: BOB, weight: 1 }], thresholds: [1, 2, 2, 2] }),
        },
      ],
    });
    expect(report.warnings).toEqual([expect.objectContaining({ code: 'SIGNER_OR_THRESHOLD_CHANGE', severity: 'high' })]);
    expect(report.warnings[0]!.message).toContain('signers and thresholds');
  });

  it('flags an unlimited approve in the auth tree, and not a modest one', async () => {
    const unlimited = await run({
      auth: [authEntry(ALICE, invocation(TOKEN, 'approve', [scAddress(ALICE), scAddress(SPENDER), i128(2n ** 127n - 1n), nativeToScVal(500, { type: 'u32' })]))],
    });
    expect(codes(unlimited)).toEqual(['UNLIMITED_ALLOWANCE']);
    const modest = await run({
      auth: [authEntry(ALICE, invocation(TOKEN, 'approve', [scAddress(ALICE), scAddress(SPENDER), i128(1_000_000n), nativeToScVal(500, { type: 'u32' })]))],
    });
    expect(modest.warnings).toEqual([]);
  });

  it('flags the threshold exactly and not one below it', async () => {
    const at = await run({
      auth: [authEntry(ALICE, invocation(TOKEN, 'approve', [scAddress(ALICE), scAddress(SPENDER), i128(UNLIMITED_ALLOWANCE_THRESHOLD), nativeToScVal(1, { type: 'u32' })]))],
    });
    const below = await run({
      auth: [authEntry(ALICE, invocation(TOKEN, 'approve', [scAddress(ALICE), scAddress(SPENDER), i128(UNLIMITED_ALLOWANCE_THRESHOLD - 1n), nativeToScVal(1, { type: 'u32' })]))],
    });
    expect(codes(at)).toEqual(['UNLIMITED_ALLOWANCE']);
    expect(below.warnings).toEqual([]);
  });

  it('flags an unlimited allowance written to contract storage', async () => {
    const key = allowanceKey(ALICE, SPENDER);
    const report = await run({
      changes: [{ key: dataKey(TOKEN, key), before: null, after: contractDataEntry(TOKEN, key, allowanceValue(2n ** 120n)) }],
    });
    expect(report.warnings).toEqual([expect.objectContaining({ code: 'UNLIMITED_ALLOWANCE', ref: 'state:0' })]);
  });

  it('applies the same boundary to allowances written to storage', async () => {
    const key = allowanceKey(ALICE, SPENDER);
    const write = (amount: bigint) =>
      run({ changes: [{ key: dataKey(TOKEN, key), before: null, after: contractDataEntry(TOKEN, key, allowanceValue(amount)) }] });
    expect(codes(await write(UNLIMITED_ALLOWANCE_THRESHOLD))).toEqual(['UNLIMITED_ALLOWANCE']);
    expect((await write(UNLIMITED_ALLOWANCE_THRESHOLD - 1n)).warnings).toEqual([]);
  });

  it('does not flag a small allowance written to storage', async () => {
    const key = allowanceKey(ALICE, SPENDER);
    const report = await run({
      changes: [{ key: dataKey(TOKEN, key), before: null, after: contractDataEntry(TOKEN, key, allowanceValue(5_000n)) }],
    });
    expect(report.warnings).toEqual([]);
  });

  it('flags a classic account losing funds without having authorized (a clawback)', async () => {
    const report = await run({
      changes: [{ key: trustlineKey(BOB), before: trustlineEntry(BOB, 900n), after: trustlineEntry(BOB, 0n) }],
    });
    expect(report.warnings).toEqual([expect.objectContaining({ code: 'UNEXPECTED_ASSET_OUTFLOW', severity: 'high' })]);
    expect(report.warnings[0]!.message).toContain(BOB);
  });

  it('does not flag an outflow from the transaction source or from a signer who authorized it', async () => {
    const fromSource = await run({
      changes: [{ key: accountKey(SOURCE), before: accountEntry(SOURCE, 500n), after: accountEntry(SOURCE, 100n) }],
    });
    expect(fromSource.warnings).toEqual([]);
    const fromSigner = await run({
      auth: [authEntry(ALICE, invocation(TOKEN, 'transfer', [scAddress(ALICE), scAddress(BOB), i128(400n)]))],
      changes: [{ key: accountKey(ALICE), before: accountEntry(ALICE, 500n), after: accountEntry(ALICE, 100n) }],
    });
    expect(fromSigner.warnings).toEqual([]);
  });

  it('does not treat a contract paying out of its own balance as unexpected', async () => {
    const report = await run({
      changes: [
        { key: dataKey(TOKEN, balanceKey(VAULT)), before: contractDataEntry(TOKEN, balanceKey(VAULT), sacBalance(100n)), after: contractDataEntry(TOKEN, balanceKey(VAULT), sacBalance(0n)) },
      ],
    });
    expect(report.warnings).toEqual([]);
  });

  it('flags any outflow from a watched address, including a contract treasury', async () => {
    const report = await run({
      watch: [VAULT],
      changes: [
        { key: dataKey(TOKEN, balanceKey(VAULT)), before: contractDataEntry(TOKEN, balanceKey(VAULT), sacBalance(100n)), after: contractDataEntry(TOKEN, balanceKey(VAULT), sacBalance(40n)) },
      ],
    });
    expect(report.warnings).toEqual([expect.objectContaining({ code: 'WATCHED_ADDRESS_OUTFLOW', severity: 'medium' })]);
  });

  it('does not flag a watched address that only receives funds', async () => {
    const report = await run({
      watch: [VAULT],
      changes: [{ key: dataKey(TOKEN, balanceKey(VAULT)), before: null, after: contractDataEntry(TOKEN, balanceKey(VAULT), sacBalance(40n)) }],
    });
    expect(report.warnings).toEqual([]);
  });

  it('produces no warnings for an ordinary authorized transfer', async () => {
    const report = await run({
      auth: [authEntry(ALICE, invocation(TOKEN, 'transfer', [scAddress(ALICE), scAddress(BOB), i128(10n)]))],
      changes: [
        { key: trustlineKey(ALICE), before: trustlineEntry(ALICE, 100n), after: trustlineEntry(ALICE, 90n) },
        { key: trustlineKey(BOB), before: trustlineEntry(BOB, 0n), after: trustlineEntry(BOB, 10n) },
      ],
    });
    expect(report.warnings).toEqual([]);
    expect(report.summary).toContain('no warnings');
  });

  it('counts warnings in the summary', async () => {
    const report = await run({ auth: [authEntry(ALICE, invocation(TOKEN, 'set_admin', [scAddress(BOB)]))] });
    expect(report.summary).toContain('1 warning (1 high)');
  });
});

describe('authorization tree and events', () => {
  it('includes the decoded authorization tree from the simulation', async () => {
    const report = await run({ auth: [authEntry(ALICE, invocation(TOKEN, 'transfer', [scAddress(ALICE), scAddress(BOB), i128(10n)]))] });
    expect(report.authorization?.entries).toHaveLength(1);
    expect(report.authorization?.entries[0]!.root).toMatchObject({ contractId: TOKEN, functionName: 'transfer' });
  });

  it('returns null authorization when the call needs none', async () => {
    expect((await run()).authorization).toBeNull();
  });

  it('returns decoded contract events and drops diagnostic ones', async () => {
    const report = await run({
      events: [
        diag('diagnostic', null, [sym('core_metrics')], i128(1n)),
        diag('contract', TOKEN, [sym('transfer'), scAddress(ALICE), scAddress(BOB)], i128(10n)),
      ],
    });
    expect(report.events).toEqual([
      {
        contractId: TOKEN,
        topics: [
          { type: 'symbol', value: 'transfer' },
          { type: 'address', value: ALICE },
          { type: 'address', value: BOB },
        ],
        data: { type: 'i128', value: '10' },
        inSuccessfulContractCall: true,
      },
    ]);
  });

  it('caps events', async () => {
    const events = Array.from({ length: PREFLIGHT_LIMITS.maxEvents + 3 }, () => diag('contract', TOKEN, [sym('e')], i128(1n)));
    const report = await run({ events });
    expect(report.events).toHaveLength(PREFLIGHT_LIMITS.maxEvents);
    expect(report.eventsTruncated).toBe(3);
  });
});

describe('TTL restoration and failed simulations', () => {
  it('reports a restore preamble with the entries to restore and its fee', async () => {
    const report = await run({ restore: { fee: '25000', keys: [dataKey(VAULT, sym('Old'))] } });
    expect(report.status).toBe('restore-required');
    expect(report.restorePreamble).toEqual({
      minResourceFeeStroops: '25000',
      minResourceFeeXlm: '0.0025000',
      entries: [{ entryType: 'contractData', label: `${VAULT} Old` }],
    });
    expect(codes(report)).toContain('RESTORE_REQUIRED');
  });

  it('reports a failed simulation with its error and no diffs', async () => {
    const { svc } = service({ id: '1', latestLedger: 5, events: [], _parsed: true, error: 'HostError: Error(Contract, #3)' });
    const report = await svc.preflight({ xdr: envelope() });
    expect(report).toMatchObject({
      status: 'failed',
      error: 'HostError: Error(Contract, #3)',
      fee: null,
      resources: null,
      stateChanges: [],
      balanceDeltas: [],
      warnings: [],
      latestLedger: 5,
    });
    expect(report.summary).toContain('Simulation failed');
  });

  it('propagates an RPC failure so the route can answer 502', async () => {
    const svc = new SorobanPreflightService({
      simulate: async () => {
        throw new Error('ECONNREFUSED');
      },
      networkPassphrase: Networks.TESTNET,
    });
    await expect(svc.preflight({ xdr: envelope() })).rejects.toThrow('ECONNREFUSED');
  });
});
