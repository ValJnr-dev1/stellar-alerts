/** Why a webhook was rejected. Stable strings, safe to log and switch on. */
export type RejectionReason =
  | 'missing-signature'
  | 'malformed-header'
  | 'timestamp-out-of-tolerance'
  | 'invalid-signature'
  | 'replayed'
  | 'replay-store-error';

export type SignatureScheme = 'hmac-sha256' | 'ed25519';

export type VerificationResult =
  | {
      valid: true;
      scheme: SignatureScheme;
      /** Signing timestamp in Unix milliseconds. */
      timestamp: number;
      nonce?: string;
      /** Index into the `secrets` / `publicKeys` array that verified. */
      keyIndex: number;
    }
  | { valid: false; reason: RejectionReason; message: string };

/**
 * Remembers signatures that already verified so the same delivery cannot be
 * accepted twice. See `MemoryReplayStore`, `createKvReplayStore` and
 * `createRedisReplayStore`.
 */
export interface ReplayStore {
  /**
   * Atomically records `key` for `ttlMs` milliseconds. Resolves `true` when the
   * key was new and `false` when it had already been seen (a replay).
   */
  checkAndStore(key: string, ttlMs: number): boolean | Promise<boolean>;
}

export type HeaderSource =
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>;

export interface VerifyOptions {
  /** The raw request body, exactly as received. Never a re-serialised object. */
  payload: string | Uint8Array;
  headers: HeaderSource;
  /**
   * HMAC-SHA256 secrets. Pass several during rotation: a delivery is valid if
   * any secret verifies either the primary or the secondary signature header.
   */
  secrets?: string | readonly string[];
  /**
   * Trusted Ed25519 public keys (Stellar `G...` addresses or 64-char hex). A
   * `pk=` value inside the header is only ever matched against this list; it is
   * never trusted on its own.
   */
  publicKeys?: string | readonly string[];
  /** Maximum |now - timestamp| in milliseconds. Default 300000 (5 minutes). */
  toleranceMs?: number;
  /** Optional replay protection, consulted only after the signature is valid. */
  replayStore?: ReplayStore;
  /** Override the clock (Unix ms). Intended for tests. */
  now?: number;
}

/** Fields shared by every delivery envelope. */
interface EnvelopeBase<E extends string, D> {
  event: E;
  /** ISO-8601 time the envelope was produced. */
  timestamp: string;
  data: D;
}

export interface PaymentReceivedData {
  paymentId?: string;
  txHash: string;
  walletPublicKey?: string;
  fromAddress?: string;
  asset: string;
  assetIssuer?: string | null;
  amount: string;
  memo?: string;
  receivedAt?: string;
}

export interface SorobanContractEventData {
  txHash?: string;
  contractId: string;
  ledger?: number;
  topic?: string[];
  value?: unknown;
}

export interface MultisigSignatureRequiredData {
  txHash: string;
  accountId: string;
  threshold: number;
  signaturesCollected: number;
}

export type PaymentReceivedEnvelope = EnvelopeBase<'payment.received', PaymentReceivedData>;
export type SorobanContractEventEnvelope = EnvelopeBase<
  'soroban.contract_event',
  SorobanContractEventData
>;
export type MultisigSignatureRequiredEnvelope = EnvelopeBase<
  'multisig.signature_required',
  MultisigSignatureRequiredData
>;

/**
 * Other event names the platform emits. Their `data` is not pinned down by
 * this SDK yet, so it is typed as an open record rather than guessed.
 */
export const OPEN_EVENT_TYPES = [
  'payment.alert',
  'network.protocol_advisory',
  'payment.dispatched',
  'soroban.resource_usage_alert',
  'soroban.resource_saturation',
  'soroban.contract_upgrade',
  'soroban.allowance_risk',
  'soroban.exploit_detected',
  'soroban.reentrancy_exploit_detected',
  'soroban.liquidity_pool_shift',
  'soroban.rent_exhaustion_warning',
  'soroban.protocol_pause_alert',
  'soroban.protocol_pause_transition',
  'security.threat_intel_match',
  'security.address_poisoning',
  'anchor.transfer.status_changed',
  'anchor.transfer.stellar_matched',
  'analytics.impermanent_loss_alert',
  'stellar.sponsorship',
  'trustline.alert',
  'webhook.ping',
  'certification.probe',
] as const;

export type OpenEventType = (typeof OPEN_EVENT_TYPES)[number];
/** One envelope type per open event, so `EnvelopeFor<'payment.alert'>` narrows correctly. */
export type OpenEnvelope = {
  [E in OpenEventType]: EnvelopeBase<E, Record<string, unknown>>;
}[OpenEventType];

/** Every envelope this SDK can narrow, discriminated on `event`. */
export type WebhookEnvelope =
  | PaymentReceivedEnvelope
  | SorobanContractEventEnvelope
  | MultisigSignatureRequiredEnvelope
  | OpenEnvelope;

export type WebhookEventType = WebhookEnvelope['event'];

/** Narrows the union to the envelope for one event type. */
export type EnvelopeFor<E extends WebhookEventType> = Extract<WebhookEnvelope, { event: E }>;
