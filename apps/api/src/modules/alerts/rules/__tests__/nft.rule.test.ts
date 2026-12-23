import { describe, it, expect } from 'vitest';
import { Keypair, StrKey } from 'stellar-sdk';
import { NftRule } from '../nft.rule';
import type { NftEvent } from '../../../../workers/watcher/nft-sentinel';

const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const WATCHED = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();

function event(overrides: Partial<NftEvent>): NftEvent {
  return {
    id: 'evt-1',
    kind: 'transfer',
    contractId: CONTRACT,
    collectionName: 'Stellar Apes',
    txHash: 'abc123',
    ledger: 500,
    tokenId: '42',
    from: OTHER,
    to: WATCHED,
    timestamp: 1_700_000_000,
    ...overrides,
  };
}

const rule = new NftRule({ id: 'rule-1', name: 'Watch my apes', watchedAddresses: [WATCHED] });

describe('NftRule', () => {
  it('fires when a monitored wallet receives an NFT and formats the alert', () => {
    const result = rule.evaluate(event({}));
    expect(result.matched).toBe(true);
    expect(result.alert).toMatchObject({
      ruleId: 'rule-1',
      ruleName: 'Watch my apes',
      severity: 'info',
      title: 'NFT received: Stellar Apes #42',
      nft: { tokenId: '42', kind: 'transfer', to: WATCHED, from: OTHER },
    });
    expect(result.alert?.message).toContain('Token 42');
  });

  it('fires when a monitored wallet sends an NFT', () => {
    const result = rule.evaluate(event({ from: WATCHED, to: OTHER }));
    expect(result.matched).toBe(true);
    expect(result.alert?.title).toBe('NFT sent: Stellar Apes #42');
  });

  it('does not fire when no monitored wallet is involved', () => {
    const result = rule.evaluate(event({ from: OTHER, to: Keypair.random().publicKey() }));
    expect(result.matched).toBe(false);
    expect(result.reason).toBe('no monitored wallet involved');
  });

  it('includes transaction and contract explorer links', () => {
    const result = rule.evaluate(event({}));
    expect(result.alert?.links.transaction).toBe('https://stellar.expert/explorer/public/tx/abc123');
    expect(result.alert?.links.contract).toBe(`https://stellar.expert/explorer/public/contract/${CONTRACT}`);
    expect(result.alert?.message).toContain('https://stellar.expert/explorer/public/tx/abc123');
  });

  it('uses the testnet explorer when configured', () => {
    const testnetRule = new NftRule({ id: 'r', name: 'n', watchedAddresses: [WATCHED], network: 'testnet' });
    expect(testnetRule.evaluate(event({})).alert?.links.transaction).toBe(
      'https://stellar.expert/explorer/testnet/tx/abc123',
    );
  });

  it('formats mints and burns with the matching party line and severity', () => {
    const mint = rule.evaluate(event({ kind: 'mint', from: null, to: WATCHED }));
    expect(mint.alert?.title).toBe('NFT minted: Stellar Apes #42');
    expect(mint.alert?.message).toContain(`Minted to ${WATCHED}.`);

    const burn = rule.evaluate(event({ kind: 'burn', from: WATCHED, to: null }));
    expect(burn.alert?.title).toBe('NFT burned: Stellar Apes #42');
    expect(burn.alert?.severity).toBe('warning');
  });

  it('honours event kind and collection filters', () => {
    const filtered = new NftRule({
      id: 'r',
      name: 'n',
      watchedAddresses: [WATCHED],
      eventKinds: ['mint'],
      collectionIds: [CONTRACT],
    });
    expect(filtered.evaluate(event({ kind: 'transfer' })).reason).toBe('event kind not watched');
    expect(filtered.evaluate(event({ kind: 'mint', from: null })).matched).toBe(true);

    const otherCollection = new NftRule({ id: 'r', name: 'n', watchedAddresses: [WATCHED], collectionIds: [OTHER] });
    expect(otherCollection.evaluate(event({})).reason).toBe('collection not watched');
  });
});
