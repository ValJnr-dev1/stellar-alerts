import { describe, it, expect } from 'vitest';
import {
  classifyFailureReason,
  redactDestination,
  redactErrorMessage,
  redactFailureReason,
} from '../delivery-redaction';

describe('delivery-redaction (#1212)', () => {
  it('redacts Telegram bot tokens, Bearer tokens, Stellar secrets, URLs with credentials, and PII', () => {
    const stellarSecret = `S${'A'.repeat(55)}`;
    const fakeTwilioSid = `${'AC'}${'0123456789abcdef'.repeat(2)}`;
    const fakeBotToken = `${'bot'}123456789:${'ABCdefGHIjklMNOpqrsTUVwxyz012345'}`;
    const fakeSlackHook = `https://hooks.slack.com/services/${'T00000'}/${'B00000'}/${'X'.repeat(12)}`;
    const fakeDiscordHook = `https://discord.com/api/webhooks/123456789/${'secret'}-${'webhook'}-${'token'}`;
    const raw = [
      `POST https://user:supersecret@api.telegram.org/${fakeBotToken}/sendMessage?token=tok_secret_999 failed:`,
      `Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig`,
      `key=${stellarSecret}`,
      `recipient alice@example.com phone +14155551234`,
      `slack ${fakeSlackHook}`,
      `discord ${fakeDiscordHook}`,
      `twilio ${fakeTwilioSid}`,
      `path /home/antigravity/app/src/worker.ts:42:11`,
      `\n    at Object.dispatch (/home/antigravity/app/src/lib/queue.ts:1085:12)`,
    ].join(' ');

    const redacted = redactErrorMessage(raw);
    expect(redacted).not.toBeNull();
    expect(redacted).not.toContain('supersecret');
    expect(redacted).not.toContain('ABCdefGHIjklMNOpqrsTUVwxyz012345');
    expect(redacted).not.toContain('tok_secret_999');
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(redacted).not.toContain(stellarSecret);
    expect(redacted).not.toContain('alice@example.com');
    expect(redacted).not.toContain('+14155551234');
    expect(redacted).not.toContain('T00000/B00000');
    expect(redacted).not.toContain('secret-webhook-token');
    expect(redacted).not.toContain(fakeTwilioSid);
    expect(redacted).not.toContain('/home/antigravity/app');
    expect(redacted).not.toContain('at Object.dispatch');

    expect(redacted).toContain('[REDACTED_CREDENTIALS]');
    expect(redacted).toContain('bot[REDACTED_TOKEN]');
    expect(redacted).toContain('al***@example.com');
    expect(redacted).toContain('+1***1234');
  });

  it('truncates excessively long provider errors safely', () => {
    const longError = `Upstream failure: ${'x'.repeat(500)}`;
    const redacted = redactErrorMessage(longError);
    expect(redacted).not.toBeNull();
    expect(redacted!.length).toBeLessThanOrEqual(280);
    expect(redacted!.endsWith('…')).toBe(true);
  });

  it('returns null for empty or null errors', () => {
    expect(redactErrorMessage(null)).toBeNull();
    expect(redactErrorMessage(undefined)).toBeNull();
    expect(redactErrorMessage('   ')).toBeNull();
    expect(redactFailureReason(null)).toBeNull();
  });

  it('classifies failure reasons with actionable remediation hints', () => {
    expect(classifyFailureReason('Telegram API responded with 429 Too Many Requests').category).toBe('rate_limited');
    expect(classifyFailureReason('HTTP 401 Unauthorized: invalid token').category).toBe('auth_error');
    expect(classifyFailureReason('404 chat not found for recipient').category).toBe('invalid_destination');
    expect(classifyFailureReason('Request timed out after 10000ms (ETIMEDOUT)').category).toBe('timeout');
    expect(classifyFailureReason('connect ECONNREFUSED 10.0.0.1:443').category).toBe('network_error');
    expect(classifyFailureReason('503 Service Unavailable from upstream').category).toBe('provider_unavailable');
    expect(classifyFailureReason('Unexpected payload parse failure').category).toBe('unknown');

    const summary = redactFailureReason('HTTP 503 Service Unavailable (token=abc123)');
    expect(summary).toEqual({
      summary: expect.stringContaining('503 Service Unavailable'),
      category: 'provider_unavailable',
      actionableHint: expect.stringContaining('Safe to retry'),
    });
  });

  it('masks destinations across all notification channels', () => {
    expect(redactDestination('alice@example.com', 'email')).toBe('al***@example.com');
    expect(redactDestination('1234567890', 'telegram')).toBe('tg:***7890');
    expect(redactDestination('+14155551234', 'whatsapp')).toBe('+1***1234');
    expect(redactDestination('https://hooks.slack.com/services/T1/B2/SECRET', 'slack')).toBe(
      'https://hooks.slack.com/services/[REDACTED]',
    );
    expect(redactDestination('https://discord.com/api/webhooks/123/SECRET', 'discord')).toBe(
      'https://discord.com/api/webhooks/[REDACTED]',
    );
    expect(redactDestination('https://hooks.acme.io/v1/secret-path?key=123', 'webhook')).toBe(
      'https://hooks.acme.io/***',
    );
  });
});
