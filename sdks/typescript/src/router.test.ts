import { createHmac } from 'node:crypto';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { GOLDEN } from './fixtures';
import { MemoryReplayStore } from './replay';
import { createWebhookRouter } from './router';
import type {
  MultisigSignatureRequiredEnvelope,
  PaymentReceivedEnvelope,
  SorobanContractEventEnvelope,
  WebhookEnvelope,
} from './types';

const SECRET = 'router-secret';
const NOW = 1_800_000_000_000;

function signed(body: string, nonce = 'n-1', secret = SECRET) {
  const sig = createHmac('sha256', secret).update(`${NOW}.${nonce}.${body}`).digest('hex');
  return { 'x-stellar-signature': `t=${NOW},n=${nonce},v1=${sig}` };
}

const payment = {
  event: 'payment.received',
  timestamp: '2026-01-01T00:00:00.000Z',
  data: { txHash: 'abc', asset: 'XLM', amount: '25.0000000' },
};
const soroban = {
  event: 'soroban.contract_event',
  timestamp: '2026-01-01T00:00:00.000Z',
  data: { contractId: 'CABC', topic: ['transfer'], value: { amount: '1' } },
};
const multisig = {
  event: 'multisig.signature_required',
  timestamp: '2026-01-01T00:00:00.000Z',
  data: { txHash: 't', accountId: 'GABC', threshold: 2, signaturesCollected: 1 },
};

const make = (extra = {}) => createWebhookRouter({ secrets: SECRET, now: () => NOW, ...extra });
const send = (router: ReturnType<typeof make>, body: unknown, nonce?: string) => {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return router.handle({ body: text, headers: signed(text, nonce) });
};

describe('typed dispatch', () => {
  it('routes each event to its own handler with a narrowed envelope', async () => {
    const onPayment = vi.fn();
    const onSoroban = vi.fn();
    const onMultisig = vi.fn();
    const router = make()
      .on('payment.received', onPayment)
      .on('soroban.contract_event', onSoroban)
      .on('multisig.signature_required', onMultisig);

    expect(await send(router, payment, 'a')).toMatchObject({ ok: true, status: 200, handled: 1 });
    await send(router, soroban, 'b');
    await send(router, multisig, 'c');

    expect(onPayment).toHaveBeenCalledOnce();
    expect(onPayment.mock.calls[0]![0]).toEqual(payment);
    expect(onSoroban.mock.calls[0]![0]).toEqual(soroban);
    expect(onMultisig.mock.calls[0]![0]).toEqual(multisig);
  });

  it('delivers the soroban.event alias to soroban.contract_event envelopes', async () => {
    const handler = vi.fn();
    await send(make().on('soroban.event', handler), soroban);
    expect(handler).toHaveBeenCalledOnce();
  });

  it('runs specific handlers before the wildcard, in registration order', async () => {
    const order: string[] = [];
    const router = make()
      .on('*', () => void order.push('any'))
      .on('payment.received', () => void order.push('first'))
      .on('payment.received', () => void order.push('second'));
    const result = await send(router, payment);
    expect(order).toEqual(['first', 'second', 'any']);
    expect(result).toMatchObject({ handled: 3 });
  });

  it('passes the raw body and verified signing time to the handler', async () => {
    const handler = vi.fn();
    await send(make().on('payment.received', handler), payment);
    expect(handler.mock.calls[0]![1]).toEqual({ rawBody: JSON.stringify(payment), signedAt: NOW });
  });

  it('has compile-time narrowing per event', () => {
    const router = make();
    router.on('payment.received', (e) => {
      expectTypeOf(e).toEqualTypeOf<PaymentReceivedEnvelope>();
      expectTypeOf(e.data.amount).toEqualTypeOf<string>();
    });
    router.on('soroban.event', (e) => {
      expectTypeOf(e).toEqualTypeOf<SorobanContractEventEnvelope>();
    });
    router.on('multisig.signature_required', (e) => {
      expectTypeOf(e).toEqualTypeOf<MultisigSignatureRequiredEnvelope>();
      expectTypeOf(e.data.threshold).toEqualTypeOf<number>();
    });
    router.on('*', (e) => {
      expectTypeOf(e).toEqualTypeOf<WebhookEnvelope>();
      if (e.event === 'payment.received') expectTypeOf(e.data.txHash).toEqualTypeOf<string>();
    });
    router.on('payment.alert', (e) => {
      expectTypeOf(e.data).toEqualTypeOf<Record<string, unknown>>();
    });
    // @ts-expect-error unknown events are not accepted
    router.on('payment.refunded', () => undefined);
  });
});

