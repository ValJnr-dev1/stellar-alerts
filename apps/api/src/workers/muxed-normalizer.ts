/**
 * Normalizes an incoming Horizon payment record's destination so SEP-0023 muxed
 * (`M...`) payments attribute to the correct underlying `G...` wallet while keeping
 * the 64-bit virtual sub-account id for alert payloads and watcher matching.
 */
import { muxedAccountResolver, type MuxedPayloadFields } from '@stellar-alerts/shared';
import type { HorizonPaymentRecord } from '../types/horizon';

/** The destination's canonical `G...` account id, falling back to the raw `to` field if unresolved. */
export function resolveDestinationBaseAccount(record: HorizonPaymentRecord): string {
  const muxedSource = record.to_muxed ?? record.to;
  const resolved = muxedAccountResolver.resolve(muxedSource);
  return resolved?.baseAccountId ?? record.to;
}

/** The `muxedAccount` / `muxedId` fields to attach to an outgoing alert payload for this payment. */
export function muxedPayloadFieldsForPayment(record: HorizonPaymentRecord): MuxedPayloadFields {
  const muxedSource = record.to_muxed ?? record.to;
  return muxedAccountResolver.payloadFields(muxedSource);
}

/** Whether this payment's destination matches a watcher subscribed to `subscribedAddress` (`G...` or `M...`). */
export function paymentMatchesSubscription(
  record: HorizonPaymentRecord,
  subscribedAddress: string,
): boolean {
  const muxedSource = record.to_muxed ?? record.to;
  return muxedAccountResolver.matches(muxedSource, subscribedAddress);
}
