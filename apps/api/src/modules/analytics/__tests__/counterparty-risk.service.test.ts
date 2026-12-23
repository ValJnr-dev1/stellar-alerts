import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));

import {
  CounterpartyRiskService,
  RISK_LIMITS,
  scoreCounterpartyRisk,
  toStroops,
  type CounterpartyEdge,
  type CounterpartyGraphStore,
} from '../counterparty-risk.service';

const T = 'GTARGET';

/** Builds an in-memory graph store from `recipient -> [sender, stroops]` tuples. */
function graph(edges: Record<string, Array<[string, bigint]>>, flagged: string[]): CounterpartyGraphStore & { calls: number } {
  const store = {
    calls: 0,
    async incomingEdges(recipient: string, limit: number): Promise<CounterpartyEdge[]> {
      store.calls += 1;
      return (edges[recipient] ?? [])
        .map(([sender, volumeStroops]) => ({ recipient, sender, volumeStroops }))
        .sort((a, b) => (a.volumeStroops === b.volumeStroops ? a.sender.localeCompare(b.sender) : a.volumeStroops > b.volumeStroops ? -1 : 1))
        .slice(0, limit);
    },
    async flaggedAddresses(addresses: string[]): Promise<Set<string>> {
      return new Set(addresses.filter((a) => flagged.includes(a)));
    },
  };
  return store;
}

describe('scoreCounterpartyRisk (deterministic benchmark)', () => {
  it.each([
    // distance, exposed, total, expected
    [null, 0n, 10_000n, 0],
    [0 as const, 10_000n, 10_000n, 100],
    [1 as const, 3_000n, 10_000n, 79], // 70 + floor(30 * 3000 / 10000) = 70 + 9
    [1 as const, 0n, 10_000n, 70],
    [2 as const, 1_000n, 10_000n, 43], // 40 + floor(30 * 1000 / 10000) = 40 + 3
    [2 as const, 10_000n, 10_000n, 70], // 40 + 30
    [1 as const, 5n, 0n, 70], // zero total volume adds no points
  ])('distance=%s exposed=%s total=%s -> %s', (distance, exposedVolume, totalVolume, expected) => {
    expect(scoreCounterpartyRisk({ distance, exposedVolume, totalVolume })).toBe(expected);
  });

  it('never exceeds 100', () => {
    expect(scoreCounterpartyRisk({ distance: 0, exposedVolume: 999n, totalVolume: 1n })).toBe(100);
  });
});

describe('toStroops', () => {
  it('converts decimal amounts to 7-decimal stroops', () => {
    expect(toStroops('12')).toBe(120_000_000n);
    expect(toStroops('12.5')).toBe(125_000_000n);
    expect(toStroops('0.0000001')).toBe(1n);
    expect(toStroops('12.3000000')).toBe(123_000_000n);
    expect(() => toStroops('-1')).toThrow();
  });
});

describe('CounterpartyRiskService traversal', () => {
  // T receives 3000 from A (flagged), 1000 from B, 6000 from C.
  const baseEdges: Record<string, Array<[string, bigint]>> = {
    [T]: [
      ['GA', 3_000n],
      ['GB', 1_000n],
      ['GC', 6_000n],
    ],
    GA: [],
    GB: [['GX', 500n]],
    GX: [],
    GC: [],
  };

  it('scores a direct link to a flagged counterparty as distance 1', async () => {
    const service = new CounterpartyRiskService(graph(baseEdges, ['GA']));
    const result = await service.assess(T);
    expect(result).toMatchObject({
      score: 79,
      distance: 1,
      flaggedAddresses: ['GA'],
      exposedVolumeStroops: '3000',
      totalVolumeStroops: '10000',
      truncated: false,
    });
  });

  it('finds an indirect 2-hop link through an intermediate counterparty', async () => {
    const service = new CounterpartyRiskService(graph(baseEdges, ['GX']));
    const result = await service.assess(T);
    // Only B's 1000 is exposed (its upstream sender GX is flagged).
    expect(result).toMatchObject({ score: 43, distance: 2, flaggedAddresses: ['GX'], exposedVolumeStroops: '1000' });
  });

  it('does not look beyond two hops', async () => {
    // GY -> GX -> GB -> T: GY is three hops away and must not be found.
    const edges = { ...baseEdges, GX: [['GY', 900n]] };
    const service = new CounterpartyRiskService(graph(edges, ['GY']));
    const result = await service.assess(T);
    expect(result).toMatchObject({ score: 0, distance: null, flaggedAddresses: [] });
  });

  it('scores 100 when the target itself is flagged', async () => {
    const service = new CounterpartyRiskService(graph(baseEdges, [T]));
    expect(await service.assess(T)).toMatchObject({ score: 100, distance: 0 });
  });

  it('returns the same result for the same dataset every time', async () => {
    const service = new CounterpartyRiskService(graph(baseEdges, ['GA', 'GX']));
    const first = await service.assess(T);
    const second = await service.assess(T);
    expect(second).toEqual(first);
    // GA (3000, flagged) and GB (1000, upstream GX flagged) are exposed: 70 + floor(30 * 4000 / 10000) = 82.
    expect(first.score).toBe(82);
  });

  it('caps hop-1 expansion and marks the result truncated', async () => {
    const many: Array<[string, bigint]> = [];
    for (let i = 0; i < RISK_LIMITS.maxHop1Nodes + 10; i++) many.push([`GS${i}`, BigInt(100 + i)]);
    const store = graph({ [T]: many }, []);
    const result = await new CounterpartyRiskService(store).assess(T);
    expect(result.truncated).toBe(true);
    // One query for the target plus one per expanded hop-1 account, never more.
    expect(store.calls).toBeLessThanOrEqual(1 + RISK_LIMITS.maxHop1Nodes);
  });

  it('stops at the visited-node cap so the walk stays bounded', async () => {
    const edges: Record<string, Array<[string, bigint]>> = { [T]: [] };
    for (let i = 0; i < 50; i++) {
      const hop1 = `H${i}`;
      edges[T].push([hop1, 1_000n]);
      edges[hop1] = [];
      for (let j = 0; j < 50; j++) {
        edges[hop1].push([`U${i}_${j}`, 10n]);
      }
    }
    const store = graph(edges, []);
    const result = await new CounterpartyRiskService(store).assess(T);
    expect(result.truncated).toBe(true);
    expect(store.calls).toBeLessThanOrEqual(1 + RISK_LIMITS.maxHop1Nodes);
  });
});
