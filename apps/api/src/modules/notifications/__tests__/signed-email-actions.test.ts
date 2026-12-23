import { describe, it, expect } from 'vitest';
import {
  mintEmailActionToken,
  verifyEmailActionToken,
  buildEmailActionQuery,
  buildListUnsubscribeHeaders,
} from '../signed-email-actions.service';

const SECRET = 'test-secret';
const NOW = Date.UTC(2026, 8, 25, 12, 0, 0);

describe('signed-email-actions.service (#1129)', () => {
  it('round-trips a freshly minted unsubscribe token as valid', () => {
    const token = mintEmailActionToken(SECRET, 'user-1', 'unsubscribe', 3600, NOW);

    expect(token.sig).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyEmailActionToken(SECRET, token.userId, token.action, token.expires, token.sig, NOW)).toEqual({
      status: 'valid',
      userId: 'user-1',
      action: 'unsubscribe',
    });
  });

  it('round-trips a snooze_24h token', () => {
    const token = mintEmailActionToken(SECRET, 'user-2', 'snooze_24h', 3600, NOW);
    expect(verifyEmailActionToken(SECRET, token.userId, token.action, token.expires, token.sig, NOW)).toEqual({
      status: 'valid',
      userId: 'user-2',
      action: 'snooze_24h',
    });
  });

  it('reports an elapsed token as expired', () => {
    const token = mintEmailActionToken(SECRET, 'user-1', 'unsubscribe', 60, NOW);
    expect(
      verifyEmailActionToken(SECRET, token.userId, token.action, token.expires, token.sig, NOW + 60_001),
    ).toEqual({ status: 'expired' });
  });

  it.each([
    ['a different user', 'user-2', 'unsubscribe' as const, SECRET],
    ['a different action', 'user-1', 'snooze_24h' as const, SECRET],
    ['a different secret', 'user-1', 'unsubscribe' as const, 'other-secret'],
  ])('rejects a signature minted for %s', (_label, userId, action, secret) => {
    const token = mintEmailActionToken(SECRET, 'user-1', 'unsubscribe', 3600, NOW);
    expect(verifyEmailActionToken(secret, userId, action, token.expires, token.sig, NOW)).toEqual({
      status: 'invalid',
    });
  });

  it('rejects a tampered expiry (extending the token)', () => {
    const token = mintEmailActionToken(SECRET, 'user-1', 'unsubscribe', 3600, NOW);
    expect(
      verifyEmailActionToken(SECRET, token.userId, token.action, token.expires + 3600, token.sig, NOW),
    ).toEqual({ status: 'invalid' });
  });

  it('rejects malformed input instead of throwing', () => {
    expect(verifyEmailActionToken(SECRET, undefined, 'unsubscribe', 1, 'not-hex', NOW)).toEqual({
      status: 'invalid',
    });
    expect(verifyEmailActionToken(SECRET, 'user-1', 'delete_account', 1, 'a'.repeat(64), NOW)).toEqual({
      status: 'invalid',
    });
    expect(verifyEmailActionToken(SECRET, 'user-1', 'unsubscribe', Number.NaN, 'a'.repeat(64), NOW)).toEqual({
      status: 'invalid',
    });
  });

  it('builds a query string that verifies as the same token', () => {
    const token = mintEmailActionToken(SECRET, 'user-1', 'snooze_24h', 3600, NOW);
    const query = buildEmailActionQuery(token);
    const params = new URLSearchParams(query);

    expect(
      verifyEmailActionToken(
        SECRET,
        params.get('userId'),
        params.get('action'),
        Number(params.get('expires')),
        params.get('sig'),
        NOW,
      ),
    ).toEqual({ status: 'valid', userId: 'user-1', action: 'snooze_24h' });
  });

  it('builds RFC 8058 compliant List-Unsubscribe headers', () => {
    const headers = buildListUnsubscribeHeaders(SECRET, 'user-1', 'https://alerts.example.com/notifications/email-action');

    expect(headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(headers['List-Unsubscribe']).toMatch(
      /^<https:\/\/alerts\.example\.com\/notifications\/email-action\?.*action=unsubscribe.*>$/,
    );

    const url = headers['List-Unsubscribe'].slice(1, -1);
    const params = new URL(url).searchParams;
    expect(
      verifyEmailActionToken(
        SECRET,
        params.get('userId'),
        params.get('action'),
        Number(params.get('expires')),
        params.get('sig'),
      ).status,
    ).toBe('valid');
  });
});
