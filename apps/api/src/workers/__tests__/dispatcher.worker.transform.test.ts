import { describe, it, expect, vi } from 'vitest';
import { DispatcherWorker } from '../dispatcher.worker';

function fakeFilter() {
  return {
    validateAndResolve: async (url: string) => ({
      originalUrl: url,
      parsedUrl: new URL(url),
      hostname: new URL(url).hostname,
      pinnedIp: '93.184.216.34',
      family: 4 as const,
      resolvedIps: ['93.184.216.34'],
      pinnedUrl: url,
      hostHeader: new URL(url).hostname,
    }),
  } as any;
}

function fakeBreaker() {
  return {
    canExecute: vi.fn().mockResolvedValue(true),
    execute: vi.fn(async (_id: string, fn: () => Promise<any>) => fn()),
  } as any;
}

const payload = {
  event: 'payment.received',
  timestamp: '2026-01-01T00:00:00.000Z',
  data: { txHash: 'b'.repeat(64), amount: '5.0000000', asset: { code: 'XLM' } },
};

describe('DispatcherWorker webhook payload transforms (#1174)', () => {
  it('applies the transform before signing and transport', async () => {
    const transport = vi.fn(async () => ({ status: 200 }));
    const signer = vi.fn(async () => ({ 'X-Stellar-Signature': 't=1,v1=deadbeef' }));
    const worker = new DispatcherWorker(
      fakeBreaker(),
      transport,
      fakeFilter(),
      undefined,
      signer,
    );

    const result = await worker.processJob({
      data: {
        webhookId: 'wh-transform',
        url: 'https://alerts.example.com/hook',
        payload,
        headers: { 'X-Stellar-Signature': 'stale' },
        transformMapping: {
          type: 'event',
          amount: '$.data.amount',
          asset: '$.data.asset.code',
        },
      },
    });

    expect(result.status).toBe('delivered');
    expect(transport).toHaveBeenCalledTimes(1);
    const [, body, headers] = transport.mock.calls[0] as unknown as [string, string, Record<string, string>];
    expect(JSON.parse(body)).toEqual({
      type: 'payment.received',
      amount: '5.0000000',
      asset: 'XLM',
    });
    expect(signer).toHaveBeenCalledWith('wh-transform', body);
    expect(headers['X-Stellar-Signature']).toBe('t=1,v1=deadbeef');
  });

  it('fails closed for a malicious transform without calling the transport', async () => {
    const transport = vi.fn(async () => ({ status: 200 }));
    const worker = new DispatcherWorker(fakeBreaker(), transport, fakeFilter());

    const result = await worker.processJob({
      data: {
        webhookId: 'wh-bad-transform',
        url: 'https://alerts.example.com/hook',
        payload,
        transformExpression: '{{ __proto__.polluted }}',
      },
    });

    expect(result).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('transform_failed'),
    });
    expect(transport).not.toHaveBeenCalled();
  });
});
