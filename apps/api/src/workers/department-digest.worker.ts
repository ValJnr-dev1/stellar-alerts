import cron from 'node-cron';
import { prisma } from '../lib/prisma';
import { createLogger } from '../lib/logger';
import { departmentDayWindow } from '../modules/analytics/department-digest.service';
import { saveDailyDepartmentDigest } from '../modules/analytics/department-digest.store';

const logger = createLogger({ module: 'DepartmentDigestWorker' });

/** Re-running a day replaces the same workspace/day key; it never sends email. */
export async function runDepartmentDigestJob(now = new Date()): Promise<{ completed: number; failed: number }> {
  const day = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  departmentDayWindow(day);
  let cursor: string | undefined;
  let completed = 0;
  let failed = 0;
  for (;;) {
    const workspaces = await prisma.workspace.findMany({
      where: { type: 'business', status: 'active' },
      select: { id: true }, orderBy: { id: 'asc' }, take: 100,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    for (const workspace of workspaces) {
      try {
        await saveDailyDepartmentDigest(workspace.id, day);
        completed += 1;
      } catch {
        failed += 1;
        logger.error({ workspaceId: workspace.id, day }, 'Failed to build department digest');
      }
    }
    if (workspaces.length < 100) break;
    cursor = workspaces[workspaces.length - 1].id;
  }
  logger.info({ day, completed, failed }, 'Daily department digests built');
  return { completed, failed };
}

export function scheduleDepartmentDigests() {
  return cron.schedule('0 0 * * *', async () => {
    try { await runDepartmentDigestJob(); }
    catch { logger.error('Scheduled department digest job failed'); }
  }, { timezone: 'UTC', noOverlap: true });
}

if (require.main === module) {
  const task = scheduleDepartmentDigests();
  const stop = async () => { await task.stop(); await task.destroy(); await prisma.$disconnect(); process.exit(0); };
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
}
