import { describe, it, expect, vi } from 'vitest';
import { Address, Keypair, StrKey, nativeToScVal } from 'stellar-sdk';
import { NftSentinel, parseNftEvent, type NftCollectionConfig } from '../nft-sentinel';
import type { SorobanEventRecord, SorobanEventSource } from '../bridge-sentinel';

const NFT_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const FUNGIBLE_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 9));
const collections = new Map<string, NftCollectionConfig>([
  [NFT_CONTRACT, { contractId: NFT_CONTRACT, name: 'Stellar Apes' }],
]);

const ALICE = Keypair.random().publicKey();
const BOB = Keypair.random().publicKey();

const sym = (value: string) => nativeToScVal(value, { type: 'symbol' }).toXDR('base64');
const account = (value: string) => new Address(value).toScVal().toXDR('base64');
const u32 = (value: number) => nativeToScVal(value, { type: 'u32' }).toXDR('base64');
const u64 = (value: bigint) => nativeToScVal(value, { type: 'u64' }).toXDR('base64');
const i128 = (value: bigint) => nativeToScVal(value, { type: 'i128' }).toXDR('base64');

function record(overrides: Partial<SorobanEventRecord>): SorobanEventRecord {
  return {
    id: 'evt-1',
    contractId: NFT_CONTRACT,
    txHash: 'tx-1',
    ledger: 100,
    topics: [],
    value: '',
    closedAt: 1_700_000_000,
    ...overrides,
  };
}

describe('parseNftEvent', () => {
  it('decodes a transfer with token id and both parties', () => {
    const event = parseNftEvent(
      record({ topics: [sym('transfer'), account(ALICE), account(BOB)], value: u64(123n) }),
      collections,
    );
    expect(event).toMatchObject({
      kind: 'transfer',
      collectionName: 'Stellar Apes',
      tokenId: '123',
      from: ALICE,
      to: BOB,
      txHash: 'tx-1',
      ledger: 100,
    });
  });

  it('decodes a mint with the receiver and no sender', () => {
    const event = parseNftEvent(record({ topics: [sym('mint'), account(BOB)], value: u32(7) }), collections);
    expect(event).toMatchObject({ kind: 'mint', tokenId: '7', from: null, to: BOB });
  });

  it('decodes a burn with the sender and no receiver', () => {
    const event = parseNftEvent(record({ topics: [sym('burn'), account(ALICE)], value: u32(8) }), collections);
    expect(event).toMatchObject({ kind: 'burn', tokenId: '8', from: ALICE, to: null });
  });

  it('skips events from contracts that are not registered NFT collections', () => {
    const event = parseNftEvent(
      record({ contractId: FUNGIBLE_CONTRACT, topics: [sym('transfer'), account(ALICE), account(BOB)], value: i128(5_000n) }),
      collections,
    );
    expect(event).toBeNull();
  });

  it('skips CAP-67 SAC transfers that carry an asset name topic', () => {
    const event = parseNftEvent(
      record({
        topics: [sym('transfer'), account(ALICE), account(BOB), sym('USDC')],
        value: u64(1n),
      }),
      collections,
    );
    expect(event).toBeNull();
  });

  it('skips a transfer whose data is not a non-negative integer token id', () => {
    const event = parseNftEvent(
      record({ topics: [sym('transfer'), account(ALICE), account(BOB)], value: i128(-1n) }),
      collections,
    );
    expect(event).toBeNull();
  });

  it('skips events it cannot decode instead of guessing', () => {
    expect(parseNftEvent(record({ topics: [sym('transfer'), 'not-xdr', account(BOB)], value: u32(1) }), collections)).toBeNull();
    expect(parseNftEvent(record({ topics: [sym('approve'), account(ALICE), account(BOB)], value: u32(1) }), collections)).toBeNull();
    expect(parseNftEvent(record({ topics: [sym('mint')], value: u32(1) }), collections)).toBeNull();
    expect(parseNftEvent(record({ topics: [sym('mint'), account(BOB)], value: 'garbage' }), collections)).toBeNull();
  });
});

describe('NftSentinel', () => {
  it('emits each decoded event once across polls', async () => {
    const mintRecord = record({ id: 'evt-mint', ledger: 101, topics: [sym('mint'), account(BOB)], value: u32(3) });
    const source: SorobanEventSource = {
      getLatestLedger: vi.fn().mockResolvedValue(100),
      fetchEvents: vi.fn().mockResolvedValue([mintRecord]),
    };
    const onEvent = vi.fn();
    const sentinel = new NftSentinel({ source, collections: [...collections.values()], onEvent });

    const first = await sentinel.poll();
    const second = await sentinel.poll();

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(source.fetchEvents).toHaveBeenLastCalledWith([NFT_CONTRACT], 102);
  });
});
