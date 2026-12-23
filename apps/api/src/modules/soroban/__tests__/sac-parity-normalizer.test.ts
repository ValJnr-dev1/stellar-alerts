import { Asset, Networks, StrKey, nativeToScVal, xdr, Address, MuxedAccount } from 'stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  SacAssetResolver,
  SacParityNormalizer,
  TransferParityGate,
  assetStringFromInstance,
  baseUnitsToDecimal,
  contentKey,
  decimalToBaseUnits,
  operationIndexFromId,
  type CanonicalTransfer,
  type ClassicOperationRecord,
} from '../sac-parity-normalizer';

const g = (n: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const c = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const ISSUER = g(1);
const ALICE = g(2);
const BOB = g(3);
const OTHER_ISSUER = g(4);
const VAULT = c(7);
const TX = 'ab'.repeat(32);
const TX2 = 'cd'.repeat(32);

const USDC = new Asset('USDC', ISSUER);
const USDC_ID = USDC.contractId(Networks.TESTNET);
const NATIVE_ID = Asset.native().contractId(Networks.TESTNET);

const sym = xdr.ScVal.scvSymbol;
const addr = (a: string) => new Address(a).toScVal();
const i128 = (v: bigint) => nativeToScVal(v, { type: 'i128' });
const str = (s: string) => nativeToScVal(s, { type: 'string' });

function normalizer(extra: Partial<ConstructorParameters<typeof SacParityNormalizer>[0]> = {}) {
  return new SacParityNormalizer({ networkPassphrase: Networks.TESTNET, assets: [`USDC:${ISSUER}`], ...extra });
}

const sacEvent = (topics: unknown[], data: unknown, extra: Record<string, unknown> = {}) => ({
  contractId: USDC_ID,
  txHash: TX,
  topics,
  data,
  ...extra,
});

// ── Resolution ──────────────────────────────────────────────────────────────

describe('deterministic SAC contract ids', () => {
  it('matches the well-known native SAC ids on testnet and pubnet', () => {
    expect(Asset.native().contractId(Networks.TESTNET)).toBe('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
    expect(Asset.native().contractId(Networks.PUBLIC)).toBe('CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA');
  });

  it('resolves native and registered assets for the configured network only', () => {
    const testnet = new SacAssetResolver({ networkPassphrase: Networks.TESTNET, assets: [`USDC:${ISSUER}`] });
    const pubnet = new SacAssetResolver({ networkPassphrase: Networks.PUBLIC, assets: [`USDC:${ISSUER}`] });
    expect(testnet.lookup(NATIVE_ID)).toMatchObject({ canonical: 'native', native: true, code: 'XLM', issuer: null });
    expect(testnet.lookup(USDC_ID)).toMatchObject({ canonical: `USDC:${ISSUER}`, code: 'USDC', issuer: ISSUER });
    // Same asset, different network: a different contract id, unknown to the other resolver.
    expect(pubnet.lookup(USDC_ID)).toBeNull();
    expect(pubnet.lookup(USDC.contractId(Networks.PUBLIC))).not.toBeNull();
    expect(USDC.contractId(Networks.PUBLIC)).not.toBe(USDC_ID);
  });

  it('rejects a malformed asset registration', () => {
    const r = new SacAssetResolver({ networkPassphrase: Networks.TESTNET });
    expect(() => r.register('USDC')).toThrow(/Invalid asset/);
    expect(() => r.register(`USDC:not-an-issuer`)).toThrow();
    expect(() => r.register(`USDC:${ISSUER}:extra`)).toThrow();
  });

  it('returns null for an unknown contract without a lookup function', async () => {
    const r = new SacAssetResolver({ networkPassphrase: Networks.TESTNET });
    expect(await r.resolve(VAULT)).toBeNull();
  });
});

describe('on-chain resolution is verified, never trusted', () => {
  const opts = (fetchInstanceAsset: (id: string) => Promise<string | null>, extra = {}) => ({
    networkPassphrase: Networks.TESTNET,
    fetchInstanceAsset,
    ...extra,
  });

  it('looks up an unregistered contract once and remembers the verified answer', async () => {
    const fetch = vi.fn(async () => `USDC:${ISSUER}`);
    const r = new SacAssetResolver(opts(fetch));
    // `new SacAssetResolver` without USDC registered:
    expect(r.lookup(USDC_ID)).toBeNull();
    expect(await r.resolve(USDC_ID)).toMatchObject({ canonical: `USDC:${ISSUER}`, contractId: USDC_ID });
    expect(await r.resolve(USDC_ID)).not.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a contract whose storage claims to be USDC but hashes to a different id', async () => {
    const forger = c(99);
    const r = new SacAssetResolver(opts(async () => `USDC:${ISSUER}`));
    expect(await r.resolve(forger)).toBeNull();
    expect(r.lookup(forger)).toBeNull();
  });

  it('remembers a miss for the negative TTL, then asks again', async () => {
    let now = 1_000;
    const fetch = vi.fn(async () => null);
    const r = new SacAssetResolver(opts(fetch, { negativeTtlMs: 5_000, now: () => now }));
    await r.resolve(VAULT);
    now += 4_999;
    await r.resolve(VAULT);
    expect(fetch).toHaveBeenCalledTimes(1);
    now += 2;
    await r.resolve(VAULT);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('treats a throwing lookup as a miss rather than an error', async () => {
    const r = new SacAssetResolver(opts(async () => {
      throw new Error('rpc down');
    }));
    await expect(r.resolve(VAULT)).resolves.toBeNull();
  });

  it('shares one in-flight lookup between concurrent callers', async () => {
    let release!: (v: string) => void;
    const fetch = vi.fn(() => new Promise<string>((resolve) => (release = resolve)));
    const r = new SacAssetResolver(opts(fetch));
    const a = r.resolve(USDC_ID);
    const b = r.resolve(USDC_ID);
    release(`USDC:${ISSUER}`);
    expect((await a)?.canonical).toBe(`USDC:${ISSUER}`);
    expect((await b)?.canonical).toBe(`USDC:${ISSUER}`);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not look up strings that are not contract ids', async () => {
    const fetch = vi.fn(async () => `USDC:${ISSUER}`);
    const r = new SacAssetResolver(opts(fetch));
    expect(await r.resolve(ALICE)).toBeNull();
    expect(await r.resolve('nonsense')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('assetStringFromInstance', () => {
  const instance = (executable: xdr.ContractExecutable, info?: xdr.ScVal) =>
    xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({
        executable,
        storage: info ? [new xdr.ScMapEntry({ key: sym('AssetInfo'), val: info })] : [],
      }),
    );
  const sac = () => xdr.ContractExecutable.contractExecutableStellarAsset();
  const alphaNum = (variant: string, code: string, issuer: string) =>
    xdr.ScVal.scvVec([
      sym(variant),
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: sym('asset_code'), val: str(code) }),
        new xdr.ScMapEntry({ key: sym('issuer'), val: xdr.ScVal.scvBytes(StrKey.decodeEd25519PublicKey(issuer)) }),
      ]),
    ]);

  it('reads an AlphaNum4 asset', () => {
    expect(assetStringFromInstance(instance(sac(), alphaNum('AlphaNum4', 'USDC', ISSUER)))).toBe(`USDC:${ISSUER}`);
  });

  it('reads an AlphaNum12 asset', () => {
    expect(assetStringFromInstance(instance(sac(), alphaNum('AlphaNum12', 'LONGERCODE', ISSUER)))).toBe(`LONGERCODE:${ISSUER}`);
  });

  it('reads the native asset', () => {
    expect(assetStringFromInstance(instance(sac(), xdr.ScVal.scvVec([sym('Native')])))).toBe('native');
  });

  it('ignores a WASM contract even if it stores an AssetInfo key', () => {
    const wasm = xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 1));
    expect(assetStringFromInstance(instance(wasm, alphaNum('AlphaNum4', 'USDC', ISSUER)))).toBeNull();
  });

  it('returns null without AssetInfo, for other ScVal types and for garbage info', () => {
    expect(assetStringFromInstance(instance(sac()))).toBeNull();
    expect(assetStringFromInstance(xdr.ScVal.scvVoid())).toBeNull();
    expect(assetStringFromInstance(instance(sac(), xdr.ScVal.scvVec([sym('AlphaNum4'), str('nope')])))).toBeNull();
  });
});

// ── Amount helpers ──────────────────────────────────────────────────────────

describe('amount helpers', () => {
  it.each([
    ['25.0000000', 250_000_000n],
    ['0.0000001', 1n],
    ['10.5', 105_000_000n],
    ['7', 70_000_000n],
    ['922337203685.4775807', 9_223_372_036_854_775_807n],
  ])('parses %s', (text, units) => expect(decimalToBaseUnits(text)).toBe(units));

  it.each(['', '-1', '1.', '.5', '1.00000001', '1e3', 'abc', '1,5'])('rejects %j', (text) => {
    expect(decimalToBaseUnits(text)).toBeNull();
  });

  it('round-trips through the decimal form', () => {
    for (const units of [0n, 1n, 9_999_999n, 10_000_000n, 123_456_789_012n]) {
      expect(decimalToBaseUnits(baseUnitsToDecimal(units))).toBe(units);
    }
  });

  it('derives the operation index from a Horizon id (TOID, 1-based operation number)', () => {
    const toid = (ledger: bigint, tx: bigint, op: bigint) => ((ledger << 32n) | (tx << 12n) | op).toString();
    expect(operationIndexFromId(toid(1000n, 3n, 1n))).toBe(0);
    expect(operationIndexFromId(toid(1000n, 3n, 4n))).toBe(3);
    expect(operationIndexFromId(toid(1000n, 3n, 0n))).toBeNull();
    expect(operationIndexFromId(undefined)).toBeNull();
    expect(operationIndexFromId('abc')).toBeNull();
  });
});

// ── SAC events ──────────────────────────────────────────────────────────────

describe('normalizeEvent', () => {
  const n = normalizer();

  it('normalizes a transfer from xdr topics and an i128 amount', async () => {
    const t = await n.normalizeEvent(sacEvent([sym('transfer'), addr(ALICE), addr(BOB)], i128(250_000_000n), { ledger: 55, opIndex: 0, eventIndex: 2 }));
    expect(t).toMatchObject({
      kind: 'transfer',
      source: 'sac-event',
      txHash: TX,
      asset: { canonical: `USDC:${ISSUER}`, contractId: USDC_ID },
      from: ALICE,
      to: BOB,
      amount: '250000000',
      amountDecimal: '25.0000000',
      ledger: 55,
      opIndex: 0,
      eventIndex: 2,
    });
  });

  it('accepts already-decoded topics and a bigint or numeric-string amount', async () => {
    const a = await n.normalizeEvent(sacEvent(['transfer', ALICE, BOB], 5n));
    const b = await n.normalizeEvent(sacEvent([{ symbol: 'transfer' }, ALICE, BOB], '5'));
    expect(a).toMatchObject({ from: ALICE, to: BOB, amount: '5' });
    expect(b).toMatchObject({ from: ALICE, to: BOB, amount: '5' });
  });

  it('reads a muxed destination id from the data map (Protocol 23)', async () => {
    const data = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: sym('amount'), val: i128(100n) }),
      new xdr.ScMapEntry({ key: sym('to_muxed_id'), val: nativeToScVal(42n, { type: 'u64' }) }),
    ]);
    const t = await n.normalizeEvent(sacEvent([sym('transfer'), addr(ALICE), addr(BOB)], data));
    expect(t).toMatchObject({ amount: '100', toMuxedId: '42', to: BOB });
  });

  it('reduces a muxed M... address in the topics to its base account and id', async () => {
    const muxed = new MuxedAccount(new (await import('stellar-sdk')).Account(BOB, '1'), '77').accountId();
    const t = await n.normalizeEvent(sacEvent(['transfer', ALICE, muxed], 1n));
    expect(t).toMatchObject({ to: BOB, toMuxedId: '77' });
  });

  it('normalizes mint, burn, clawback and set_authorized', async () => {
    expect(await n.normalizeEvent(sacEvent([sym('mint'), addr(ISSUER), addr(ALICE)], i128(9n)))).toMatchObject({
      kind: 'mint', admin: ISSUER, to: ALICE, from: null, amount: '9',
    });
    expect(await n.normalizeEvent(sacEvent([sym('burn'), addr(ALICE)], i128(4n)))).toMatchObject({
      kind: 'burn', from: ALICE, to: null, amount: '4',
    });
    expect(await n.normalizeEvent(sacEvent([sym('clawback'), addr(ISSUER), addr(ALICE)], i128(3n)))).toMatchObject({
      kind: 'clawback', admin: ISSUER, from: ALICE, amount: '3',
    });
    expect(await n.normalizeEvent(sacEvent([sym('set_authorized'), addr(ISSUER), addr(ALICE)], xdr.ScVal.scvBool(false)))).toMatchObject({
      kind: 'set_authorized', admin: ISSUER, to: ALICE, authorized: false, amount: null, amountDecimal: null,
    });
  });

  it('works for the native asset contract', async () => {
    const t = await n.normalizeEvent({ contractId: NATIVE_ID, txHash: TX, topics: ['transfer', ALICE, BOB], data: 10_000_000n });
    expect(t).toMatchObject({ asset: { canonical: 'native', code: 'XLM' }, amountDecimal: '1.0000000' });
  });

  it('accepts a CAP-67 asset-name 4th topic that agrees with the contract', async () => {
    const t = await n.normalizeEvent(sacEvent([sym('transfer'), addr(ALICE), addr(BOB), str(`USDC:${ISSUER}`)], i128(1n)));
    expect(t).not.toBeNull();
  });

  it('rejects an event whose 4th topic names a different asset than its contract', async () => {
    const t = await n.normalizeEvent(sacEvent([sym('transfer'), addr(ALICE), addr(BOB), str(`USDC:${OTHER_ISSUER}`)], i128(1n)));
    expect(t).toBeNull();
  });

  it('ignores events from contracts that are not a classic-asset SAC', async () => {
    expect(await n.normalizeEvent(sacEvent(['transfer', ALICE, BOB], 1n, { contractId: VAULT }))).toBeNull();
  });

  it.each([
    ['unknown action', ['approve', ALICE, BOB], 1n],
    ['missing recipient', ['transfer', ALICE], 1n],
    ['negative amount', ['transfer', ALICE, BOB], -5n],
    ['non-numeric amount', ['transfer', ALICE, BOB], 'lots'],
    ['bad address', ['transfer', 'not-an-address', BOB], 1n],
    ['non-boolean set_authorized', ['set_authorized', ISSUER, ALICE], 1n],
    ['empty topics', [], 1n],
  ])('returns null for %s', async (_name, topics, data) => {
    expect(await n.normalizeEvent(sacEvent(topics as unknown[], data))).toBeNull();
  });
});

