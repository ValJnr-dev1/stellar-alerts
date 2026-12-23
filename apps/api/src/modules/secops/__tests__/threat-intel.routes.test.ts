import Fastify, { type FastifyInstance } from 'fastify';
import { Keypair } from 'stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
}));

vi.mock('../../../lib/prisma', () => ({ prisma: { user: { findUnique: mocks.userFindUnique } } }));
vi.mock('../../../lib/redis', () => ({ redis: { status: 'end' } }));
vi.mock('../../../config/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../config/env')>();
  return { ...actual, env: { ...actual.env, ADMIN_USER_IDS: '', ADMIN_EMAILS: '' } };
});
vi.mock('../../../middleware/auth.middleware', () => ({
  authenticateHook: async (request: { headers: Record<string, unknown>; user?: unknown }, reply: { status: (n: number) => { send: (b: unknown) => unknown } }) => {
    const userId = request.headers['x-test-user'];
    if (typeof userId !== 'string') return reply.status(401).send({ code: 'AUTH_REQUIRED' });
    request.user = { id: userId, email: `${userId}@example.test` };
  },
}));

import { threatIntelRoutes } from '../threat-intel.routes';
import type { ThreatIntelService } from '../threat-intel.service';

const LISTED = Keypair.random().publicKey();

describe('threat-intel admin routes (#1159)', () => {
  let app: FastifyInstance;
  const service = {
    listIndicators: vi.fn(async () => [{ id: 'ind-1', value: LISTED }]),
    lookup: vi.fn(async (value: string) => (value === LISTED ? { id: 'ind-1', value: LISTED, severity: 'critical' } : null)),
  };
  const enqueueSync = vi.fn(async () => true);

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.userFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      platformRole: where.id === 'secops' ? 'secops' : 'user',
    }));
    app = Fastify();
    await app.register(threatIntelRoutes, { service: service as unknown as ThreatIntelService, enqueueSync });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('is restricted to platform staff', async () => {
    expect((await app.inject({ method: 'GET', url: '/secops/threat-intel/indicators' })).statusCode).toBe(401);
    const res = await app.inject({ method: 'GET', url: '/secops/threat-intel/indicators', headers: { 'x-test-user': 'customer' } });
    expect(res.statusCode).toBe(403);
    expect(service.listIndicators).not.toHaveBeenCalled();
  });

  it('lists indicators with validated filters', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/secops/threat-intel/indicators?type=stellar_account&severity=critical&active=true&limit=10',
      headers: { 'x-test-user': 'secops' },
    });
    expect(res.statusCode).toBe(200);
    expect(service.listIndicators).toHaveBeenCalledWith({ type: 'stellar_account', severity: 'critical', active: true, limit: 10 });

    const bad = await app.inject({
      method: 'GET',
      url: '/secops/threat-intel/indicators?severity=apocalyptic',
      headers: { 'x-test-user': 'secops' },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('looks up a value', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/secops/threat-intel/lookup?value=${LISTED}`,
      headers: { 'x-test-user': 'secops' },
    });
    expect(res.json()).toMatchObject({ listed: true, match: { severity: 'critical' } });
  });

  it('queues a manual sync and reports 503 when the queue is down', async () => {
    const ok = await app.inject({ method: 'POST', url: '/secops/threat-intel/sync', headers: { 'x-test-user': 'secops' } });
    expect(ok.statusCode).toBe(202);

    enqueueSync.mockResolvedValueOnce(false);
    const down = await app.inject({ method: 'POST', url: '/secops/threat-intel/sync', headers: { 'x-test-user': 'secops' } });
    expect(down.statusCode).toBe(503);
  });
});
