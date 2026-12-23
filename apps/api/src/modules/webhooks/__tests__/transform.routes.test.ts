import Fastify from 'fastify';
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../middleware/rbac.middleware', () => ({
  authenticate: async (request: { user?: unknown }) => {
    request.user = { id: 'user-1' };
  },
  requireScopes: () => async () => {},
}));

import { webhookTransformRoutes } from '../transform.routes';

describe('webhook transform preview routes (#1174)', () => {
  it('exposes POST /api/v1/webhooks/transforms/preview against sample events', async () => {
    const app = Fastify();
    await app.register(webhookTransformRoutes);

    expect(
      app.hasRoute({ method: 'POST', url: '/api/v1/webhooks/transforms/preview' }),
    ).toBe(true);

    const payment = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/transforms/preview',
      payload: {
        eventType: 'payment',
        expression: { type: 'event', amount: '$.data.amount', asset: '$.data.asset.code' },
      },
    });
    expect(payment.statusCode).toBe(200);
    expect(payment.json()).toMatchObject({
      success: true,
      eventType: 'payment',
      output: { type: 'payment.received', amount: '1500.5000000', asset: 'USDC' },
    });

    const soroban = await app.inject({
      method: 'POST',
      url: '/webhooks/transforms/preview',
      payload: {
        eventType: 'soroban',
        expression: '{"contract":"{{ data.contractId }}","ledger":"{{ data.ledger }}"}',
      },
    });
    expect(soroban.statusCode).toBe(200);
    expect(soroban.json().output).toEqual({
      contract: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      ledger: '512399',
    });

    await app.close();
  });

  it('rejects malicious expressions with HTTP 400', async () => {
    const app = Fastify();
    await app.register(webhookTransformRoutes);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/transforms/preview',
      payload: { expression: { x: '{{ __proto__.polluted }}' } },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });
});
