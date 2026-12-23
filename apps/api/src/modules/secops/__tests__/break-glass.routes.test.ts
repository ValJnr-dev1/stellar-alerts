import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  asPrisma,
  createFakePrisma,
  emptyStore,
  TEST_BREAK_GLASS_SECRET,
  type FakeStore,
} from './break-glass.fixtures';

const shared = vi.hoisted(() => ({
  prisma: {} as Record<string, unknown>,
}));

vi.mock('../../../lib/prisma', () => ({
  prisma: new Proxy(
    {},
    { get: (_target, prop: string) => (shared.prisma as Record<string, unknown>)[prop] },
  ),
}));

vi.mock('../../../config/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../config/env')>();
  return { ...actual, env: { ...actual.env, ADMIN_USER_IDS: '', ADMIN_EMAILS: '' } };
});

vi.mock('../../../middleware/auth.middleware', () => ({
  authenticateHook: async (request: { headers: Record<string, unknown>; user?: unknown }, reply: { status: (n: number) => { send: (b: unknown) => unknown } }) => {
    const userId = request.headers['x-test-user'];
    if (typeof userId !== 'string') {
      return reply.status(401).send({ code: 'AUTH_REQUIRED' });
    }
    request.user = { id: userId, email: `${userId}@platform.test` };
  },
}));

import { breakGlassRoutes } from '../break-glass.routes';
import { BreakGlassService } from '../break-glass.service';
import { ForensicQueries } from '../forensic-queries';

