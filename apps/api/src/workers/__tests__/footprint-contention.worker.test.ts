import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LedgerContentionReport } from '../../modules/soroban/footprint-contention.service';

// Keep the suite free of DB/Redis/RPC side effects.
vi.mock('../../modules/stellar/alert-delivery', () => ({
  deliverUserAlert: vi.fn(),
  escapeTelegramHtml: (s: string) => s,
}));
vi.mock('../../lib/prisma', () => ({ prisma: {} }));

import {
  ContentionPollerDeps,
  buildFootprintContentionWorker,
  createContentionPoller,
  parseFootprintContentionConfig,
  runFootprintContentionWorker,
} from '../footprint-contention.worker';

function report(ledgerSeq: number, alerts = 0): LedgerContentionReport {
  return {
    ledgerSeq,
    sorobanTxCount: 1,
    skippedTxCount: 0,
    hotspots: [],
    contracts: [],
    alerts: Array.from({ length: alerts }, () => ({}) as LedgerContentionReport['alerts'][number]),
  };
}

/** Fake ingestor mirroring FootprintContentionIngestor's cursor behaviour. */
function fakeDeps(overrides: Partial<ContentionPollerDeps> = {}) {
  const state = { last: null as number | null, latest: 1000 };
  const pollOnce = vi.fn(async (from?: number) => {
    const start = from ?? (state.last === null ? null : state.last + 1);
    if (start === null) throw new Error('pollOnce needs a starting ledger on its first run');
    const reports = [];
    for (let l = start; l <= state.latest; l += 1) reports.push(report(l, l === state.latest ? 1 : 0));
    state.last = Math.max(state.latest, state.last ?? state.latest);
    return reports;
  });
  const deps: ContentionPollerDeps = {
    ingestor: {
      pollOnce,
      get lastProcessedLedger() {
        return state.last;
      },
    },
    latestLedger: vi.fn(async () => state.latest),
    refreshMonitored: vi.fn(async () => undefined),
    publish: vi.fn(async () => undefined),
    ...overrides,
  };
  return { deps, state, pollOnce };
}

describe('parseFootprintContentionConfig', () => {
  it('applies the documented defaults', () => {
    expect(parseFootprintContentionConfig({})).toEqual({ enabled: true, intervalMs: 15_000, threshold: 0.3, windowLedgers: 720 });
  });

  it('parses explicit values', () => {
    expect(
      parseFootprintContentionConfig({
        FOOTPRINT_CONTENTION_ENABLED: 'FALSE',
        FOOTPRINT_CONTENTION_INTERVAL_MS: '5000',
        FOOTPRINT_CONTENTION_THRESHOLD: '0.45',
        FOOTPRINT_CONTENTION_WINDOW_LEDGERS: '120',
      }),
    ).toEqual({ enabled: false, intervalMs: 5000, threshold: 0.45, windowLedgers: 120 });
  });

  it.each([
    ['FOOTPRINT_CONTENTION_THRESHOLD', '30'],
    ['FOOTPRINT_CONTENTION_THRESHOLD', '0'],
    ['FOOTPRINT_CONTENTION_THRESHOLD', 'abc'],
    ['FOOTPRINT_CONTENTION_INTERVAL_MS', '10'],
    ['FOOTPRINT_CONTENTION_INTERVAL_MS', '1500.5'],
    ['FOOTPRINT_CONTENTION_WINDOW_LEDGERS', '0'],
  ])('rejects %s=%s', (key, value) => {
    expect(() => parseFootprintContentionConfig({ [key]: value })).toThrow(new RegExp(key));
  });
});

describe('env schema', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('exposes the footprint contention variables with defaults', async () => {
    vi.resetModules();
    const { env } = await import('../../config/env');
    expect(env.FOOTPRINT_CONTENTION_ENABLED).toBe('true');
    expect(env.FOOTPRINT_CONTENTION_INTERVAL_MS).toBe('15000');
    expect(env.FOOTPRINT_CONTENTION_THRESHOLD).toBe('0.3');
    expect(env.FOOTPRINT_CONTENTION_WINDOW_LEDGERS).toBe('720');
  });

  it('passes overrides through to the worker config', async () => {
    vi.stubEnv('FOOTPRINT_CONTENTION_THRESHOLD', '0.5');
    vi.stubEnv('FOOTPRINT_CONTENTION_ENABLED', 'false');
    vi.resetModules();
    const { env } = await import('../../config/env');
    expect(parseFootprintContentionConfig(env)).toMatchObject({ enabled: false, threshold: 0.5 });
  });
});