// ── Classic operations ──────────────────────────────────────────────────────

describe('normalizeClassicOperation', () => {
  const n = normalizer();
  const op = (o: Partial<ClassicOperationRecord>): ClassicOperationRecord => ({ type: 'payment', transaction_hash: TX, ...o });

  it('maps a credit payment to a transfer, with its op index from the id', () => {
    const id = ((1000n << 32n) | (1n << 12n) | 2n).toString();
    const [t] = n.normalizeClassicOperation(op({ id, from: ALICE, to: BOB, amount: '25.0000000', asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER, to_muxed_id: '9' }));
    expect(t).toMatchObject({
      kind: 'transfer', source: 'classic', from: ALICE, to: BOB, amount: '250000000', amountDecimal: '25.0000000',
      opIndex: 1, eventIndex: null, toMuxedId: '9', asset: { canonical: `USDC:${ISSUER}`, contractId: USDC_ID },
    });
  });

  it('maps a native payment', () => {
    const [t] = n.normalizeClassicOperation(op({ from: ALICE, to: BOB, amount: '1.5', asset_type: 'native' }));
    expect(t).toMatchObject({ kind: 'transfer', asset: { canonical: 'native', contractId: NATIVE_ID }, amount: '15000000' });
  });

  it('treats a payment from the issuer as a mint and a payment to the issuer as a burn', () => {
    const asset = { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER, amount: '2' };
    expect(n.normalizeClassicOperation(op({ ...asset, from: ISSUER, to: ALICE }))[0]).toMatchObject({ kind: 'mint', admin: ISSUER, to: ALICE, from: null });
    expect(n.normalizeClassicOperation(op({ ...asset, from: ALICE, to: ISSUER }))[0]).toMatchObject({ kind: 'burn', from: ALICE, to: null });
  });

  it('maps create_account to a native transfer from the funder', () => {
    expect(n.normalizeClassicOperation(op({ type: 'create_account', funder: ALICE, account: BOB, starting_balance: '10.0000000' }))[0]).toMatchObject({
      kind: 'transfer', asset: { canonical: 'native' }, from: ALICE, to: BOB, amount: '100000000',
    });
  });

  it('maps clawback, with the source account as admin', () => {
    expect(
      n.normalizeClassicOperation(op({ type: 'clawback', source_account: ISSUER, from: ALICE, amount: '3', asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER }))[0],
    ).toMatchObject({ kind: 'clawback', admin: ISSUER, from: ALICE, amount: '30000000' });
  });

  it('maps trust-line authorization changes from set_trust_line_flags and allow_trust', () => {
    const asset = { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER, trustor: ALICE, source_account: ISSUER };
    expect(n.normalizeClassicOperation(op({ ...asset, type: 'set_trust_line_flags', set_flags_s: ['authorized'] }))[0]).toMatchObject({ kind: 'set_authorized', to: ALICE, authorized: true });
    expect(n.normalizeClassicOperation(op({ ...asset, type: 'set_trust_line_flags', clear_flags_s: ['authorized'] }))[0]).toMatchObject({ authorized: false });
    expect(n.normalizeClassicOperation(op({ ...asset, type: 'allow_trust', authorize: true }))[0]).toMatchObject({ authorized: true });
    expect(n.normalizeClassicOperation(op({ ...asset, type: 'allow_trust', authorize: false }))[0]).toMatchObject({ authorized: false });
  });

  it('ignores trust-line flag changes that do not touch authorization', () => {
    const asset = { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER, trustor: ALICE };
    expect(n.normalizeClassicOperation(op({ ...asset, type: 'set_trust_line_flags', set_flags_s: ['authorized_to_maintain_liabilites'] }))).toEqual([]);
  });

  it.each([
    ['a path payment', { type: 'path_payment_strict_send', from: ALICE, to: BOB, amount: '1' }],
    ['an unknown type', { type: 'manage_data' }],
    ['a payment without an amount', { from: ALICE, to: BOB, asset_type: 'native' }],
    ['an invalid amount', { from: ALICE, to: BOB, amount: 'x', asset_type: 'native' }],
    ['an invalid asset', { from: ALICE, to: BOB, amount: '1', asset_type: 'credit_alphanum4', asset_code: 'TOOLONGCODE123456', asset_issuer: ISSUER }],
    ['a record without a transaction hash', { transaction_hash: undefined, from: ALICE, to: BOB, amount: '1', asset_type: 'native' }],
  ])('returns nothing for %s', (_name, partial) => {
    expect(n.normalizeClassicOperation(op(partial as Partial<ClassicOperationRecord>))).toEqual([]);
  });
});