describe('rejections map to HTTP statuses', () => {
  it('401 for a bad signature and never calls a handler', async () => {
    const handler = vi.fn();
    const router = make().on('payment.received', handler);
    const text = JSON.stringify(payment);
    const result = await router.handle({ body: text, headers: signed(text, 'x', 'wrong-secret') });
    expect(result).toMatchObject({ ok: false, status: 401, reason: 'invalid-signature' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('401 for missing signature, 400 for malformed header', async () => {
    const router = make();
    expect(await router.handle({ body: '{}', headers: {} })).toMatchObject({ status: 401 });
    expect(
      await router.handle({ body: '{}', headers: { 'x-stellar-signature': 'garbage' } }),
    ).toMatchObject({ status: 400, reason: 'malformed-header' });
  });

  it('400 for a validly signed body that is not JSON', async () => {
    expect(await send(make(), 'not json')).toMatchObject({ status: 400, reason: 'invalid-json' });
  });

  it.each([
    ['an array', '[]'],
    ['no event', '{"data":{}}'],
    ['non-string event', '{"event":5,"data":{}}'],
    ['no data object', '{"event":"payment.received"}'],
    ['data as array', '{"event":"payment.received","data":[]}'],
  ])('400 for an envelope with %s', async (_name, body) => {
    expect(await send(make(), body)).toMatchObject({ status: 400, reason: 'invalid-envelope' });
  });

  it('200 for an event nobody subscribed to by default, so new event types do not cause retries', async () => {
    expect(await send(make(), { ...payment, event: 'brand.new' })).toMatchObject({
      ok: true,
      status: 200,
      handled: 0,
    });
  });

  it('422 for an unhandled event when onUnhandled is reject', async () => {
    const router = make({ onUnhandled: 'reject' });
    expect(await send(router, payment)).toMatchObject({ status: 422, reason: 'unhandled-event' });
  });

  it('500 when a handler throws, and stops later handlers', async () => {
    const later = vi.fn();
    const router = make()
      .on('payment.received', () => {
        throw new Error('db offline');
      })
      .on('payment.received', later);
    expect(await send(router, payment)).toMatchObject({
      ok: false,
      status: 500,
      reason: 'handler-error',
      message: 'db offline',
    });
    expect(later).not.toHaveBeenCalled();
  });

  it('401 for a replayed delivery and 503 when the replay store fails', async () => {
    const replayStore = new MemoryReplayStore({ now: () => NOW });
    const router = make({ replayStore });
    expect(await send(router, payment, 'same')).toMatchObject({ ok: true });
    expect(await send(router, payment, 'same')).toMatchObject({ status: 401, reason: 'replayed' });

    const broken = make({
      replayStore: {
        checkAndStore: () => {
          throw new Error('down');
        },
      },
    });
    expect(await send(broken, payment)).toMatchObject({ status: 503, reason: 'replay-store-error' });
  });
});

describe('handleRequest (Fetch API)', () => {
  const request = (body: string, headers: Record<string, string>) =>
    new Request('https://example.com/hook', { method: 'POST', body, headers });

  it('answers a signed Request with a JSON 200 Response', async () => {
    const handler = vi.fn();
    const router = make().on('payment.received', handler);
    const text = JSON.stringify(payment);
    const response = await router.handleRequest(request(text, signed(text)));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ ok: true, handled: 1 });
    expect(handler).toHaveBeenCalledOnce();
  });

  it('answers a bad signature with 401 and a reason but no internal detail', async () => {
    const text = JSON.stringify(payment);
    const response = await make().handleRequest(request(text, signed(text, 'n', 'nope')));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, reason: 'invalid-signature' });
  });

  it('verifies the exact bytes of a multi-byte body', async () => {
    const text = JSON.stringify({ ...payment, data: { ...payment.data, memo: 'héllo ✓' } });
    const handler = vi.fn();
    const router = make().on('payment.received', handler);
    const response = await router.handleRequest(request(text, signed(text)));
    expect(response.status).toBe(200);
    expect(handler.mock.calls[0]![0].data.memo).toBe('héllo ✓');
  });

  it('verifies the server golden delivery end to end', async () => {
    const handler = vi.fn();
    const router = createWebhookRouter({ secrets: GOLDEN.secret, now: () => GOLDEN.timestamp }).on(
      'payment.received',
      handler,
    );
    const response = await router.handleRequest(
      request(GOLDEN.body, { 'X-Stellar-Signature': GOLDEN.hmacWithNonce }),
    );
    expect(response.status).toBe(200);
    expect(handler.mock.calls[0]![0].data.memo).toBe('héllo');
  });
});