describe('break-glass routes (#1160)', () => {
  let app: FastifyInstance;
  let store: FakeStore;
  let fake: ReturnType<typeof createFakePrisma>;
  let now: Date;
  let webhooks: { getWebhooks: ReturnType<typeof vi.fn>; getWebhookLogs: ReturnType<typeof vi.fn> };

  const as = (user: string, extra: Record<string, string> = {}) => ({ 'x-test-user': user, ...extra });

  beforeEach(async () => {
    store = emptyStore();
    now = new Date('2026-12-19T10:00:00.000Z');
    fake = createFakePrisma(store, () => now);
    shared.prisma = fake as unknown as Record<string, unknown>;
    webhooks = {
      getWebhooks: vi.fn(async (userId: string) => [{ id: `hook-of-${userId}`, url: 'https://example.test/hook' }]),
      getWebhookLogs: vi.fn(async () => ({ data: [{ id: 'log-1', statusCode: 500 }], nextCursor: null })),
    };

    const service = new BreakGlassService({
      prisma: asPrisma(fake),
      secret: () => TEST_BREAK_GLASS_SECRET,
      sessionSecret: () => 'session-secret',
      now: () => now,
      requestTtlMinutes: 60,
      notifyOwnerDefault: false,
      notifier: vi.fn(async () => undefined),
    });
    const forensics = new ForensicQueries({ prisma: asPrisma(fake), webhooks });

    app = Fastify();
    await app.register(breakGlassRoutes, { service, forensics });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  async function issueToken(): Promise<{ grantId: string; token: string }> {
    const created = await app.inject({
      method: 'POST',
      url: '/secops/break-glass/grants',
      headers: as('secops-a'),
      payload: {
        ticketReference: 'INC-4821',
        workspaceId: 'ws-1',
        justification: 'Customer reports webhook deliveries failing since 09:00 UTC.',
        ttlMinutes: 15,
      },
    });
    expect(created.statusCode).toBe(201);
    const grantId = created.json().grant.id as string;

    const approved = await app.inject({
      method: 'POST',
      url: `/secops/break-glass/grants/${grantId}/approve`,
      headers: as('secops-b'),
    });
    expect(approved.statusCode).toBe(200);

    const activated = await app.inject({
      method: 'POST',
      url: `/secops/break-glass/grants/${grantId}/activate`,
      headers: as('secops-a'),
    });
    expect(activated.statusCode).toBe(201);
    expect(activated.headers['cache-control']).toBe('no-store');
    return { grantId, token: activated.json().token as string };
  }

  it('requires authentication', async () => {
    const res = await app.inject({ method: 'GET', url: '/secops/break-glass/grants' });
    expect(res.statusCode).toBe(401);
  });

  it('rejects users without a platform role', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/secops/break-glass/grants',
      headers: as('customer'),
      payload: {},
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('PLATFORM_ROLE_REQUIRED');
    expect(store.grants).toHaveLength(0);
  });

  it('returns 400 for a request missing the ticket reference', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/secops/break-glass/grants',
      headers: as('secops-a'),
      payload: { workspaceId: 'ws-1', justification: 'x'.repeat(30), ttlMinutes: 15 },
    });
    expect(res.statusCode).toBe(400);
  });

  it('blocks self-approval over HTTP', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/secops/break-glass/grants',
      headers: as('secops-a'),
      payload: {
        ticketReference: 'INC-1',
        workspaceId: 'ws-1',
        justification: 'Investigating stuck ingestion cursor for this tenant.',
        ttlMinutes: 60,
      },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/secops/break-glass/grants/${created.json().grant.id}/approve`,
      headers: as('secops-a'),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('BREAK_GLASS_SELF_APPROVAL');
  });

  it('serves workspace config under a valid token and audits the query before it runs', async () => {
    const { grantId, token } = await issueToken();

    const res = await app.inject({
      method: 'GET',
      url: '/secops/forensics/workspaces/ws-1/config',
      headers: as('secops-a', { 'x-break-glass-token': token }),
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toMatchObject({ success: true, grantId, workspace: { id: 'ws-1', name: 'Acme' } });

    const queries = store.platformAudit.filter((r) => r.action === 'break_glass.query');
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({
      actorUserId: 'secops-a',
      targetId: 'ws-1',
      metadata: expect.objectContaining({
        grantId,
        route: '/secops/forensics/workspaces/:workspaceId/config',
        method: 'GET',
      }),
    });
  });

  it('lists the workspace webhooks and their delivery logs via the webhooks service', async () => {
    const { token } = await issueToken();
    const headers = as('secops-a', { 'x-break-glass-token': token });

    const list = await app.inject({ method: 'GET', url: '/secops/forensics/workspaces/ws-1/webhooks', headers });
    expect(list.statusCode).toBe(200);
    expect(webhooks.getWebhooks).toHaveBeenCalledWith('customer');
    expect(list.json().webhooks[0]).toMatchObject({ ownerUserId: 'customer' });

    const logs = await app.inject({
      method: 'GET',
      url: '/secops/forensics/workspaces/ws-1/webhooks/hook-1/logs?limit=5',
      headers,
    });
    expect(logs.statusCode).toBe(200);
    expect(webhooks.getWebhookLogs).toHaveBeenCalledWith('hook-1', 'customer', 5, undefined);
    expect(store.platformAudit.filter((r) => r.action === 'break_glass.query')).toHaveLength(2);
  });

  it('404s for a webhook that belongs to another tenant', async () => {
    const { token } = await issueToken();
    const res = await app.inject({
      method: 'GET',
      url: '/secops/forensics/workspaces/ws-1/webhooks/hook-2/logs',
      headers: as('secops-a', { 'x-break-glass-token': token }),
    });
    expect(res.statusCode).toBe(404);
    expect(webhooks.getWebhookLogs).not.toHaveBeenCalled();
  });

  it('rejects forensic queries without a token', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/secops/forensics/workspaces/ws-1/config',
      headers: as('secops-a'),
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe('BREAK_GLASS_TOKEN_REQUIRED');
  });

  it('rejects the token on a different workspace and audits the rejection', async () => {
    const { token } = await issueToken();
    const res = await app.inject({
      method: 'GET',
      url: '/secops/forensics/workspaces/ws-2/config',
      headers: as('secops-a', { 'x-break-glass-token': token }),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('BREAK_GLASS_WORKSPACE_MISMATCH');
    expect(store.platformAudit.at(-1)).toMatchObject({
      action: 'break_glass.query_rejected',
      targetId: 'ws-2',
      metadata: expect.objectContaining({ code: 'BREAK_GLASS_WORKSPACE_MISMATCH' }),
    });
  });

  it('rejects the token when presented by the approver', async () => {
    const { token } = await issueToken();
    const res = await app.inject({
      method: 'GET',
      url: '/secops/forensics/workspaces/ws-1/config',
      headers: as('secops-b', { 'x-break-glass-token': token }),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('BREAK_GLASS_TOKEN_SUBJECT_MISMATCH');
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)('refuses %s on forensic paths', async (method) => {
    const { token } = await issueToken();
    const res = await app.inject({
      method,
      url: '/secops/forensics/workspaces/ws-1/config',
      headers: as('secops-a', { 'x-break-glass-token': token }),
      payload: {},
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('BREAK_GLASS_READ_ONLY');
  });

  it('refuses the query (503) when the audit log cannot be written', async () => {
    const { token } = await issueToken();
    fake.$transaction.mockRejectedValueOnce(new Error('db unavailable'));
    const spy = vi.spyOn(fake.workspace, 'findUnique');

    const res = await app.inject({
      method: 'GET',
      url: '/secops/forensics/workspaces/ws-1/config',
      headers: as('secops-a', { 'x-break-glass-token': token }),
    });

    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('BREAK_GLASS_AUDIT_UNAVAILABLE');
    expect(spy).not.toHaveBeenCalled();
  });

  it('cannot renew: re-activating after use fails, and the token dies at its TTL', async () => {
    const { grantId, token } = await issueToken();
    const again = await app.inject({
      method: 'POST',
      url: `/secops/break-glass/grants/${grantId}/activate`,
      headers: as('secops-a'),
    });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe('BREAK_GLASS_APPROVAL_CONSUMED');

    now = new Date(now.getTime() + 15 * 60_000);
    const res = await app.inject({
      method: 'GET',
      url: '/secops/forensics/workspaces/ws-1/config',
      headers: as('secops-a', { 'x-break-glass-token': token }),
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe('BREAK_GLASS_TOKEN_EXPIRED');
  });

  it('revocation takes effect on the next query', async () => {
    const { grantId, token } = await issueToken();
    const revoke = await app.inject({
      method: 'POST',
      url: `/secops/break-glass/grants/${grantId}/revoke`,
      headers: as('secops-b'),
      payload: { reason: 'Incident closed' },
    });
    expect(revoke.statusCode).toBe(200);

    const res = await app.inject({
      method: 'GET',
      url: '/secops/forensics/workspaces/ws-1/config',
      headers: as('secops-a', { 'x-break-glass-token': token }),
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe('BREAK_GLASS_GRANT_INACTIVE');
  });

  it('exposes the grant and its audit trail to platform staff', async () => {
    const { grantId, token } = await issueToken();
    await app.inject({
      method: 'GET',
      url: '/secops/forensics/workspaces/ws-1/config',
      headers: as('secops-a', { 'x-break-glass-token': token }),
    });

    const grant = await app.inject({ method: 'GET', url: `/secops/break-glass/grants/${grantId}`, headers: as('admin-c') });
    expect(grant.json().grant).toMatchObject({ status: 'active', queryCount: 1 });
    expect(grant.json().grant).not.toHaveProperty('tokenHash');

    const audit = await app.inject({
      method: 'GET',
      url: `/secops/break-glass/grants/${grantId}/audit`,
      headers: as('admin-c'),
    });
    expect(audit.json().entries.map((e: { action: string }) => e.action)).toContain('break_glass.query');

    const list = await app.inject({
      method: 'GET',
      url: '/secops/break-glass/grants?status=active',
      headers: as('secops-b'),
    });
    expect(list.json().grants).toHaveLength(1);
  });
});
