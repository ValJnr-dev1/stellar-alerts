import { describe, expect, it } from 'vitest';
import { Keypair } from 'stellar-sdk';
import { muxedAccountResolver } from '@stellar-alerts/shared';
import {
  muxedPayloadFieldsForPayment,
  paymentMatchesSubscription,
  resolveDestinationBaseAccount,
} from './muxed-normalizer';
import type { HorizonPaymentRecord } from '../types/horizon';

const BASE = Keypair.random().publicKey();
const MUXED = muxedAccountResolver.encode(BASE, '420');

function paymentTo(to: string, to_muxed?: string): HorizonPaymentRecord {
  return {
    type: 'payment',
    paging_token: '1',
    created_at: new Date().toISOString(),
    transaction_hash: 'hash',
    amount: '10.0000000',
    asset_type: 'native',
    from: 'GASOMEFROMADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    to,
    to_muxed,
  };
}

describe('muxed-normalizer', () => {
  it('resolves a plain G... destination to itself with no muxed id', () => {
    const record = paymentTo(BASE);
    expect(resolveDestinationBaseAccount(record)).toBe(BASE);
    expect(muxedPayloadFieldsForPayment(record)).toEqual({ muxedAccount: null, muxedId: null });
  });

  it('resolves a muxed to_muxed destination to the base G... account and keeps the virtual id', () => {
    const record = paymentTo(BASE, MUXED);
    expect(resolveDestinationBaseAccount(record)).toBe(BASE);
    expect(muxedPayloadFieldsForPayment(record)).toEqual({ muxedAccount: MUXED, muxedId: '420' });
  });

  it('matches a payment to a muxed watcher subscribed on the base G... account', () => {
    const record = paymentTo(BASE, MUXED);
    expect(paymentMatchesSubscription(record, BASE)).toBe(true);
  });

  it('matches a payment to a watcher subscribed on the exact M... address only', () => {
    const record = paymentTo(BASE, MUXED);
    expect(paymentMatchesSubscription(record, MUXED)).toBe(true);
    expect(paymentMatchesSubscription(paymentTo(BASE), MUXED)).toBe(false);
  });
});
