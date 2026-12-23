import type { DepartmentDigest } from '@stellar-alerts/shared';
import { redisCache } from '../../lib/redis';
import { departmentDayWindow, departmentDigestService } from './department-digest.service';

const RETENTION_SECONDS = 35 * 24 * 60 * 60;
const key = (workspaceId: string, day: string) => `analytics:departments:${workspaceId}:${day}`;

export async function saveDailyDepartmentDigest(workspaceId: string, day: string): Promise<DepartmentDigest> {
  const digest = await departmentDigestService.buildDaily(workspaceId, day);
  await redisCache.set(key(workspaceId, day), JSON.stringify(digest), RETENTION_SECONDS);
  return digest;
}

export async function readDailyDepartmentDigest(workspaceId: string, day: string): Promise<DepartmentDigest> {
  const { start, end } = departmentDayWindow(day);
  const cached = await redisCache.get(key(workspaceId, day));
  if (cached) {
    try {
      const digest = JSON.parse(cached) as DepartmentDigest;
      if (digest.workspaceId === workspaceId && digest.windowStart === start.toISOString() &&
          digest.windowEnd === end.toISOString() && Number.isSafeInteger(digest.paymentCount) &&
          Array.isArray(digest.assets) && Array.isArray(digest.departments)) return digest;
    } catch { /* Rebuild if an old or corrupt cache entry is encountered. */ }
  }
  return departmentDigestService.buildDaily(workspaceId, day);
}
