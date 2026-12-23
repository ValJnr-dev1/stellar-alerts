import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../middleware/auth.middleware', () => ({
  authenticateHook: vi.fn(async (request: { headers: Record<string, string> }, reply: { status: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (request.headers.authorization !== 'Bearer ok') return reply.status(401).send({ error: 'Unauthorized' });
  }),
}));

import { PreflightInputError, type PreflightReport, type SorobanPreflightService } from '../preflight-sim.service';
import { preflightRoutes } from '../preflight-sim.routes';

const report = { status: 'success', summary: 'ok', warnings: [] } as unknown as PreflightReport;
const ADDRESS = 'G' + 'A'.repeat(55);

async function build(preflight: SorobanPreflightService['preflight']) {
  const app = Fastify();
  await app.register(preflightRoutes, { service: { preflight } as SorobanPreflightService });
  return app;
}
const post = (app: Awaited<ReturnType<typeof build>>, payload: unknown, auth = true) =>
  app.inject({ method: 'POST', url: '/soroban/preflight', payload: payload as never, headers: auth ? { authorization: 'Bearer ok' } : {} });

describe('POST /soroban/preflight', () => {
  it('requires authentication and does not simulate for anonymous callers', async () => {
    const preflight = vi.fn(async () => report);
    const res = await post(await build(preflight), { xdr: 'AAAA' }, false);
    expect(res.statusCode).toBe(401);
    expect(preflight).not.toHaveBeenCalled();
  });

  it('returns the report and passes the body to the service', async () => {
    const preflight = vi.fn(async () => report);
    const res = await post(await build(preflight), { xdr: 'AAAA', watchAddresses: [ADDRESS] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'success', summary: 'ok' });
    expect(preflight).toHaveBeenCalledWith({ xdr: 'AAAA', watchAddresses: [ADDRESS] });
  });

  it.each([
    ['missing xdr', {}],
    ['empty xdr', { xdr: '' }],
    ['non-string xdr', { xdr: 5 }],
    ['oversized xdr', { xdr: 'A'.repeat(256 * 1024 + 1) }],
    ['bad watch address', { xdr: 'AAAA', watchAddresses: ['nope'] }],
    ['too many watch addresses', { xdr: 'AAAA', watchAddresses: Array(51).fill(ADDRESS) }],
  ])('answers 400 for %s without calling the service', async (_name, body) => {
    const preflight = vi.fn(async () => report);
    const res = await post(await build(preflight), body);
    expect(res.statusCode).toBe(400);
    expect(preflight).not.toHaveBeenCalled();
  });

  it('answers 400 with the input error code for unusable transactions', async () => {
    const preflight = vi.fn(async () => {
      throw new PreflightInputError('NOT_SOROBAN', 'Operation "payment" is not a Soroban operation.');
    });
    const res = await post(await build(preflight), { xdr: 'AAAA' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'NOT_SOROBAN', message: 'Operation "payment" is not a Soroban operation.' });
  });

  it('answers 502 without leaking the RPC error', async () => {
    const preflight = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 10.1.2.3:8000');
    });
    const res = await post(await build(preflight), { xdr: 'AAAA' });
    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain('10.1.2.3');
    expect(res.json().error).toBe('SIMULATION_UNAVAILABLE');
  });
});
