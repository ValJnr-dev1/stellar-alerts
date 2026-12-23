import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ build: vi.fn(), daily: vi.fn(), resolve: vi.fn() }));
vi.mock('../../../middleware/auth.middleware', () => ({ authenticateHook: async (req: any, reply: any) => {
  if (!req.headers.authorization) return reply.code(401).send({ error: 'Unauthorized' });
  req.user = { id: 'user-a' };
} }));
vi.mock('../../../config/env', () => ({ env: {} }));
vi.mock('../../../lib/prisma', () => ({ prisma: {} }));
vi.mock('../../workspaces/workspace.service', () => ({ workspaceService: { resolveActiveWorkspaceContext: mocks.resolve } }));
vi.mock('../department-digest.service', () => ({ DEPARTMENT_PERIODS: { '24h': 1, '7d': 7, '30d': 30 }, departmentDigestService: { build: mocks.build } }));
vi.mock('../department-digest.store', () => ({ readDailyDepartmentDigest: mocks.daily }));
vi.mock('../timeseries-rollup', () => ({ TIME_SERIES_INTERVALS: {}, timeSeriesRollupEngine: {} }));
import { analyticsRoutes } from '../analytics.routes';
import { AuthorizationError } from '../../../lib/errors';
let app: FastifyInstance;
const context = { workspaceId: 'workspace-a', workspaceType: 'business', grantedExperiences: ['merchant'], permissions: ['analytics:read'] };
const headers = { authorization: 'Bearer test', 'x-workspace-id': 'workspace-a' };

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.resolve.mockResolvedValue(context);
  mocks.build.mockResolvedValue({ workspaceId: 'workspace-a', departments: [] });
  mocks.daily.mockResolvedValue({ workspaceId: 'workspace-a', departments: [] });
  app = Fastify(); await app.register(analyticsRoutes); await app.ready();
});
afterEach(async () => { await app.close(); });

it('requires authentication', async () => {
  expect((await app.inject('/analytics/departments')).statusCode).toBe(401);
  expect(mocks.resolve).not.toHaveBeenCalled(); expect(mocks.build).not.toHaveBeenCalled();
});
it('uses resolved membership identity, never a query-string workspace', async () => {
  const response = await app.inject({ url: '/analytics/departments?workspaceId=workspace-b', headers });
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(mocks.resolve).toHaveBeenCalledWith('user-a', 'workspace-a');
  expect(mocks.build).toHaveBeenCalledWith('workspace-a', '24h');
});
it('denies missing analytics:read permission', async () => {
  mocks.resolve.mockResolvedValue({ ...context, permissions: ['payments:read'] });
  expect((await app.inject({ url: '/analytics/departments', headers })).statusCode).toBe(403);
  expect(mocks.build).not.toHaveBeenCalled();
});
it('denies an inaccessible workspace selected through the header', async () => {
  mocks.resolve.mockRejectedValue(new AuthorizationError());
  expect((await app.inject({ url: '/analytics/departments', headers: { ...headers, 'x-workspace-id': 'workspace-b' } })).statusCode).toBe(403);
  expect(mocks.build).not.toHaveBeenCalled();
});
it('requires the Business/Merchant experience', async () => {
  mocks.resolve.mockResolvedValue({ ...context, workspaceType: 'personal' });
  expect((await app.inject({ url: '/analytics/departments', headers })).statusCode).toBe(403);
});
it.each(['7d', '30d'])('accepts period %s', async period => {
  expect((await app.inject({ url: `/analytics/departments?period=${period}`, headers })).statusCode).toBe(200);
  expect(mocks.build).toHaveBeenCalledWith('workspace-a', period);
});
it.each(['toString', 'forever', ''])('rejects invalid period %s', async period => {
  expect((await app.inject({ url: `/analytics/departments?period=${period}`, headers })).statusCode).toBe(400);
  expect(mocks.build).not.toHaveBeenCalled();
});
it('reads daily snapshots only in the authorized workspace', async () => {
  expect((await app.inject({ url: '/analytics/departments?day=2026-12-19', headers })).statusCode).toBe(200);
  expect(mocks.daily).toHaveBeenCalledWith('workspace-a', '2026-12-19');
});
it('rejects ambiguous day and period parameters', async () => {
  expect((await app.inject({ url: '/analytics/departments?day=2026-12-19&period=7d', headers })).statusCode).toBe(400);
  expect(mocks.daily).not.toHaveBeenCalled();
});