// ── Parity: a classic payment and its SAC event are the same movement ───────

describe('classic ↔ SAC parity', () => {
  const classicRecord = {
    type: 'payment', transaction_hash: TX, from: ALICE, to: BOB, amount: '25.0000000',
    asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER,
  };
  const sacRecord = {
    type: 'contract_event', contractId: USDC_ID, transaction_hash: TX,
    topic: [sym('transfer'), addr(ALICE), addr(BOB)], value: i128(250_000_000n),
  };

  it('produces identical content keys for the two layers', async () => {
    const n = normalizer();
    const [classic] = await n.normalizeRecord(classicRecord);
    const [sac] = await n.normalizeRecord(sacRecord);
    expect(contentKey(classic!)).toBe(contentKey(sac!));
    expect(classic!.source).toBe('classic');
    expect(sac!.source).toBe('sac-event');
  });

  it('alerts once when the classic record arrives first', async () => {
    const n = normalizer();
    expect((await n.admit(classicRecord, 'w1')).admit).toBe(true);
    expect(await n.admit(sacRecord, 'w1')).toMatchObject({ admit: false, reason: 'dual-emission' });
  });

  it('alerts once when the SAC event arrives first', async () => {
    const n = normalizer();
    expect((await n.admit(sacRecord, 'w1')).admit).toBe(true);
    expect(await n.admit(classicRecord, 'w1')).toMatchObject({ admit: false, reason: 'dual-emission' });
  });

  it('keeps wallets independent: each watched wallet still gets its alert', async () => {
    const n = normalizer();
    expect((await n.admit(classicRecord, 'sender-wallet')).admit).toBe(true);
    expect((await n.admit(classicRecord, 'receiver-wallet')).admit).toBe(true);
    expect((await n.admit(sacRecord, 'receiver-wallet')).admit).toBe(false);
  });

  it('does not let one wallet\'s classic sighting suppress another wallet\'s SAC event', async () => {
    const n = normalizer();
    expect((await n.admit(classicRecord, 'wallet-a')).admit).toBe(true);
    expect((await n.admit(sacRecord, 'wallet-b')).admit).toBe(true);
  });

  it('does not merge different transactions, amounts or assets', async () => {
    const n = normalizer();
    await n.admit(classicRecord, 'w');
    expect((await n.admit({ ...sacRecord, transaction_hash: TX2 }, 'w')).admit).toBe(true);
    expect((await n.admit({ ...sacRecord, value: i128(1n) }, 'w')).admit).toBe(true);
    expect((await n.admit({ ...sacRecord, contractId: NATIVE_ID }, 'w')).admit).toBe(true);
  });

  it('matches the mint a classic issuer payment emits as a SAC mint event', async () => {
    const n = normalizer();
    const classicMint = { ...classicRecord, from: ISSUER, to: ALICE };
    const sacMint = { ...sacRecord, topic: [sym('mint'), addr(ISSUER), addr(ALICE)] };
    expect((await n.admit(classicMint, 'w')).admit).toBe(true);
    expect((await n.admit(sacMint, 'w')).admit).toBe(false);
  });

  it('admits records it cannot interpret, so it only ever suppresses a proven duplicate', async () => {
    const n = normalizer();
    expect((await n.admit({ type: 'manage_data', transaction_hash: TX })).admit).toBe(true);
    expect((await n.admit({ ...classicRecord, transaction_hash: 'not-a-hash' }, 'w')).admit).toBe(true);
    expect((await n.admit({ ...classicRecord, transaction_hash: 'not-a-hash' }, 'w')).admit).toBe(true);
    expect((await n.admit({ ...sacRecord, contractId: VAULT }, 'w')).admit).toBe(true);
    expect((await n.admit({ ...sacRecord, contractId: VAULT }, 'w')).admit).toBe(true);
  });
});