describe('createContentionPoller', () => {
  it('starts at the latest ledger, then resumes after the last covered ledger', async () => {
    const { deps, state, pollOnce } = fakeDeps();
    const poller = createContentionPoller(deps, 1000);

    expect(await poller.tick()).toEqual({ ledgers: 1, alerts: 1, lastLedger: 1000 });
    expect(pollOnce).toHaveBeenLastCalledWith(1000);

    state.latest = 1003;
    expect(await poller.tick()).toEqual({ ledgers: 3, alerts: 1, lastLedger: 1003 });
    expect(pollOnce).toHaveBeenLastCalledWith();
    expect(deps.refreshMonitored).toHaveBeenCalledTimes(2);
    expect(deps.publish).toHaveBeenCalledTimes(2);
  });

  it('skips the tick while the latest ledger is unknown', async () => {
    const { deps, pollOnce } = fakeDeps({ latestLedger: vi.fn(async () => 0) });
    expect(await createContentionPoller(deps, 1000).tick()).toBeNull();
    expect(pollOnce).not.toHaveBeenCalled();
  });

  it('restarts from the latest ledger after a failed poll instead of retrying a stale cursor', async () => {
    const { deps, state, pollOnce } = fakeDeps();
    const poller = createContentionPoller(deps, 1000);
    await poller.tick();

    pollOnce.mockRejectedValueOnce(new Error('startLedger must be within the ledger range'));
    state.latest = 5000;
    expect(await poller.tick()).toBeNull();
    await poller.tick();
    expect(pollOnce).toHaveBeenLastCalledWith(5000);
  });

  it('keeps polling when the watched-contract refresh or publishing fails', async () => {
    const { deps } = fakeDeps({
      refreshMonitored: vi.fn().mockRejectedValue(new Error('db down')),
      publish: vi.fn().mockRejectedValue(new Error('redis down')),
    });
    expect(await createContentionPoller(deps, 1000).tick()).toMatchObject({ ledgers: 1 });
  });

  it('never runs overlapping ticks', async () => {
    let release: () => void = () => undefined;
    const { deps } = fakeDeps({
      refreshMonitored: vi.fn(() => new Promise<void>((resolve) => (release = resolve))),
    });
    const poller = createContentionPoller(deps, 1000);
    const first = poller.tick();
    expect(await poller.tick()).toBeNull();
    release();
    expect(await first).toMatchObject({ ledgers: 1 });
  });

  it('schedules ticks on the configured interval until stopped', async () => {
    vi.useFakeTimers();
    try {
      const { deps } = fakeDeps();
      const poller = createContentionPoller(deps, 10_000);
      poller.start();
      poller.start(); // idempotent
      await vi.advanceTimersByTimeAsync(0);
      expect(deps.refreshMonitored).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(deps.refreshMonitored).toHaveBeenCalledTimes(4);

      poller.stop();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(deps.refreshMonitored).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('worker wiring', () => {
  it('builds an analyzer with the configured threshold and window', () => {
    const { analyzer } = buildFootprintContentionWorker({ enabled: true, intervalMs: 5000, threshold: 0.4, windowLedgers: 60 });
    expect(analyzer.settings).toMatchObject({ threshold: 0.4, windowLedgers: 60 });
  });

  it('monitors only contracts in the watched-contract registry', async () => {
    const watched = 'CAKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBJRD5';
    vi.doMock('../../lib/soroban', () => ({
      loadContractRegistry: vi.fn(async () => new Map()),
      getActiveContractIds: () => [watched],
      getSorobanLatestLedger: vi.fn(async () => 0),
    }));
    try {
      const { analyzer, poller } = buildFootprintContentionWorker({ enabled: true, intervalMs: 5000, threshold: 0.3, windowLedgers: 60 });
      // latestLedger is 0, so the tick refreshes the registry and then stops.
      expect(await poller.tick()).toBeNull();
      const isMonitored = (analyzer as unknown as { isMonitored: (id: string) => boolean }).isMonitored;
      expect(isMonitored(watched)).toBe(true);
      expect(isMonitored('CB'.padEnd(56, 'A'))).toBe(false);
    } finally {
      vi.doUnmock('../../lib/soroban');
    }
  });

  it('stays idle when disabled', () => {
    expect(runFootprintContentionWorker({ FOOTPRINT_CONTENTION_ENABLED: 'false' })).toBeNull();
  });
});

describe('supervisor', () => {
  afterEach(() => {
    vi.doUnmock('../../config/env');
    vi.resetModules();
  });

  it.each([
    ['true', true],
    ['false', false],
  ])('spawns the worker only when FOOTPRINT_CONTENTION_ENABLED=%s', async (flag, expected) => {
    vi.resetModules();
    vi.doMock('../../config/env', () => ({ env: { FOOTPRINT_CONTENTION_ENABLED: flag } }));
    const { WorkerSupervisor, startSupervisor } = await import('../supervisor');
    const spawn = vi.spyOn(WorkerSupervisor.prototype, 'spawn').mockImplementation(() => undefined);
    startSupervisor();
    const spawned = spawn.mock.calls.some(([, file]) => file === 'footprint-contention.worker');
    expect(spawned).toBe(expected);
    spawn.mockRestore();
  });
});
