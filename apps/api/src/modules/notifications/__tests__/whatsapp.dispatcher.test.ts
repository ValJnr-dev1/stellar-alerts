import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import {
  verifyMetaWebhookSignature,
  handleWebhookVerification,
  parseInteractiveReply,
} from '../whatsapp.dispatcher';

function sign(secret: string, body: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

describe('verifyMetaWebhookSignature', () => {
  const secret = 'test-app-secret';
  const body = JSON.stringify({ hello: 'world' });

  it('accepts a correctly signed body', () => {
    expect(verifyMetaWebhookSignature(secret, body, sign(secret, body))).toBe(true);
  });

  it('rejects a tampered body', () => {
    const sig = sign(secret, body);
    expect(verifyMetaWebhookSignature(secret, body + 'x', sig)).toBe(false);
  });

  it('rejects a signature from the wrong secret', () => {
    expect(verifyMetaWebhookSignature(secret, body, sign('other-secret', body))).toBe(false);
  });

  it('rejects a missing signature header', () => {
    expect(verifyMetaWebhookSignature(secret, body, undefined)).toBe(false);
    expect(verifyMetaWebhookSignature(secret, body, null)).toBe(false);
  });

  it('rejects a header missing the sha256= prefix', () => {
    const raw = crypto.createHmac('sha256', secret).update(body).digest('hex');
    expect(verifyMetaWebhookSignature(secret, body, raw)).toBe(false);
  });

  it('rejects a malformed hex signature without throwing', () => {
    expect(verifyMetaWebhookSignature(secret, body, 'sha256=not-hex')).toBe(false);
  });
});

describe('handleWebhookVerification', () => {
  it('returns the challenge when mode and token match', () => {
    const result = handleWebhookVerification('my-verify-token', {
      'hub.mode': 'subscribe',
      'hub.verify_token': 'my-verify-token',
      'hub.challenge': 'abc123',
    });
    expect(result).toBe('abc123');
  });

  it('returns null when the token does not match', () => {
    const result = handleWebhookVerification('my-verify-token', {
      'hub.mode': 'subscribe',
      'hub.verify_token': 'wrong-token',
      'hub.challenge': 'abc123',
    });
    expect(result).toBeNull();
  });

  it('returns null when mode is not subscribe', () => {
    const result = handleWebhookVerification('my-verify-token', {
      'hub.mode': 'unsubscribe',
      'hub.verify_token': 'my-verify-token',
      'hub.challenge': 'abc123',
    });
    expect(result).toBeNull();
  });
});

describe('parseInteractiveReply', () => {
  function withButtonReply(id: string) {
    return {
      entry: [{ changes: [{ value: { messages: [{ interactive: { button_reply: { id } } }] } }] }],
    };
  }

  it('parses an acknowledge button reply', () => {
    expect(parseInteractiveReply(withButtonReply('ACK:alert-123'))).toEqual({
      command: 'ack',
      alertId: 'alert-123',
    });
  });

  it('parses a snooze button reply', () => {
    expect(parseInteractiveReply(withButtonReply('SNOOZE:1h:alert-123'))).toEqual({
      command: 'snooze',
      alertId: 'alert-123',
      durationMs: 60 * 60 * 1000,
    });
  });

  it('returns null for an unrecognized button id', () => {
    expect(parseInteractiveReply(withButtonReply('SOMETHING_ELSE'))).toBeNull();
  });

  it('returns null for a plain text message with no interactive reply', () => {
    const body = { entry: [{ changes: [{ value: { messages: [{ text: { body: 'hi' } }] } }] }] };
    expect(parseInteractiveReply(body)).toBeNull();
  });

  it('returns null for a malformed/empty payload without throwing', () => {
    expect(parseInteractiveReply({})).toBeNull();
    expect(parseInteractiveReply(undefined)).toBeNull();
    expect(parseInteractiveReply(null)).toBeNull();
  });
});
