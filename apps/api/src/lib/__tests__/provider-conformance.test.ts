import { describe, it, expect, vi } from 'vitest';
import { HorizonPool } from '../horizon-pool';
import {
  ProviderPoolExhaustedError,
  ProviderQuarantine,
  classifyHorizonConformance,
  classifySorobanConformance,
} from '../provider-conformance';

const PASSPHRASE = 'Test SDF Network ; September 2015';
const OTHER_PASSPHRASE = 'Public Global Stellar Network ; September 2015';
const FULL_LINKS = { ledgers: {}, payments: {}, accounts: {} };

const NODE_A = 'https://horizon-a.example.org';
const NODE_B = 'https://horizon-b.example.org';
const NODE_C = 'https://horizon-c.example.org';

interface FakeNode {
  passphrase?: string;
  links?: Record<string, unknown>;
  sequence?: number;
  rootError?: Error;
  ledgerError?: Error;
}

function fakeServer(node: FakeNode) {
  const limit = vi.fn();
  const root = vi.fn(async () => {
    if (node.rootError) throw node.rootError;
    return { network_passphrase: node.passphrase ?? PASSPHRASE, _links: node.links ?? FULL_LINKS };
  });
  const call = vi.fn(async () => {
    if (node.ledgerError) throw node.ledgerError;
    return { records: [{ sequence: node.sequence ?? 1000 }] };
  });
  const builder = {
    order: vi.fn(() => builder),
    limit: vi.fn((n: number) => {
      limit(n);
      return builder;
    }),
    call,
  };
  return { server: { ledgers: vi.fn(() => builder), root }, root, limit, call };
}

function buildPool(nodes: Record<string, FakeNode>) {
  const endpoints = Object.keys(nodes);
  const pool = new HorizonPool({
    endpoints,
    expectedNetworkPassphrase: PASSPHRASE,
    requestTimeoutMs: 1000,
  });
  const fakes = new Map(endpoints.map((url) => [url, fakeServer(nodes[url])]));
  vi.spyOn(pool, 'getServer').mockImplementation((url: string) => fakes.get(url)!.server as never);
  return { pool, fakes };
}

describe('classifyHorizonConformance (#1213)', () => {
  const base = { expectedPassphrase: PASSPHRASE, ledgerSequence: 10 };

  it('reports healthy when passphrase, links and ledger progression match', () => {
    expect(classifyHorizonConformance({ ...base, root: { network_passphrase: PASSPHRASE, _links: FULL_LINKS } }))
      .toEqual({ status: 'healthy', reason: null });
  });

  it('reports unreachable-style gaps as unsupported when the root document is missing', () => {
    expect(classifyHorizonConformance({ ...base, root: null }).status).toBe('unsupported-capability');
  });

  it('reports wrong-network when the advertised passphrase differs', () => {
    const verdict = classifyHorizonConformance({
      ...base,
      root: { network_passphrase: OTHER_PASSPHRASE, _links: FULL_LINKS },
    });
    expect(verdict).toEqual({ status: 'wrong-network', reason: 'network passphrase mismatch' });
  });

  it('reports partial capability failure when a required link is missing', () => {
    const verdict = classifyHorizonConformance({
      ...base,
      root: { network_passphrase: PASSPHRASE, _links: { ledgers: {} } },
    });
    expect(verdict).toEqual({ status: 'unsupported-capability', reason: 'missing capability: payments' });
  });

  it('reports unsupported when no ledger progression is observed', () => {
    const verdict = classifyHorizonConformance({
      expectedPassphrase: PASSPHRASE,
      ledgerSequence: 0,
      root: { network_passphrase: PASSPHRASE, _links: FULL_LINKS },
    });
    expect(verdict.status).toBe('unsupported-capability');
  });
});

describe('classifySorobanConformance (#1213)', () => {
  it('checks the passphrase only when both sides are known', () => {
    expect(classifySorobanConformance({ ledgerSequence: 5 })).toEqual({ status: 'healthy', reason: null });
    expect(classifySorobanConformance({ ledgerSequence: 5, expectedPassphrase: PASSPHRASE, passphrase: OTHER_PASSPHRASE }).status)
      .toBe('wrong-network');
    expect(classifySorobanConformance({ ledgerSequence: 5, expectedPassphrase: PASSPHRASE, passphrase: PASSPHRASE }).status)
      .toBe('healthy');
    expect(classifySorobanConformance({ ledgerSequence: 5, supportsNetworkQuery: false }).status)
      .toBe('unsupported-capability');
  });
});

