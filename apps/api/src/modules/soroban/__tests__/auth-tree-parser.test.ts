import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import {
  Account,
  Address,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from 'stellar-sdk';
import {
  AUTH_TREE_MAX_DEPTH,
  AuthTreeNode,
  AuthTreeParseError,
  HIGH_RISK_FUNCTIONS,
  decodeScVal,
  parseAuthTree,
} from '../auth-tree-parser';
import { authTreeRoutes } from '../auth-tree.routes';

// ── XDR fixture builders ────────────────────────────────────────────────────

const ACCOUNT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
const OTHER_ACCOUNT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
const ROUTER = StrKey.encodeContract(Buffer.alloc(32, 10));
const POOL = StrKey.encodeContract(Buffer.alloc(32, 11));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 12));
const SMART_WALLET = StrKey.encodeContract(Buffer.alloc(32, 13));

function call(
  contractId: string,
  fn: string,
  args: xdr.ScVal[] = [],
  children: xdr.SorobanAuthorizedInvocation[] = [],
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

function addressCreds(address: string, nonce: string, expiration: number, signature = xdr.ScVal.scvVoid()) {
  return xdr.SorobanCredentials.sorobanCredentialsAddress(
    new xdr.SorobanAddressCredentials({
      address: new Address(address).toScAddress(),
      nonce: xdr.Int64.fromString(nonce),
      signatureExpirationLedger: expiration,
      signature,
    }),
  );
}

function entry(credentials: xdr.SorobanCredentials, root: xdr.SorobanAuthorizedInvocation) {
  return new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: root });
}

function accountSignature(publicKey: string): xdr.ScVal {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('public_key'),
        val: xdr.ScVal.scvBytes(StrKey.decodeEd25519PublicKey(publicKey)),
      }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('signature'), val: xdr.ScVal.scvBytes(Buffer.alloc(64, 9)) }),
    ]),
  ]);
}

/** swap(router) → pool.swap → token.transfer : a 3-level DeFi tree. */
function swapTree() {
  return call(
    ROUTER,
    'swap',
    [nativeToScVal(ACCOUNT, { type: 'address' }), nativeToScVal(1_000_000n, { type: 'i128' })],
    [
      call(POOL, 'swap', [nativeToScVal(500n, { type: 'u64' })], [
        call(TOKEN, 'transfer', [
          nativeToScVal(ACCOUNT, { type: 'address' }),
          nativeToScVal(POOL, { type: 'address' }),
          nativeToScVal(1_000_000n, { type: 'i128' }),
        ]),
      ]),
    ],
  );
}

function chain(depth: number): xdr.SorobanAuthorizedInvocation {
  let node = call(TOKEN, 'leaf');
  for (let i = depth - 1; i > 0; i -= 1) node = call(ROUTER, `level_${i}`, [], [node]);
  return node;
}

function envelopeWith(auth: xdr.SorobanAuthorizationEntry[], feeBump = false): xdr.TransactionEnvelope {
  const source = new Account(ACCOUNT, '41');
  const tx = new TransactionBuilder(source, { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: OTHER_ACCOUNT, asset: Asset.native(), amount: '1' }))
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(ROUTER).toScAddress(),
            functionName: 'swap',
            args: [],
          }),
        ),
        auth,
      }),
    )
    .setTimeout(30)
    .build();
  if (!feeBump) return tx.toEnvelope();
  const sponsor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3));
  return TransactionBuilder.buildFeeBumpTransaction(sponsor, '1000', tx, Networks.TESTNET).toEnvelope();
}

