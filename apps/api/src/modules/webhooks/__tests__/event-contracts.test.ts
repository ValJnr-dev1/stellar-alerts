import { describe, expect, it } from 'vitest';
import { generateWebhookSignature, verifyWebhookSignatureSync } from '../../../utils/webhook-signer';
import {
  WEBHOOK_SCHEMA_VALIDATION_ERROR,
  WEBHOOK_TRANSFORM_ERROR,
  WebhookEventRegistry,
  WebhookEventRegistryError,
  checkBackwardCompatible,
  createDefaultWebhookEventRegistry,
  serializeWebhookEvent,
} from '../event-contracts';

const SECRET = 'whsec_fixture_secret_for_tests';
const EVENT = 'payment.received';
const TIMESTAMP = '2026-12-01T10:00:00.000Z';

/** Fixture schemas: v1 is the original shape, v2 adds an optional memo. */
const V1 = {
  version: 1,
  fields: {
    paymentId: { type: 'string', required: true },
    amount: { type: 'string', required: true },
  },
} as const;

const V2 = {
  version: 2,
  fields: {
    paymentId: { type: 'string', required: true },
    amount: { type: 'string', required: true },
    memo: { type: 'string', required: false },
  },
} as const;

const PAYLOAD = { paymentId: 'pay_123', amount: '12.5000000' };

function registryWithV1AndV2(): WebhookEventRegistry {
  const registry = new WebhookEventRegistry();
  registry.register(EVENT, 'backward', V1);
  registry.register(EVENT, 'backward', V2);
  return registry;
}

