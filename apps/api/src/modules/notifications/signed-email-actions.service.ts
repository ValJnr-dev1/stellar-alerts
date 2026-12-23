import crypto from 'crypto';

/**
 * Stateless, HMAC-signed one-click email action tokens (#1129).
 *
 * RFC 8058 requires `List-Unsubscribe-Post` recipients to be able to
 * unsubscribe (or, here, snooze) with a single unauthenticated `POST` and
 * no sign-in. A signed token lets `POST /notifications/email-action`
 * verify and act on the request without a session: the token itself
 * carries and authenticates `userId` and `action`, scoped to one user and
 * one action, so it cannot be replayed against a different account or
 * reused for a different action than it was minted for.
 *
 * Modeled on `utils/download-signer.ts`'s signed-link pattern: a labeled
 * HMAC-SHA256 over the token's fields, with `crypto.timingSafeEqual` on
 * verification so neither the secret nor a near-miss signature leaks
 * through timing.
 */

const SIGNING_LABEL = 'email-action:v1';
const SIG_PATTERN = /^[0-9a-f]{64}$/;

export type EmailAction = 'unsubscribe' | 'snooze_24h';

const VALID_ACTIONS: ReadonlySet<EmailAction> = new Set(['unsubscribe', 'snooze_24h']);

export interface EmailActionTokenPayload {
  userId: string;
  action: EmailAction;
  /** Unix seconds the token expires at. */
  expires: number;
}

export interface SignedEmailActionToken extends EmailActionTokenPayload {
  sig: string;
}

function deriveKey(secret: string): Buffer {
  return crypto.createHmac('sha256', secret).update(SIGNING_LABEL).digest();
}

function computeSignature(secret: string, userId: string, action: EmailAction, expires: number): string {
  return crypto
    .createHmac('sha256', deriveKey(secret))
    .update(`${SIGNING_LABEL}:${userId}:${action}:${expires}`)
    .digest('hex');
}

/**
 * Mints a signed, stateless token authorizing `action` for `userId` until
 * `ttlSeconds` from now. Long-lived by design (default 30 days): this token
 * is embedded in an email footer that may sit unread in an inbox for weeks,
 * and the action it authorizes (unsubscribe, snooze) is no more sensitive
 * than the ability to toggle the same setting from the authenticated
 * Settings page already is.
 */
export function mintEmailActionToken(
  secret: string,
  userId: string,
  action: EmailAction,
  ttlSeconds: number = 30 * 24 * 60 * 60,
  now: number = Date.now(),
): SignedEmailActionToken {
  const expires = Math.floor(now / 1000) + ttlSeconds;
  return {
    userId,
    action,
    expires,
    sig: computeSignature(secret, userId, action, expires),
  };
}

export type EmailActionVerification =
  | { status: 'valid'; userId: string; action: EmailAction }
  | { status: 'expired' | 'invalid' };

/**
 * Verifies a token's shape, signature, and expiry. Never throws: a
 * malformed or tampered token is reported as `invalid` so the caller can
 * respond uniformly without distinguishing "bad request" from "bad
 * signature" — a distinction that would otherwise help an attacker probe
 * for which part of a forged token to fix next.
 */
export function verifyEmailActionToken(
  secret: string,
  userId: unknown,
  action: unknown,
  expires: unknown,
  sig: unknown,
  now: number = Date.now(),
): EmailActionVerification {
  if (
    typeof userId !== 'string' ||
    userId.length === 0 ||
    typeof action !== 'string' ||
    !VALID_ACTIONS.has(action as EmailAction) ||
    !Number.isSafeInteger(expires as number) ||
    typeof sig !== 'string' ||
    !SIG_PATTERN.test(sig)
  ) {
    return { status: 'invalid' };
  }

  const typedAction = action as EmailAction;
  const typedExpires = expires as number;

  const expected = Buffer.from(computeSignature(secret, userId, typedAction, typedExpires), 'hex');
  const provided = Buffer.from(sig, 'hex');
  if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
    return { status: 'invalid' };
  }

  if (typedExpires * 1000 <= now) {
    return { status: 'expired' };
  }

  return { status: 'valid', userId, action: typedAction };
}

/**
 * Builds the `action=<action>&userId=...&expires=...&sig=...` query string
 * for the one-click link, so the dispatcher and the route handler construct
 * and parse it the same way.
 */
export function buildEmailActionQuery(token: SignedEmailActionToken): string {
  const params = new URLSearchParams({
    userId: token.userId,
    action: token.action,
    expires: String(token.expires),
    sig: token.sig,
  });
  return params.toString();
}

export interface Rfc8058Headers {
  'List-Unsubscribe': string;
  'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click';
}

/**
 * Builds the RFC 8058 headers for an alert email's unsubscribe action.
 * `baseUrl` must point at the unauthenticated
 * `POST /notifications/email-action` route; `mailto` is deliberately not
 * offered as a fallback here since every target mailbox provider this
 * issue names (Gmail, Apple Mail, Yahoo) requires the HTTPS one-click POST
 * form for sender reputation, and offering a weaker fallback would just
 * give a receiving MTA a second, non-compliant mechanism to pick.
 */
export function buildListUnsubscribeHeaders(secret: string, userId: string, baseUrl: string): Rfc8058Headers {
  const token = mintEmailActionToken(secret, userId, 'unsubscribe');
  const url = `${baseUrl}?${buildEmailActionQuery(token)}`;
  return {
    'List-Unsubscribe': `<${url}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}
