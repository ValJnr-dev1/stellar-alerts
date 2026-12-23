import { describe, expect, it } from 'vitest';
import { Keypair, StrKey } from 'stellar-sdk';
import {
  PRE_AUTH_EXPIRY_WARNING_SECONDS,
  PreAuthTxSentinel,
  extractPreAuthSigner,
  isPreAuthTxStrKey,
  preAuthKeyFromTxHash,
} from '../preauth-tx-sentinel';

const ACCOUNT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4)).publicKey();
const OTHER_ACCOUNT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5)).publicKey();
const TX_HASH = Buffer.alloc(32, 7).toString('hex');
const OTHER_HASH = Buffer.alloc(32, 9).toString('hex');
const PRE_AUTH_KEY = preAuthKeyFromTxHash(TX_HASH);

describe('PreAuthTxSentinel (#1032)', () => {
  describe('T... signer extraction from set_options', () => {
    it('extracts a T... signer from a Horizon set_options record', () => {
      expect(extractPreAuthSigner({ signer_key: PRE_AUTH_KEY, signer_weight: 1 })).toEqual({
        preAuthKey: PRE_AUTH_KEY,
        weight: 1,
      });
    });

    it('reports weight 0 so a removal can be recognised', () => {
      expect(extractPreAuthSigner({ signerKey: PRE_AUTH_KEY, signerWeight: 0 })).toEqual({
        preAuthKey: PRE_AUTH_KEY,
        weight: 0,
      });
    });

    it('ignores ed25519 G... signers and malformed keys', () => {
      expect(extractPreAuthSigner({ signer_key: OTHER_ACCOUNT, signer_weight: 1 })).toBeNull();
      expect(extractPreAuthSigner({ signer_key: 'T' + 'A'.repeat(55), signer_weight: 1 })).toBeNull();
      expect(extractPreAuthSigner({ signer_weight: 1 })).toBeNull();
    });

    it('recognises the T... StrKey and rejects a corrupted checksum', () => {
      expect(isPreAuthTxStrKey(PRE_AUTH_KEY)).toBe(true);
      expect(isPreAuthTxStrKey(OTHER_ACCOUNT)).toBe(false);
      const corrupted = PRE_AUTH_KEY.slice(0, -1) + (PRE_AUTH_KEY.endsWith('A') ? 'B' : 'A');
      expect(isPreAuthTxStrKey(corrupted)).toBe(false);
      expect(StrKey.decodePreAuthTx(PRE_AUTH_KEY).toString('hex')).toBe(TX_HASH);
    });

    it('rejects a transaction hash that is not 32 bytes of hex', () => {
      expect(() => preAuthKeyFromTxHash('abcd')).toThrow('32 bytes');
    });
  });

  describe('signer lifecycle', () => {
    it('starts tracking when a pre-auth signer is added', () => {
      const sentinel = new PreAuthTxSentinel();
      const alerts = sentinel.observeSetOptions(ACCOUNT, { signer_key: PRE_AUTH_KEY, signer_weight: 1 });

      expect(alerts).toEqual([
        expect.objectContaining({ type: 'signer_added', severity: 'info', accountId: ACCOUNT, preAuthKey: PRE_AUTH_KEY }),
      ]);
      expect(sentinel.pending(ACCOUNT)).toHaveLength(1);
    });

    it('warns when a pending pre-auth signer is removed before execution', () => {
      const sentinel = new PreAuthTxSentinel();
      sentinel.observeSetOptions(ACCOUNT, { signer_key: PRE_AUTH_KEY, signer_weight: 1 });
      const alerts = sentinel.observeSetOptions(ACCOUNT, { signer_key: PRE_AUTH_KEY, signer_weight: 0 });

      expect(alerts).toEqual([expect.objectContaining({ type: 'signer_removed', severity: 'warning' })]);
      expect(sentinel.get(ACCOUNT, PRE_AUTH_KEY)?.status).toBe('removed');
    });

    it('stays silent when the signer was already consumed by execution', () => {
      const sentinel = new PreAuthTxSentinel();
      sentinel.registerPreAuthTx({ accountId: ACCOUNT, txHash: TX_HASH, txSequence: '101' });
      sentinel.observeTransaction({ accountId: ACCOUNT, txHash: TX_HASH, sequence: '101' });

      expect(sentinel.observeSetOptions(ACCOUNT, { signer_key: PRE_AUTH_KEY, signer_weight: 0 })).toEqual([]);
    });
  });

  describe('sequence bump invalidation', () => {
    it('alerts critically when an unexpected transaction moves the sequence past the pre-auth sequence', () => {
      const sentinel = new PreAuthTxSentinel();
      sentinel.registerPreAuthTx({ accountId: ACCOUNT, txHash: TX_HASH, txSequence: '101' });
      const alerts = sentinel.observeTransaction({ accountId: ACCOUNT, txHash: OTHER_HASH, sequence: '101' });

      expect(alerts).toEqual([
        expect.objectContaining({ type: 'invalidated_by_sequence_bump', severity: 'critical', txHash: TX_HASH }),
      ]);
      expect(sentinel.get(ACCOUNT, PRE_AUTH_KEY)?.status).toBe('invalidated');
    });

    it('alerts when a bump_sequence operation jumps past the pre-auth sequence', () => {
      const sentinel = new PreAuthTxSentinel();
      sentinel.registerPreAuthTx({ accountId: ACCOUNT, txHash: TX_HASH, txSequence: '101' });
      const alerts = sentinel.observeBumpSequence(ACCOUNT, '500');

      expect(alerts).toEqual([expect.objectContaining({ type: 'invalidated_by_sequence_bump', severity: 'critical' })]);
    });

    it('does not invalidate on a lower sequence or a different account', () => {
      const sentinel = new PreAuthTxSentinel();
      sentinel.registerPreAuthTx({ accountId: ACCOUNT, txHash: TX_HASH, txSequence: '101' });

      expect(sentinel.observeTransaction({ accountId: ACCOUNT, txHash: OTHER_HASH, sequence: '100' })).toEqual([]);
      expect(sentinel.observeTransaction({ accountId: OTHER_ACCOUNT, txHash: OTHER_HASH, sequence: '900' })).toEqual([]);
      expect(sentinel.get(ACCOUNT, PRE_AUTH_KEY)?.status).toBe('pending');
    });

    it('marks the matching transaction as consumed rather than invalidated', () => {
      const sentinel = new PreAuthTxSentinel();
      sentinel.registerPreAuthTx({ accountId: ACCOUNT, txHash: TX_HASH, txSequence: '101' });
      const alerts = sentinel.observeTransaction({ accountId: ACCOUNT, txHash: TX_HASH, sequence: '101' });

      expect(alerts).toEqual([expect.objectContaining({ type: 'consumed', severity: 'info' })]);
      expect(sentinel.get(ACCOUNT, PRE_AUTH_KEY)?.status).toBe('consumed');
    });
  });

  describe('one-hour expiry warning', () => {
    const MAX_TIME = 1_700_000_000;

    it('warns once when the timebound is one hour away', () => {
      const sentinel = new PreAuthTxSentinel();
      sentinel.registerPreAuthTx({ accountId: ACCOUNT, txHash: TX_HASH, txSequence: '101', maxTime: MAX_TIME });

      expect(sentinel.checkTimebounds(MAX_TIME - PRE_AUTH_EXPIRY_WARNING_SECONDS - 1)).toEqual([]);
      const first = sentinel.checkTimebounds(MAX_TIME - PRE_AUTH_EXPIRY_WARNING_SECONDS);
      expect(first).toEqual([expect.objectContaining({ type: 'expiry_warning', severity: 'warning', txHash: TX_HASH })]);
      expect(sentinel.checkTimebounds(MAX_TIME - 60)).toEqual([]);
    });

    it('reports expiry once maxTime has passed', () => {
      const sentinel = new PreAuthTxSentinel();
      sentinel.registerPreAuthTx({ accountId: ACCOUNT, txHash: TX_HASH, txSequence: '101', maxTime: MAX_TIME });
      const alerts = sentinel.checkTimebounds(MAX_TIME);

      expect(alerts).toEqual([expect.objectContaining({ type: 'expired' })]);
      expect(sentinel.get(ACCOUNT, PRE_AUTH_KEY)?.status).toBe('expired');
    });

    it('never warns about an unbounded transaction (maxTime 0)', () => {
      const sentinel = new PreAuthTxSentinel();
      sentinel.registerPreAuthTx({ accountId: ACCOUNT, txHash: TX_HASH, txSequence: '101', maxTime: 0 });
      expect(sentinel.checkTimebounds(MAX_TIME * 10)).toEqual([]);
    });
  });
});