describe('webhook event contract registry (#1211)', () => {
  describe('compatibility policy across versions', () => {
    it('accepts a new version that only adds optional fields', () => {
      const registry = registryWithV1AndV2();
      expect(registry.latestVersion(EVENT)).toBe(2);
      expect(registry.getSchema(EVENT, 1)).toEqual(V1);
    });

    it('rejects a version that removes a field', () => {
      const registry = registryWithV1AndV2();
      expect(() =>
        registry.register(EVENT, 'backward', {
          version: 3,
          fields: { paymentId: { type: 'string', required: true } },
        }),
      ).toThrow(WebhookEventRegistryError);
    });

    it('rejects a version that changes a field type or adds a required field', () => {
      expect(checkBackwardCompatible(V1, { version: 3, fields: { ...V1.fields, amount: { type: 'number', required: true } } }))
        .toEqual(['field "amount" changed type from string to number']);
      expect(checkBackwardCompatible(V1, { version: 3, fields: { ...V1.fields, ledger: { type: 'number', required: true } } }))
        .toEqual(['new field "ledger" must be optional']);
    });

    it('rejects a version that does not increase, and an invalid event type', () => {
      const registry = registryWithV1AndV2();
      expect(() => registry.register(EVENT, 'backward', V1)).toThrow('must be greater than latest v2');
      expect(() => registry.register('Payment Received', 'none', V1)).toThrow('invalid event type');
    });
  });

  describe('validation before enqueueing', () => {
    it('accepts a payload that matches its version and reports missing or mistyped fields', () => {
      const registry = registryWithV1AndV2();
      expect(registry.validate(EVENT, 1, PAYLOAD)).toEqual({ ok: true, errors: [] });
      expect(registry.validate(EVENT, 1, { paymentId: 'pay_123' })).toEqual({
        ok: false,
        errors: ['missing required field "amount"'],
      });
      expect(registry.validate(EVENT, 1, { paymentId: 7, amount: '1' })).toEqual({
        ok: false,
        errors: ['field "paymentId" must be a string'],
      });
    });

    it('allows a v2 payload to be read against v1, since extra fields are forward compatible', () => {
      const registry = registryWithV1AndV2();
      expect(registry.validate(EVENT, 1, { ...PAYLOAD, memo: 'rent' }).ok).toBe(true);
    });
  });

  describe('signed envelope', () => {
    it('includes the stable event type and schema version in the serialized body', () => {
      const registry = registryWithV1AndV2();
      const result = serializeWebhookEvent(registry, { eventType: EVENT, schemaVersion: 1, timestamp: TIMESTAMP, data: PAYLOAD });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(JSON.parse(result.body)).toEqual({ event: EVENT, schemaVersion: 1, timestamp: TIMESTAMP, data: PAYLOAD });
    });

    it('verifies the signature over the envelope and rejects a tampered schema version', () => {
      const registry = registryWithV1AndV2();
      const result = serializeWebhookEvent(registry, { eventType: EVENT, schemaVersion: 1, timestamp: TIMESTAMP, data: PAYLOAD });
      if (!result.ok) throw new Error('fixture should serialize');

      const signed = generateWebhookSignature(result.body, SECRET);
      expect(verifyWebhookSignatureSync(result.body, signed.headerValue, SECRET, undefined, signed.nonce)).toBe(true);

      const tampered = result.body.replace('"schemaVersion":1', '"schemaVersion":2');
      expect(verifyWebhookSignatureSync(tampered, signed.headerValue, SECRET, undefined, signed.nonce)).toBe(false);
    });
  });

  describe('replay pinned to the original version', () => {
    it('keeps v1 on replay after v2 is current, and the replayed body verifies', () => {
      const registry = registryWithV1AndV2();

      const original = serializeWebhookEvent(registry, { eventType: EVENT, schemaVersion: 1, timestamp: TIMESTAMP, data: PAYLOAD });
      if (!original.ok) throw new Error('fixture should serialize');
      const originalSig = generateWebhookSignature(original.body, SECRET);

      const resolved = registry.resolveSchemaVersion({ eventType: EVENT, originalVersion: 1 });
      expect(resolved).toEqual({ version: 1, source: 'original' });

      const replay = serializeWebhookEvent(registry, {
        eventType: EVENT,
        schemaVersion: (resolved as { version: number }).version,
        timestamp: TIMESTAMP,
        data: PAYLOAD,
      });
      if (!replay.ok) throw new Error('replay should serialize');
      expect(replay.body).toBe(original.body);

      const replaySig = generateWebhookSignature(replay.body, SECRET);
      expect(verifyWebhookSignatureSync(replay.body, replaySig.headerValue, SECRET, undefined, replaySig.nonce)).toBe(true);
      // Byte-identical replay body: the original signature still verifies.
      expect(verifyWebhookSignatureSync(replay.body, originalSig.headerValue, SECRET, undefined, originalSig.nonce)).toBe(true);
    });

    it('does not verify a v2 body against a signature made over the v1 body', () => {
      const registry = registryWithV1AndV2();
      const v1 = serializeWebhookEvent(registry, { eventType: EVENT, schemaVersion: 1, timestamp: TIMESTAMP, data: PAYLOAD });
      const v2 = serializeWebhookEvent(registry, {
        eventType: EVENT,
        schemaVersion: 2,
        timestamp: TIMESTAMP,
        data: { ...PAYLOAD, memo: 'rent' },
      });
      if (!v1.ok || !v2.ok) throw new Error('fixtures should serialize');

      const signedV1 = generateWebhookSignature(v1.body, SECRET);
      expect(verifyWebhookSignatureSync(v2.body, signedV1.headerValue, SECRET, undefined, signedV1.nonce)).toBe(false);
    });

    it('uses the latest version when there is no original, and only migrates on an explicit request', () => {
      const registry = registryWithV1AndV2();
      expect(registry.resolveSchemaVersion({ eventType: EVENT })).toEqual({ version: 2, source: 'latest' });
      expect(registry.resolveSchemaVersion({ eventType: EVENT, originalVersion: 1, migrateTo: 2 })).toEqual({
        version: 2,
        source: 'migrated',
      });
    });

    it('fails instead of silently switching when the original version is no longer registered', () => {
      const registry = new WebhookEventRegistry();
      registry.register(EVENT, 'none', V2);
      const resolved = registry.resolveSchemaVersion({ eventType: EVENT, originalVersion: 1 });
      expect(resolved).toEqual({
        code: WEBHOOK_SCHEMA_VALIDATION_ERROR,
        eventType: EVENT,
        schemaVersion: 1,
        errors: ['original schema payment.received v1 is no longer registered'],
      });
    });
  });

  describe('invalid transformations', () => {
    it('records a validation error and produces no body when the transform throws', () => {
      const registry = registryWithV1AndV2();
      const result = serializeWebhookEvent(registry, {
        eventType: EVENT,
        schemaVersion: 1,
        timestamp: TIMESTAMP,
        data: PAYLOAD,
        transform: () => {
          throw new Error('mapping failed: amount missing');
        },
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toEqual({
        code: WEBHOOK_TRANSFORM_ERROR,
        eventType: EVENT,
        schemaVersion: 1,
        errors: ['mapping failed: amount missing'],
      });
      expect('body' in result).toBe(false);
    });

    it('fails validation rather than sending a transformed payload that does not match the version', () => {
      const registry = registryWithV1AndV2();
      const result = serializeWebhookEvent(registry, {
        eventType: EVENT,
        schemaVersion: 1,
        timestamp: TIMESTAMP,
        data: PAYLOAD,
        transform: (data) => ({ ...(data as object), amount: 12.5 }),
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe(WEBHOOK_SCHEMA_VALIDATION_ERROR);
      expect(result.error.errors).toEqual(['field "amount" must be a string']);
    });
  });

  it('ships the webhook.ping contract that the service already sends', () => {
    const registry = createDefaultWebhookEventRegistry();
    expect(registry.validate('webhook.ping', 1, { webhookId: 'wh_1', message: 'Test ping dispatched from Stellar Alerts' })).toEqual({
      ok: true,
      errors: [],
    });
  });
});
