import { type Bytes, bytesToHex, concatBytes, hexToBytes, parseEd25519PublicKey, utf8 } from './encoding';
import type {
  HeaderSource,
  RejectionReason,
  SignatureScheme,
  VerificationResult,
  VerifyOptions,
} from './types';

export const SIGNATURE_HEADER = 'x-stellar-signature';
export const SECONDARY_SIGNATURE_HEADER = 'x-stellar-signature-secondary';
export const ED25519_SIGNATURE_HEADER = 'stellar-ed25519-signature';
export const DEFAULT_TOLERANCE_MS = 300_000;

const MAX_HEADER_LENGTH = 8192;
const MAX_NONCE_LENGTH = 128;
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

/** Reads a header case-insensitively from a `Headers` object or a plain record. */
export function readHeader(headers: HeaderSource, name: string): string | undefined {
  if (typeof (headers as { get?: unknown }).get === 'function') {
    return (headers as { get(n: string): string | null }).get(name) ?? undefined;
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (key.toLowerCase() !== lower) continue;
    return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

interface ParsedHmacHeader {
  timestamp: number;
  nonce: string;
  signature: Bytes;
}

interface ParsedEd25519Header {
  timestamp: number;
  signature: Bytes;
  publicKey?: string;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

function parseTimestamp(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function checkHeaderShape(header: string): string | null {
  if (header.length === 0) return 'empty signature header';
  if (header.length > MAX_HEADER_LENGTH) return 'signature header exceeds maximum length';
  if (CONTROL_CHARS.test(header)) return 'signature header contains control characters';
  return null;
}

/**
 * Parses `t=<unix_ms>[,n=<nonce>],v1=<hex hmac>`, the format written by the
 * platform's webhook signer. Unknown or duplicate segments are rejected rather
 * than ignored so a header cannot smuggle in fields a verifier never checked.
 */
export function parseHmacHeader(header: string): Parsed<ParsedHmacHeader> {
  const shape = checkHeaderShape(header);
  if (shape) return { ok: false, message: shape };

  let timestamp: number | null = null;
  let nonce: string | undefined;
  let signature: string | undefined;

  for (const raw of header.split(',')) {
    const part = raw.trim();
    if (part.startsWith('t=')) {
      if (timestamp !== null) return { ok: false, message: 'duplicate timestamp field' };
      timestamp = parseTimestamp(part.slice(2));
      if (timestamp === null) return { ok: false, message: 'invalid timestamp' };
    } else if (part.startsWith('n=')) {
      if (nonce !== undefined) return { ok: false, message: 'duplicate nonce field' };
      nonce = part.slice(2);
      if (nonce.length > MAX_NONCE_LENGTH) return { ok: false, message: 'nonce too long' };
    } else if (part.startsWith('v1=')) {
      if (signature !== undefined) return { ok: false, message: 'duplicate signature field' };
      signature = part.slice(3);
    } else {
      return { ok: false, message: 'unknown signature header segment' };
    }
  }

  if (timestamp === null || signature === undefined) {
    return { ok: false, message: 'missing required signature fields' };
  }
  const bytes = signature.length === 64 ? hexToBytes(signature) : null;
  if (!bytes) return { ok: false, message: 'signature must be 64 hex characters' };
  return { ok: true, value: { timestamp, nonce: nonce ?? '', signature: bytes } };
}

/** Parses `t=<unix_ms>,s=<128 hex>[,pk=<G...>]` from `Stellar-Ed25519-Signature`. */
export function parseEd25519Header(header: string): Parsed<ParsedEd25519Header> {
  const shape = checkHeaderShape(header);
  if (shape) return { ok: false, message: shape };

  let timestamp: number | null = null;
  let signature: Bytes | null = null;
  let publicKey: string | undefined;

  for (const raw of header.split(',')) {
    const part = raw.trim();
    const eq = part.indexOf('=');
    if (eq <= 0) return { ok: false, message: 'malformed signature segment' };
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    if (key === 't') {
      if (timestamp !== null) return { ok: false, message: 'duplicate timestamp field' };
      timestamp = parseTimestamp(value);
      if (timestamp === null) return { ok: false, message: 'invalid timestamp' };
    } else if (key === 's') {
      if (signature !== null) return { ok: false, message: 'duplicate signature field' };
      signature = value.length === 128 ? hexToBytes(value) : null;
      if (!signature) return { ok: false, message: 'signature must be 128 hex characters' };
    } else if (key === 'pk') {
      publicKey = value;
    } else {
      return { ok: false, message: 'unknown signature header segment' };
    }
  }

  if (timestamp === null || signature === null) {
    return { ok: false, message: 'missing required signature fields' };
  }
  return { ok: true, value: { timestamp, signature, publicKey } };
}

/** Bytes the HMAC covers: `{t}.{n}.{body}`, or `{t}.{body}` when there is no nonce. */
export function buildSigningInput(
  body: Bytes,
  timestamp: number,
  nonce: string,
): Bytes {
  const prefix = nonce ? `${timestamp}.${nonce}.` : `${timestamp}.`;
  return concatBytes(utf8(prefix), body);
}

function sameBytes(a: Bytes, b: Bytes): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function toList(value: string | readonly string[] | undefined): readonly string[] {
  if (value === undefined) return [];
  return typeof value === 'string' ? [value] : value;
}

async function verifyHmac(secret: string, data: Bytes, signature: Bytes): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'raw',
    utf8(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  // SubtleCrypto compares in constant time, so no hand-rolled comparison is needed.
  return crypto.subtle.verify('HMAC', key, signature, data);
}

/**
 * Ed25519 is `Ed25519` in the standard and in current Workers, Deno, Bun and
 * Node. Older Workers builds only know `NODE-ED25519`, so fall back to it.
 */
async function importEd25519(raw: Bytes): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey('raw', raw, { name: 'Ed25519' }, false, ['verify']);
  } catch {
    return await crypto.subtle.importKey(
      'raw',
      raw,
      { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' } as unknown as Algorithm,
      false,
      ['verify'],
    );
  }
}

async function verifyEd25519(
  publicKey: Bytes,
  data: Bytes,
  signature: Bytes,
): Promise<boolean> {
  try {
    const key = await importEd25519(publicKey);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, signature, data);
  } catch {
    return false;
  }
}

const fail = (reason: RejectionReason, message: string): VerificationResult => ({
  valid: false,
  reason,
  message,
});

interface Success {
  scheme: SignatureScheme;
  timestamp: number;
  nonce?: string;
  keyIndex: number;
  /** Stable identifier for replay detection. */
  replayKey: string;
}

type SchemeOutcome = { success: Success } | { failure: VerificationResult } | null;

async function tryHmac(
  options: VerifyOptions,
  secrets: readonly string[],
  body: Bytes,
  now: number,
  toleranceMs: number,
): Promise<SchemeOutcome> {
  const headers = [
    readHeader(options.headers, SIGNATURE_HEADER),
    readHeader(options.headers, SECONDARY_SIGNATURE_HEADER),
  ].filter((value): value is string => value !== undefined && value !== '');
  if (secrets.length === 0 || headers.length === 0) return null;

  let firstFailure: VerificationResult | undefined;
  for (const header of headers) {
    const parsed = parseHmacHeader(header);
    if (!parsed.ok) {
      firstFailure ??= fail('malformed-header', parsed.message);
      continue;
    }
    const { timestamp, nonce, signature } = parsed.value;
    if (Math.abs(now - timestamp) > toleranceMs) {
      firstFailure ??= fail(
        'timestamp-out-of-tolerance',
        `timestamp differs from the current time by more than ${toleranceMs}ms`,
      );
      continue;
    }
    const data = buildSigningInput(body, timestamp, nonce);
    for (let keyIndex = 0; keyIndex < secrets.length; keyIndex++) {
      if (await verifyHmac(secrets[keyIndex]!, data, signature)) {
        return {
          success: {
            scheme: 'hmac-sha256',
            timestamp,
            nonce: nonce || undefined,
            keyIndex,
            replayKey: nonce ? `hmac:n:${nonce}` : `hmac:s:${bytesToHex(signature)}`,
          },
        };
      }
    }
    firstFailure ??= fail('invalid-signature', 'signature does not match any configured secret');
  }
  return { failure: firstFailure ?? fail('invalid-signature', 'signature mismatch') };
}

async function tryEd25519(
  options: VerifyOptions,
  publicKeys: readonly string[],
  body: Bytes,
  now: number,
  toleranceMs: number,
): Promise<SchemeOutcome> {
  const header = readHeader(options.headers, ED25519_SIGNATURE_HEADER);
  if (publicKeys.length === 0 || header === undefined || header === '') return null;

  const parsed = parseEd25519Header(header);
  if (!parsed.ok) return { failure: fail('malformed-header', parsed.message) };
  const { timestamp, signature, publicKey: claimedKey } = parsed.value;

  if (Math.abs(now - timestamp) > toleranceMs) {
    return {
      failure: fail(
        'timestamp-out-of-tolerance',
        `timestamp differs from the current time by more than ${toleranceMs}ms`,
      ),
    };
  }

  const data = concatBytes(utf8(`${timestamp}.`), body);
  const claimedRaw = claimedKey === undefined ? undefined : parseEd25519PublicKey(claimedKey);
  if (claimedKey !== undefined && !claimedRaw) {
    return { failure: fail('malformed-header', 'pk is not a valid Ed25519 public key') };
  }
  for (let keyIndex = 0; keyIndex < publicKeys.length; keyIndex++) {
    const raw = parseEd25519PublicKey(publicKeys[keyIndex]!);
    if (!raw) continue;
    // The header's pk only selects among trusted keys (compared as bytes, so a G...
    // address matches the same key configured as hex); it is never a trust anchor.
    if (claimedRaw && !sameBytes(claimedRaw, raw)) continue;
    if (await verifyEd25519(raw, data, signature)) {
      return {
        success: {
          scheme: 'ed25519',
          timestamp,
          keyIndex,
          replayKey: `ed25519:s:${bytesToHex(signature)}`,
        },
      };
    }
  }
  return { failure: fail('invalid-signature', 'signature does not match any trusted public key') };
}

/**
 * Verifies a Stellar Alerts webhook using only `crypto.subtle`.
 *
 * Supports HMAC-SHA256 (`X-Stellar-Signature`, plus the rotation header
 * `X-Stellar-Signature-Secondary`) and Ed25519 (`Stellar-Ed25519-Signature`).
 * A delivery is accepted when any configured scheme verifies. The function
 * resolves to a result object for every bad delivery; it only throws for
 * programmer errors (no keys configured, a non-positive tolerance).
 */
export async function verifyWebhookSignature(options: VerifyOptions): Promise<VerificationResult> {
  const secrets = toList(options.secrets);
  const publicKeys = toList(options.publicKeys);
  if (secrets.length === 0 && publicKeys.length === 0) {
    throw new TypeError('verifyWebhookSignature needs at least one HMAC secret or Ed25519 public key');
  }
  if (secrets.some((secret) => secret.length === 0)) {
    throw new TypeError('HMAC secrets must be non-empty strings');
  }
  const toleranceMs = options.toleranceMs ?? DEFAULT_TOLERANCE_MS;
  if (!Number.isFinite(toleranceMs) || toleranceMs <= 0) {
    throw new TypeError('toleranceMs must be a positive number');
  }

  const now = options.now ?? Date.now();
  const body: Bytes =
    typeof options.payload === 'string' ? utf8(options.payload) : new Uint8Array(options.payload);

  const outcomes = [
    await tryHmac(options, secrets, body, now, toleranceMs),
    await tryEd25519(options, publicKeys, body, now, toleranceMs),
  ];

  let failure: VerificationResult | undefined;
  for (const outcome of outcomes) {
    if (outcome && 'success' in outcome) {
      return applyReplayProtection(options, outcome.success, toleranceMs);
    }
    if (outcome && 'failure' in outcome) failure ??= outcome.failure;
  }
  return failure ?? fail('missing-signature', 'no signature header for the configured keys');
}

async function applyReplayProtection(
  options: VerifyOptions,
  success: Success,
  toleranceMs: number,
): Promise<VerificationResult> {
  if (options.replayStore) {
    try {
      // A delivery stays acceptable from t - tolerance to t + tolerance.
      const fresh = await options.replayStore.checkAndStore(success.replayKey, toleranceMs * 2);
      if (!fresh) return fail('replayed', 'this delivery has already been processed');
    } catch (error) {
      // Fail closed: if replay state is unknown, refuse rather than risk a duplicate.
      return fail(
        'replay-store-error',
        `replay store failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return {
    valid: true,
    scheme: success.scheme,
    timestamp: success.timestamp,
    nonce: success.nonce,
    keyIndex: success.keyIndex,
  };
}
