import { describe, expect, it } from 'vitest';
import { StellarAlertsApiError, StellarAlertsClient } from './index';

describe('StellarAlertsClient', () => {
  it('injects transport and workspace/API headers', async () => {
    let captured: RequestInit | undefined;
    const client = new StellarAlertsClient({
      baseUrl: 'https://api.example.test',
      apiKey: 'sak_test',
      workspaceId: 'ws_1',
      fetch: async (input, init) => {
        captured = init;
        expect(String(input)).toBe('https://api.example.test/wallets');
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });

    await client.wallets();
    const headers = new Headers(captured?.headers);
    expect(headers.get('X-API-Key')).toBe('sak_test');
    expect(headers.get('X-Workspace-Id')).toBe('ws_1');
  });

  it('parses structured API errors', async () => {
    const client = new StellarAlertsClient({
      baseUrl: 'https://api.example.test',
      fetch: async () => new Response(JSON.stringify({
        error: {
          code: 'NOT_FOUND',
          message: 'Missing',
          requestId: 'req_1',
        },
      }), { status: 404, statusText: 'Not Found' }),
    });

    await expect(client.wallets()).rejects.toMatchObject({
      name: 'StellarAlertsApiError',
      status: 404,
      code: 'NOT_FOUND',
      requestId: 'req_1',
    } satisfies Partial<StellarAlertsApiError>);
  });

  it('paginates cursor pages', async () => {
    const client = new StellarAlertsClient({ baseUrl: 'https://api.example.test' });
    const pages = [
      { items: ['a'], pagination: { limit: 1, nextCursor: 'cursor-2', hasNextPage: true } },
      { items: ['b'], pagination: { limit: 1, hasNextPage: false } },
    ];
    let index = 0;
    const generator = client.paginate(
      async () => pages[index++],
      async () => pages[index++],
    );

    expect((await generator.next()).value).toEqual(pages[0]);
    expect((await generator.next()).value).toEqual(pages[1]);
  });
});
