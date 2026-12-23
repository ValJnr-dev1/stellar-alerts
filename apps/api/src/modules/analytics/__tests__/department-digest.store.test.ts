import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), buildDaily: vi.fn() }));
vi.mock('../../../lib/redis', () => ({ redisCache: { get: mocks.get, set: mocks.set } }));
vi.mock('../department-digest.service', () => {
  // Date validation is covered by the service tests; isolate the cache here.
  return { departmentDayWindow: (day: string) => {
    const start = new Date(`${day}T00:00:00.000Z`);
    return { start, end: new Date(start.getTime() + 86400000) };
  }, departmentDigestService: { buildDaily: mocks.buildDaily } };
});
import { readDailyDepartmentDigest, saveDailyDepartmentDigest } from '../department-digest.store';
const digest = { workspaceId: 'workspace-a', windowStart: '2026-12-19T00:00:00.000Z', windowEnd: '2026-12-20T00:00:00.000Z', assets: [], departments: [], paymentCount: 0 };
beforeEach(() => { vi.clearAllMocks(); mocks.get.mockResolvedValue(null); mocks.buildDaily.mockResolvedValue(digest); });
it('persists a deterministic workspace/day snapshot for 35 days', async () => {
  await saveDailyDepartmentDigest('workspace-a', '2026-12-19');
  expect(mocks.buildDaily).toHaveBeenCalledWith('workspace-a', '2026-12-19');
  expect(mocks.set).toHaveBeenCalledWith('analytics:departments:workspace-a:2026-12-19', JSON.stringify(digest), 35 * 86400);
});
it('uses cached daily data without recalculating', async () => {
  mocks.get.mockResolvedValue(JSON.stringify(digest));
  expect(await readDailyDepartmentDigest('workspace-a', '2026-12-19')).toEqual(digest);
  expect(mocks.buildDaily).not.toHaveBeenCalled();
});
it.each(['not-json', JSON.stringify({ ...digest, workspaceId: 'workspace-b' }), JSON.stringify({ ...digest, departments: null })])('rebuilds corrupt or wrong-tenant cache data', async cached => {
  mocks.get.mockResolvedValue(cached);
  expect(await readDailyDepartmentDigest('workspace-a', '2026-12-19')).toEqual(digest);
  expect(mocks.buildDaily).toHaveBeenCalledWith('workspace-a', '2026-12-19');
});
