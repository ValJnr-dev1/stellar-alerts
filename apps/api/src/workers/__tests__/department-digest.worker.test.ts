import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ findMany: vi.fn(), save: vi.fn(), schedule: vi.fn() }));
vi.mock('node-cron', () => ({ default: { schedule: mocks.schedule } }));
vi.mock('../../lib/prisma', () => ({ prisma: { workspace: { findMany: mocks.findMany } } }));
vi.mock('../../lib/logger', () => ({ createLogger: () => ({ info: vi.fn(), error: vi.fn() }) }));
vi.mock('../../modules/analytics/department-digest.service', () => ({ departmentDayWindow: vi.fn() }));
vi.mock('../../modules/analytics/department-digest.store', () => ({ saveDailyDepartmentDigest: mocks.save }));
import { runDepartmentDigestJob, scheduleDepartmentDigests } from '../department-digest.worker';
beforeEach(() => { vi.clearAllMocks(); mocks.findMany.mockResolvedValue([]); mocks.save.mockResolvedValue({}); });
it('schedules midnight UTC without overlapping runs', () => {
  scheduleDepartmentDigests();
  expect(mocks.schedule).toHaveBeenCalledWith('0 0 * * *', expect.any(Function), { timezone: 'UTC', noOverlap: true });
});
it('builds the previous UTC day independently for each active business workspace', async () => {
  mocks.findMany.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
  expect(await runDepartmentDigestJob(new Date('2026-01-01T00:00:00Z'))).toEqual({ completed: 2, failed: 0 });
  expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { type: 'business', status: 'active' }, take: 100 }));
  expect(mocks.save.mock.calls).toEqual([['a', '2025-12-31'], ['b', '2025-12-31']]);
});
it('continues after an individual workspace fails', async () => {
  mocks.findMany.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
  mocks.save.mockRejectedValueOnce(new Error('unavailable'));
  expect(await runDepartmentDigestJob()).toEqual({ completed: 1, failed: 1 });
});
it('pages workspace discovery with a bounded batch size', async () => {
  mocks.findMany.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => ({ id: `w-${i}` }))).mockResolvedValueOnce([]);
  await runDepartmentDigestJob();
  expect(mocks.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: { id: 'w-99' }, skip: 1, take: 100 }));
});