// ── Gate ────────────────────────────────────────────────────────────────────

function transfer(source: 'classic' | 'sac-event', over: Partial<CanonicalTransfer> = {}): CanonicalTransfer {
  const n = normalizer();
  return {
    kind: 'transfer', source, txHash: TX, opIndex: null, eventIndex: null, ledger: null,
    asset: n.resolver.register(`USDC:${ISSUER}`), from: ALICE, to: BOB, admin: null,
    amount: '100', amountDecimal: '0.0000100', authorized: null, toMuxedId: null, ...over,
  };
}

describe('TransferParityGate', () => {
  it('counts one movement however many layers report it', async () => {
    const gate = new TransferParityGate();
    expect((await gate.admit(transfer('classic'))).fresh).toBe(true);
    expect((await gate.admit(transfer('sac-event'))).fresh).toBe(false);
  });

  it('still alerts twice for two genuinely identical operations in one transaction', async () => {
    const gate = new TransferParityGate();
    const results = [
      await gate.admit(transfer('classic')),
      await gate.admit(transfer('classic')),
      await gate.admit(transfer('sac-event')),
      await gate.admit(transfer('sac-event')),
    ];
    expect(results.map((r) => r.fresh)).toEqual([true, true, false, false]);
  });

  it('fires for the extra movement when one layer reports more than the other', async () => {
    const gate = new TransferParityGate();
    const results = [
      await gate.admit(transfer('classic')),
      await gate.admit(transfer('sac-event')),
      await gate.admit(transfer('sac-event')), // a second SAC-only transfer (e.g. from a contract call)
    ];
    expect(results.map((r) => r.fresh)).toEqual([true, false, true]);
  });

  it('treats a re-delivery of the same operation/event as a redelivery when ids are known', async () => {
    const gate = new TransferParityGate();
    expect((await gate.admit(transfer('sac-event', { opIndex: 0, eventIndex: 1 }))).fresh).toBe(true);
    expect(await gate.admit(transfer('sac-event', { opIndex: 0, eventIndex: 1 }))).toMatchObject({ fresh: false, reason: 'redelivery' });
    // A different event index in the same op is a second movement.
    expect((await gate.admit(transfer('sac-event', { opIndex: 0, eventIndex: 2 }))).fresh).toBe(true);
  });

  it('release() undoes a sighting whose processing failed, so the other layer can deliver it', async () => {
    const gate = new TransferParityGate();
    const first = await gate.admit(transfer('classic'));
    first.release();
    expect((await gate.admit(transfer('sac-event'))).fresh).toBe(true);
  });

  it('release() is idempotent and frees a redelivery identity', async () => {
    const gate = new TransferParityGate();
    const first = await gate.admit(transfer('classic', { opIndex: 3 }));
    first.release();
    first.release();
    expect((await gate.admit(transfer('classic', { opIndex: 3 }))).fresh).toBe(true);
    expect((await gate.admit(transfer('sac-event'))).fresh).toBe(false);
  });

  it('forgets a transaction after the ttl and evicts beyond the cap', async () => {
    let now = 0;
    const gate = new TransferParityGate({ ttlMs: 1_000, maxTransactions: 2, now: () => now });
    await gate.admit(transfer('classic', { txHash: 'a'.repeat(64) }));
    await gate.admit(transfer('classic', { txHash: 'b'.repeat(64) }));
    await gate.admit(transfer('classic', { txHash: 'c'.repeat(64) }));
    expect(gate.size).toBe(2);
    now = 5_000;
    expect((await gate.admit(transfer('sac-event', { txHash: 'c'.repeat(64) }))).fresh).toBe(true);
  });

  it('defers to a shared claim store so replicas split across layers still fire once', async () => {
    const claimed = new Set<string>();
    const store = { claim: async (key: string) => (claimed.has(key) ? false : (claimed.add(key), true)) };
    const replicaA = new TransferParityGate({ store });
    const replicaB = new TransferParityGate({ store });
    expect((await replicaA.admit(transfer('classic'))).fresh).toBe(true);
    expect(await replicaB.admit(transfer('sac-event'))).toMatchObject({ fresh: false, reason: 'dual-emission' });
  });

  it('keeps ordinals distinct in the claim store so two real movements both fire', async () => {
    const claimed = new Set<string>();
    const store = { claim: async (key: string) => (claimed.has(key) ? false : (claimed.add(key), true)) };
    const gate = new TransferParityGate({ store });
    expect((await gate.admit(transfer('classic'))).fresh).toBe(true);
    expect((await gate.admit(transfer('classic'))).fresh).toBe(true);
    expect(claimed.size).toBe(2);
  });

  it('differs on kind, asset, parties, amount and authorization', () => {
    const base = transfer('classic');
    const keys = new Set([
      contentKey(base),
      contentKey({ ...base, kind: 'mint' }),
      contentKey({ ...base, from: BOB }),
      contentKey({ ...base, to: ALICE }),
      contentKey({ ...base, amount: '101' }),
      contentKey({ ...base, authorized: true }),
      contentKey({ ...base, asset: normalizer().resolver.register('native') }),
    ]);
    expect(keys.size).toBe(7);
  });

  it('ignores the muxed id and admin, which not every layer reports', () => {
    const base = transfer('classic');
    expect(contentKey({ ...base, toMuxedId: '5', admin: ISSUER })).toBe(contentKey(base));
  });
});
