import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/prisma', () => ({ prisma: { $disconnect: vi.fn() } }));
vi.mock('../../lib/queue', () => ({ createRedisConnectionConfig: () => ({}) }));
vi.mock('../../modules/secops/threat-intel.service', () => ({ threatIntelService: {} }));
vi.mock('../../modules/secops/threat-intel.queue', () => ({
  THREAT_INTEL_QUEUE_NAME: 'threat-intel',
  scheduleFeedSync: vi.fn(),
}));

import { createThreatIntelProcessor } from '../threat-intel-sync.worker';
import type { ThreatIntelService } from '../../modules/secops/threat-intel.service';

function fakeService(overrides: Partial<Record<'syncFeeds' | 'runRetroactiveScan', ReturnType<typeof vi.fn>>> = {}) {
  return {
    syncFeeds: vi.fn(async () => [{ sourceId: 'a', created: 1 }]),
    runRetroactiveScan: vi.fn(async (indicatorId: string) => ({ indicatorId, scanned: 3, matches: 1 })),
    ...overrides,
  } as unknown as ThreatIntelService & {
    syncFeeds: ReturnType<typeof vi.fn>;
    runRetroactiveScan: ReturnType<typeof vi.fn>;
  };
}

describe('threat-intel sync worker processor (#1159)', () => {
  it('runs a feed sync for sync jobs', async () => {
    const service = fakeService();
    const result = await createThreatIntelProcessor(service)({ data: { kind: 'sync' } });
    expect(service.syncFeeds).toHaveBeenCalledTimes(1);
    expect(result).toEqual([{ sourceId: 'a', created: 1 }]);
  });

  it('tolerates a partially failing sync but fails the job when every feed failed', async () => {
    const partial = fakeService({
      syncFeeds: vi.fn(async () => [{ sourceId: 'a', created: 1 }, { sourceId: 'b', error: 'boom' }]),
    });
    await expect(createThreatIntelProcessor(partial)({ data: { kind: 'sync' } })).resolves.toHaveLength(2);

    const allFailed = fakeService({
      syncFeeds: vi.fn(async () => [{ sourceId: 'a', error: 'x' }, { sourceId: 'b', error: 'y' }]),
    });
    await expect(createThreatIntelProcessor(allFailed)({ data: { kind: 'sync' } })).rejects.toThrow(
      'All 2 threat feeds failed to sync',
    );
  });

  it('treats "no feeds configured" as a successful no-op', async () => {
    const service = fakeService({ syncFeeds: vi.fn(async () => []) });
    await expect(createThreatIntelProcessor(service)({ data: { kind: 'sync' } })).resolves.toEqual([]);
  });

  it('runs retroactive scans for retro-scan jobs', async () => {
    const service = fakeService();
    const result = await createThreatIntelProcessor(service)({ data: { kind: 'retro-scan', indicatorId: 'ind-1' } });
    expect(service.runRetroactiveScan).toHaveBeenCalledWith('ind-1');
    expect(result).toMatchObject({ indicatorId: 'ind-1', matches: 1 });
  });
});
