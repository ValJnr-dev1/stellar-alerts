import { describe, it, expect } from 'vitest';
import {
  WebhookTransformEngine,
  TransformError,
  SAMPLE_PAYMENT_EVENT,
  SAMPLE_SOROBAN_EVENT,
  validateTransformExpression,
} from '../transform-engine';

describe('WebhookTransformEngine (#1174)', () => {
  const engine = new WebhookTransformEngine();

  it('projects nested payment envelopes with a declarative mapping', () => {
    const result = engine.transform(SAMPLE_PAYMENT_EVENT, {
      eventType: 'event',
      paymentId: '$.data.paymentId',
      amount: '$.data.amount',
      asset: 'data.asset.code',
      sender: '$.data.fromAddress',
      memo: '{{ data.memo }}',
      fixed: 'legacy-v1',
    });

    expect(result.output).toEqual({
      eventType: 'payment.received',
      paymentId: 'pay_987654321',
      amount: '1500.5000000',
      asset: 'USDC',
      sender: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
      memo: 'Invoice-4091',
      fixed: 'legacy-v1',
    });
    expect(result.bytes).toBeLessThan(128 * 1024);
  });

  it('supports JSON template expressions and Soroban projections', () => {
    const template = '{"contract":"{{ data.contractId }}","ledger":"{{ data.ledger }}","amount":"{{ data.value.amount }}"}';
    const result = engine.transform(SAMPLE_SOROBAN_EVENT, template);
    expect(result.output).toEqual({
      contract: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      ledger: '512399',
      amount: '42.5000000',
    });

    const projected = engine.transform(SAMPLE_SOROBAN_EVENT, {
      contractId: '$.data.contractId',
      topics: '$.data.topic[*]',
    });
    expect(projected.output).toEqual({
      contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      topics: ['transfer', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'],
    });
  });

  it('rejects malicious expressions without evaluating them', () => {
    const malicious = [
      '{"x":"{{ __proto__.polluted }}"}',
      '{"x":"{{ constructor.constructor(\'return process\')() }}"}',
      '{"x":"{{ process.env.SECRET }}"}',
      'data.amount; process.exit(1)',
      '(() => 1)()',
      '`${process.env.SECRET}`',
      { ['__proto__']: { polluted: true } } as Record<string, unknown>,
      { x: 'data.constructor.name' },
    ];

    for (const expression of malicious) {
      const validation = validateTransformExpression(expression);
      expect(validation.valid).toBe(false);
      expect(() => engine.transform(SAMPLE_PAYMENT_EVENT, expression as any)).toThrow(TransformError);
    }
  });

  it('enforces the output payload size ceiling', () => {
    const smallLimit = new WebhookTransformEngine({ maxOutputBytes: 64 });
    expect(() =>
      smallLimit.transform(SAMPLE_PAYMENT_EVENT, { data: '$.data' }),
    ).toThrow(/OUTPUT_TOO_LARGE|exceeding/);
  });

  it('protects against deeply nested paths and expressions', () => {
    const deepPath = Array.from({ length: 40 }, () => 'a').join('.');

    let deepExpression: Record<string, unknown> = { leaf: '$.data.amount' };
    for (let i = 0; i < 30; i += 1) deepExpression = { nested: deepExpression };
    expect(() => engine.transform(SAMPLE_PAYMENT_EVENT, deepExpression)).toThrow(/depth/i);

    const deepPayload: Record<string, unknown> = {};
    let cursor = deepPayload;
    for (let i = 0; i < 40; i += 1) {
      const next: Record<string, unknown> = {};
      cursor.a = next;
      cursor = next;
    }
    expect(() => engine.transform(deepPayload, deepPath)).toThrow(/depth/i);
  });
});