describe('ProviderQuarantine recovery (#1213)', () => {
  const at = (status: 'healthy' | 'unreachable') => ({
    status,
    reason: status === 'healthy' ? null : 'down',
    ledgerSequence: 1,
    checkedAt: Date.now(),
  });

  it('quarantines on the first failing probe and needs consecutive healthy probes to recover', () => {
    const quarantine = new ProviderQuarantine(2);
    quarantine.record(NODE_A, at('unreachable'));
    expect(quarantine.isExcluded(NODE_A)).toBe(true);

    quarantine.record(NODE_A, at('healthy'));
    expect(quarantine.isExcluded(NODE_A)).toBe(true);

    quarantine.record(NODE_A, at('healthy'));
    expect(quarantine.isExcluded(NODE_A)).toBe(false);
  });

  it('resets the healthy streak when a recovering provider fails again', () => {
    const quarantine = new ProviderQuarantine(2);
    quarantine.record(NODE_A, at('unreachable'));
    quarantine.record(NODE_A, at('healthy'));
    quarantine.record(NODE_A, at('unreachable'));
    quarantine.record(NODE_A, at('healthy'));
    expect(quarantine.isExcluded(NODE_A)).toBe(true);
    expect(quarantine.get(NODE_A)?.consecutiveHealthy).toBe(1);
  });
});

describe('HorizonPool conformance exclusion (#1213)', () => {
  it('excludes a wrong-network provider without disturbing healthy members', async () => {
    const { pool } = buildPool({
      [NODE_A]: { passphrase: OTHER_PASSPHRASE },
      [NODE_B]: {},
      [NODE_C]: {},
    });

    await pool.probeAll();

    expect(pool.getActiveNode()).toBe(NODE_B);
    const byUrl = Object.fromEntries(pool.conformanceSnapshot().map((s) => [s.url, s]));
    expect(byUrl[NODE_A]).toMatchObject({ status: 'wrong-network', quarantined: true });
    expect(byUrl[NODE_B]).toMatchObject({ status: 'healthy', quarantined: false });
    expect(pool.nodeStats.get(NODE_C)?.healthy).toBe(true);
  });

  it('excludes a partially capable provider missing a required link', async () => {
    const { pool } = buildPool({
      [NODE_A]: { links: { ledgers: {} } },
      [NODE_B]: {},
    });

    await pool.probeAll();

    expect(pool.getActiveNode()).toBe(NODE_B);
    expect(pool.conformanceSnapshot().find((s) => s.url === NODE_A)).toMatchObject({
      status: 'unsupported-capability',
      reason: 'missing capability: payments',
    });
  });

  it('classifies an unreachable provider and keeps other providers in service', async () => {
    const { pool } = buildPool({
      [NODE_A]: { ledgerError: new Error('ECONNREFUSED') },
      [NODE_B]: {},
    });

    await pool.probeAll();

    expect(pool.getActiveNode()).toBe(NODE_B);
    expect(pool.conformanceSnapshot().find((s) => s.url === NODE_A)).toMatchObject({
      status: 'unreachable',
      quarantined: true,
    });
  });

  it('recovers a quarantined provider only after successful probes', async () => {
    const node: FakeNode = { passphrase: OTHER_PASSPHRASE };
    const { pool, fakes } = buildPool({ [NODE_A]: node, [NODE_B]: {} });

    await pool.probeAll();
    expect(pool.getActiveNode()).toBe(NODE_B);

    // The provider is reconfigured to the right network.
    fakes.set(NODE_A, fakeServer({}));
    vi.spyOn(pool, 'getServer').mockImplementation((url: string) => fakes.get(url)!.server as never);

    await pool.probeAll();
    expect(pool.conformanceSnapshot().find((s) => s.url === NODE_A)?.quarantined).toBe(true);
    expect(pool.getActiveNode()).toBe(NODE_B);

    await pool.probeAll();
    expect(pool.conformanceSnapshot().find((s) => s.url === NODE_A)?.quarantined).toBe(false);
    expect(pool.getActiveNode()).toBe(NODE_A);
  });

  it('throws an explicit exhaustion error when every provider is quarantined', async () => {
    const { pool } = buildPool({
      [NODE_A]: { passphrase: OTHER_PASSPHRASE },
      [NODE_B]: { rootError: new Error('timeout') },
    });

    await pool.probeAll();

    expect(() => pool.getActiveNode()).toThrow(ProviderPoolExhaustedError);
    expect(() => pool.getActiveServer()).toThrow(ProviderPoolExhaustedError);
  });

  it('keeps probes bounded: one latest-ledger request and one root request per node, never a history scan', async () => {
    const { pool, fakes } = buildPool({ [NODE_A]: {}, [NODE_B]: {} });

    await pool.probeAll();

    for (const url of [NODE_A, NODE_B]) {
      const fake = fakes.get(url)!;
      expect(fake.limit).toHaveBeenCalledWith(1);
      expect(fake.limit).toHaveBeenCalledTimes(1);
      expect(fake.root).toHaveBeenCalledTimes(1);
    }
  });
});
