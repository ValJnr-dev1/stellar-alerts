import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from 'stellar-sdk';
import { describe, expect, it } from 'vitest';
import { diffTxrepEnvelopes, fromTxrep, toTxrep } from '../txrep';

const source = Keypair.random();
const destination = Keypair.random();

function build(operations: ReturnType<typeof Operation.payment>[]) {
  return new TransactionBuilder(new Account(source.publicKey(), '123'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(operations[0])
    .setTimeout(30)
    .build()
    .toXDR();
}

describe('SEP-0011 Txrep codec', () => {
  it.each([
    ['payment', () => Operation.payment({ destination: destination.publicKey(), asset: Asset.native(), amount: '1.25' })],
    ['manage offer', () => Operation.manageSellOffer({ selling: Asset.native(), buying: new Asset('USD', destination.publicKey()), amount: '2', price: '1.5' })],
    ['set options', () => Operation.setOptions({ homeDomain: 'stellar.example' })],
  ])('round trips a %s envelope byte for byte', (_name, operation) => {
    const envelope = build([operation()]);
    expect(fromTxrep(toTxrep(envelope))).toBe(envelope);
  });

  it('reports structured field changes between transaction envelopes', () => {
    const before = build([Operation.payment({ destination: destination.publicKey(), asset: Asset.native(), amount: '1' })]);
    const after = build([Operation.payment({ destination: destination.publicKey(), asset: Asset.native(), amount: '2' })]);
    const diff = diffTxrepEnvelopes(before, after);
    expect(diff.hasChanges).toBe(true);
    expect(diff.changes.some((change) => change.kind === 'changed' && change.key.includes('amount'))).toBe(true);
  });

  it('round trips a fee-bump envelope byte for byte', () => {
    const inner = build([Operation.payment({ destination: destination.publicKey(), asset: Asset.native(), amount: '1' })]);
    const innerTx = TransactionBuilder.fromXDR(inner, Networks.TESTNET) as import('stellar-sdk').Transaction;
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(Keypair.random(), '200', innerTx, Networks.TESTNET).toXDR();
    expect(fromTxrep(toTxrep(feeBump))).toBe(feeBump);
  });
});
