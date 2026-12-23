import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/prisma', () => ({ prisma: { user: { findMany: vi.fn() } } }));
vi.mock('../alert-delivery', () => ({ deliverUserAlert: vi.fn(), escapeTelegramHtml: (v: string) => v }));
vi.mock('../../../middleware/auth.middleware', () => ({
  authenticateHook: vi.fn(async (request: { headers: Record<string, string> }, reply: { status: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (request.headers.authorization !== 'Bearer ok') return reply.status(401).send({ error: 'Unauthorized' });
  }),
}));

import { resetProtocolStatusCache } from '../protocol-monitor.service';
import { protocolStatusRoutes } from '../protocol-status.routes';

const now = Date.now();
const records = (n: number, overrides: Record<string, unknown> = {}) =>
  Array.from({ length: n }, (_, i) => ({
    sequence: 5000 - i,
    closed_at: new Date(now - i * 5000).toISOString(),
    protocol_version: 23,
    base_fee_in_stroops: 100,
    base_reserve_in_stroops: 5000000,
    max_tx_set_size: 1000,
    ...(i === 0 ? overrides : {}),
  }));

async function build(fetchLedgers: () => Promise<unknown[]>) {
  const app = Fastify();
  await app.register(protocolStatusRoutes, { fetchLedgers });
  return app;
}
const get = (app: Awaited<ReturnType<typeof build>>, auth = true) =>
  app.inject({
    method: 'GET',
    url: '/api/v1/network/protocol-status',
    headers: auth ? { authorization: 'Bearer ok' } : {},
  });

describe('GET /api/v1/network/protocol-status', () => {
  beforeEach(() => resetProtocolStatusCache());

  it('requires authentication', async () => {
    const fetchLedgers = vi.fn(async () => records(5));
    const res = await get(await build(fetchLedgers), false);
    expect(res.statusCode).toBe(401);
    expect(fetchLedgers).not.toHaveBeenCalled();
  });

  it('returns the protocol version, fee stats and ledger cadence', async () => {
    const res = await get(await build(async () => records(20)));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      health: 'healthy',
      protocolVersion: 23,
      baseFeeInStroops: 100,
      baseReserveInStroops: 5000000,
      maxTxSetSize: 1000,
      latestLedger: { sequence: 5000 },
      ledgerCadence: { sampleSize: 19, p50Ms: 5000, p95Ms: 5000, anomalousLedgers: 0 },
      recentChanges: [],
    });
  });

  it('surfaces a parameter change visible in the recent headers', async () => {
    const res = await get(await build(async () => records(10, { protocol_version: 24 })));
    expect(res.json().recentChanges).toEqual([
      expect.objectContaining({ parameter: 'protocolVersion', from: 23, to: 24, ledger: 5000 }),
    ]);
    expect(res.json().protocolVersion).toBe(24);
  });

  it('reports degraded when recent closes are slow', async () => {
    const slow = Array.from({ length: 6 }, (_, i) => ({
      sequence: 5000 - i,
      closed_at: new Date(now - i * 12_000).toISOString(),
      protocol_version: 23,
      base_fee_in_stroops: 100,
      base_reserve_in_stroops: 5000000,
      max_tx_set_size: 1000,
    }));
    const res = await get(await build(async () => slow));
    expect(res.json().health).toBe('degraded');
    expect(res.json().ledgerCadence.consecutiveSlowLedgers).toBeGreaterThanOrEqual(3);
  });

  it('reports stale when the newest ledger is old', async () => {
    const old = records(5).map((r, i) => ({ ...r, closed_at: new Date(now - 600_000 - i * 5000).toISOString() }));
    const res = await get(await build(async () => old));
    expect(res.json().health).toBe('stale');
  });

  it('answers 502 without leaking the upstream error when Horizon fails', async () => {
    const res = await get(
      await build(async () => {
        throw new Error('connect ECONNREFUSED 10.0.0.5:443');
      }),
    );
    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain('10.0.0.5');
  });

  it('answers 503 when Horizon returns no usable ledgers', async () => {
    const res = await get(await build(async () => [{ junk: true }]));
    expect(res.statusCode).toBe(503);
    expect(res.json().status.health).toBe('unknown');
  });
});