function collect(node: AuthTreeNode): AuthTreeNode[] {
  return [node, ...node.children.flatMap(collect)];
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('auth-tree-parser', () => {
  describe('credentials', () => {
    it('decodes sorobanCredentialsSourceAccount', () => {
      const result = parseAuthTree(entry(xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), call(TOKEN, 'mint')));
      expect(result.entries[0].credentials).toEqual({ type: 'sourceAccount' });
    });

    it('decodes address credentials for a G... signer with nonce, expiration and signature summary', () => {
      const e = entry(addressCreds(ACCOUNT, '-9007199254740993', 123456, accountSignature(ACCOUNT)), call(TOKEN, 'mint'));
      const creds = parseAuthTree(e.toXDR('base64')).entries[0].credentials;
      expect(creds).toEqual({
        type: 'address',
        address: ACCOUNT,
        addressType: 'account',
        // Nonces are int64 and must survive as exact strings, not lossy numbers.
        nonce: '-9007199254740993',
        signatureExpirationLedger: 123456,
        signature: { present: true, type: 'vec', count: 1, publicKeys: [ACCOUNT] },
      });
    });

    it('decodes address credentials for a C... smart-wallet signer with an unsigned (void) signature', () => {
      const creds = parseAuthTree(entry(addressCreds(SMART_WALLET, '7', 99), call(TOKEN, 'mint'))).entries[0].credentials;
      expect(creds).toMatchObject({
        type: 'address',
        address: SMART_WALLET,
        addressType: 'contract',
        nonce: '7',
        signatureExpirationLedger: 99,
        signature: { present: false, type: 'void' },
      });
    });
  });

  describe('invocation tree', () => {
    it('maps a nested 3-level tree preserving contract IDs, functions, args, depth and path ids', () => {
      const result = parseAuthTree(entry(addressCreds(ACCOUNT, '1', 10), swapTree()));
      const root = result.entries[0].root;

      expect(root).toMatchObject({ id: '0', depth: 0, kind: 'contractFn', contractId: ROUTER, functionName: 'swap' });
      expect(root.args).toEqual([
        { type: 'address', value: ACCOUNT },
        { type: 'i128', value: '1000000' },
      ]);
      const pool = root.children[0];
      expect(pool).toMatchObject({ id: '0.0', depth: 1, contractId: POOL, functionName: 'swap' });
      expect(pool.args).toEqual([{ type: 'u64', value: '500' }]);
      const transfer = pool.children[0];
      expect(transfer).toMatchObject({ id: '0.0.0', depth: 2, contractId: TOKEN, functionName: 'transfer' });
      expect(transfer.args[1]).toEqual({ type: 'address', value: POOL });

      expect(result.entries[0]).toMatchObject({ nodeCount: 3, maxDepth: 2, truncated: false });
      expect(result.totalNodes).toBe(3);
      expect(result.truncated).toBe(false);
    });

    it('serializes bytes, maps, vectors and bools into JSON-safe values', () => {
      const map = xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('flag'), val: xdr.ScVal.scvBool(true) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('limit'), val: nativeToScVal(2n ** 100n, { type: 'u128' }) }),
      ]);
      const args = [xdr.ScVal.scvBytes(Buffer.from('deadbeef', 'hex')), map, xdr.ScVal.scvVec([xdr.ScVal.scvU32(5)])];
      const root = parseAuthTree(entry(addressCreds(ACCOUNT, '1', 1), call(TOKEN, 'configure', args))).entries[0].root;
      expect(root.args).toEqual([
        { type: 'bytes', value: 'deadbeef' },
        { type: 'map', value: { flag: true, limit: (2n ** 100n).toString() } },
        { type: 'vec', value: [5] },
      ]);
      // Round-trips through JSON without throwing on bigint.
      expect(() => JSON.stringify(root)).not.toThrow();
      expect(decodeScVal(xdr.ScVal.scvVoid())).toEqual({ type: 'void', value: null });
    });

    it('decodes createContract and createContractV2 host function authorizations', () => {
      const wasmHash = Buffer.alloc(32, 0xab);
      const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: new Address(ACCOUNT).toScAddress(), salt: Buffer.alloc(32, 1) }),
      );
      const v1 = new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractHostFn(
          new xdr.CreateContractArgs({ contractIdPreimage: preimage, executable: xdr.ContractExecutable.contractExecutableWasm(wasmHash) }),
        ),
        subInvocations: [],
      });
      const v2 = new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(
          new xdr.CreateContractArgsV2({
            contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAsset(new Asset('USDC', OTHER_ACCOUNT).toXDRObject()),
            executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
            constructorArgs: [xdr.ScVal.scvU32(42)],
          }),
        ),
        subInvocations: [],
      });

      const result = parseAuthTree([entry(addressCreds(ACCOUNT, '1', 1), v1), entry(addressCreds(ACCOUNT, '2', 1), v2)]);
      expect(result.entries[0].root).toMatchObject({
        kind: 'createContract',
        contractId: null,
        functionName: null,
        risk: null,
        createContract: {
          executable: { type: 'wasm', wasmHash: wasmHash.toString('hex') },
          preimage: { type: 'address', address: ACCOUNT, salt: Buffer.alloc(32, 1).toString('hex') },
        },
      });
      expect(result.entries[1].root).toMatchObject({
        kind: 'createContractV2',
        createContract: {
          executable: { type: 'stellarAsset' },
          preimage: { type: 'asset', asset: `USDC:${OTHER_ACCOUNT}` },
          constructorArgs: [{ type: 'u32', value: 42 }],
        },
      });
    });
  });

  describe('depth and size limits', () => {
    it(`stops expanding below depth ${AUTH_TREE_MAX_DEPTH} and flags the truncation`, () => {
      const result = parseAuthTree(entry(addressCreds(ACCOUNT, '1', 1), chain(40)).toXDR('base64'));
      const nodes = collect(result.entries[0].root);
      expect(nodes).toHaveLength(AUTH_TREE_MAX_DEPTH);
      expect(Math.max(...nodes.map((n) => n.depth))).toBe(AUTH_TREE_MAX_DEPTH - 1);
      const deepest = nodes[nodes.length - 1];
      expect(deepest.children).toEqual([]);
      expect(deepest.truncatedChildren).toBe(1);
      expect(result.entries[0].truncated).toBe(true);
      expect(result.truncated).toBe(true);
    });

    it('keeps a tree of exactly the max depth intact', () => {
      const result = parseAuthTree(entry(addressCreds(ACCOUNT, '1', 1), chain(AUTH_TREE_MAX_DEPTH)));
      expect(result.entries[0].nodeCount).toBe(AUTH_TREE_MAX_DEPTH);
      expect(result.truncated).toBe(false);
    });

    it('never lets callers raise the depth limit above the hard cap', () => {
      const result = parseAuthTree(entry(addressCreds(ACCOUNT, '1', 1), chain(40)), { maxDepth: 1000 });
      expect(result.limits.maxDepth).toBe(AUTH_TREE_MAX_DEPTH);
      expect(result.entries[0].nodeCount).toBe(AUTH_TREE_MAX_DEPTH);
    });

    it('caps the total node count across entries', () => {
      const wide = call(ROUTER, 'batch', [], Array.from({ length: 20 }, (_, i) => call(TOKEN, `f${i}`)));
      const result = parseAuthTree([entry(addressCreds(ACCOUNT, '1', 1), wide), entry(addressCreds(ACCOUNT, '2', 1), wide)], {
        maxNodes: 10,
      });
      expect(result.totalNodes).toBe(10);
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0].root.truncatedChildren).toBe(11);
      expect(result.truncated).toBe(true);
    });
  });

  describe('risk flagging', () => {
    it.each(['approve', 'transfer', 'upgrade', 'set_admin'])('flags %s as high risk with a reason', (fn) => {
      const root = parseAuthTree(entry(addressCreds(ACCOUNT, '1', 1), call(TOKEN, fn))).entries[0].root;
      expect(root.risk).toEqual({ level: 'high', reason: HIGH_RISK_FUNCTIONS[fn] });
    });

    it('counts nested high-risk calls and leaves benign calls unflagged', () => {
      const tree = call(ROUTER, 'swap', [], [call(TOKEN, 'approve'), call(POOL, 'deposit', [], [call(TOKEN, 'transfer')])]);
      const result = parseAuthTree(entry(addressCreds(ACCOUNT, '1', 1), tree));
      const flagged = collect(result.entries[0].root).filter((n) => n.risk).map((n) => n.id);
      expect(flagged).toEqual(['0.0', '0.1.0']);
      expect(result.entries[0].highRiskCount).toBe(2);
      expect(result.highRiskCount).toBe(2);
      expect(result.entries[0].root.risk).toBeNull();
    });
  });

  describe('input forms', () => {
    const entries = [
      entry(addressCreds(ACCOUNT, '1', 1), swapTree()),
      entry(xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), call(TOKEN, 'approve')),
    ];

    it('extracts entries from a transaction envelope, recording the operation index', () => {
      const result = parseAuthTree(envelopeWith(entries).toXDR('base64'));
      expect(result.source).toBe('envelope');
      expect(result.entries.map((e) => e.operationIndex)).toEqual([1, 1]);
      expect(result.entries[1].credentials.type).toBe('sourceAccount');
    });

    it('unwraps fee-bump envelopes', () => {
      const result = parseAuthTree(envelopeWith(entries, true));
      expect(result.entries).toHaveLength(2);
      expect(result.highRiskCount).toBe(2);
    });

    it('accepts a list of base64 auth entries', () => {
      const result = parseAuthTree(entries.map((e) => e.toXDR('base64')));
      expect(result.source).toBe('authEntries');
      expect(result.entries).toHaveLength(2);
    });

    it('honours an explicit kind', () => {
      expect(() => parseAuthTree(entries[0].toXDR('base64'), { kind: 'envelope' })).toThrow(AuthTreeParseError);
      expect(parseAuthTree(entries[0].toXDR('base64'), { kind: 'authEntry' }).entries).toHaveLength(1);
    });
  });

  describe('malformed input', () => {
    it.each([
      ['empty string', ''],
      ['non-base64 text', 'not xdr at all!'],
      ['random base64 bytes', Buffer.from('hello world, this is not xdr').toString('base64')],
      ['truncated auth entry', entry(addressCreds(ACCOUNT, '1', 1), swapTree()).toXDR('base64').slice(0, 40)],
    ])('rejects %s with AuthTreeParseError', (_label, input) => {
      expect(() => parseAuthTree(input)).toThrow(AuthTreeParseError);
    });

    it('rejects pathologically nested XDR without crashing the process', () => {
      // Hand-encode the XDR: the SDK's own writer overflows the stack building a tree this deep.
      const fn = xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: new Address(TOKEN).toScAddress(), functionName: 'f', args: [] }),
      ).toXDR();
      const levels = 50_000;
      const one = Buffer.from([0, 0, 0, 1]);
      const parts: Buffer[] = [addressCreds(ACCOUNT, '1', 1).toXDR()];
      for (let i = 0; i < levels - 1; i += 1) parts.push(fn, one);
      parts.push(fn, Buffer.alloc(4));
      const raw = Buffer.concat(parts).toString('base64');
      let result: ReturnType<typeof parseAuthTree> | undefined;
      try {
        result = parseAuthTree(raw);
      } catch (err) {
        expect(err).toBeInstanceOf(AuthTreeParseError);
        return;
      }
      expect(result.entries[0].nodeCount).toBe(AUTH_TREE_MAX_DEPTH);
      expect(result.truncated).toBe(true);
    });
  });
});

describe('auth-tree routes', () => {
  async function buildApp(fetchEnvelope = async (_hash: string) => null as null | { envelope: xdr.TransactionEnvelope; ledger: number }) {
    const app = Fastify();
    await app.register(authTreeRoutes, { skipAuth: true, fetchEnvelope });
    await app.ready();
    return app;
  }

  it('POST /soroban/auth-tree/parse returns the decoded tree', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/soroban/auth-tree/parse',
      payload: { xdr: entry(addressCreds(ACCOUNT, '5', 9), swapTree()).toXDR('base64') },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.entries[0].root.children[0].children[0].functionName).toBe('transfer');
    expect(body.highRiskCount).toBe(1);
    await app.close();
  });

  it('POST /soroban/auth-tree/parse rejects malformed XDR with 400', async () => {
    const app = await buildApp();
    const bad = await app.inject({ method: 'POST', url: '/soroban/auth-tree/parse', payload: { xdr: 'AAAA' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('INVALID_XDR');
    const missing = await app.inject({ method: 'POST', url: '/soroban/auth-tree/parse', payload: {} });
    expect(missing.statusCode).toBe(400);
    await app.close();
  });

  it('GET /soroban/transactions/:hash/auth-tree decodes the fetched envelope', async () => {
    const envelope = envelopeWith([entry(addressCreds(SMART_WALLET, '3', 7), call(TOKEN, 'upgrade'))]);
    const app = await buildApp(async () => ({ envelope, ledger: 1234 }));
    const hash = 'A'.repeat(64);
    const res = await app.inject({ method: 'GET', url: `/soroban/transactions/${hash}/auth-tree` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ txHash: hash.toLowerCase(), ledger: 1234, highRiskCount: 1 });
    await app.close();
  });

  it('GET /soroban/transactions/:hash/auth-tree maps missing, invalid and RPC failures', async () => {
    const missing = await buildApp(async () => null);
    expect((await missing.inject({ method: 'GET', url: `/soroban/transactions/${'b'.repeat(64)}/auth-tree` })).statusCode).toBe(404);
    expect((await missing.inject({ method: 'GET', url: '/soroban/transactions/xyz/auth-tree' })).statusCode).toBe(400);
    await missing.close();

    const failing = await buildApp(async () => {
      throw new Error('rpc down');
    });
    expect((await failing.inject({ method: 'GET', url: `/soroban/transactions/${'c'.repeat(64)}/auth-tree` })).statusCode).toBe(502);
    await failing.close();
  });
});
