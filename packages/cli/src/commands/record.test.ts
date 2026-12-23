import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import {
  CassetteRecorder,
  scrubCassette,
  hashMemo,
  anonymizeAddress,
  serializeCassette,
  readCassetteFile,
  writeCassetteFile,
  deserializeCassette,
  type Cassette,
  type CassetteSource,
} from '../lib/cassette-recorder.js';
import {
  CassetteReplayer,
  ReplayPacingController,
  parseSpeed,
  DEFAULT_REPLAY_ENDPOINT,
} from '../lib/cassette-replayer.js';
import { resolveLedgerRange } from './record.js';

const sampleAddress = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const sampleContract = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';

function sampleCassette(): Cassette {
  return {
    version: 1,
    network: 'testnet',
    startLedger: 100,
    endLedger: 101,
    ledgers: [
      {
        sequence: 101,
        closedAt: '2026-01-01T00:00:02.000Z',
        transactions: [
          {
            id: 'tx-2',
            memo_type: 'text',
            memo: 'invoice-42',
            source_account: sampleAddress,
          },
        ],
        operations: [{ id: 'op-2', source_account: sampleAddress }],
        events: [{ id: 'ev-2', contractId: sampleContract }],
      },
      {
        sequence: 100,
        closedAt: '2026-01-01T00:00:01.000Z',
        transactions: [{ id: 'tx-1', memo: 'invoice-41' }],
        operations: [],
        events: [],
      },
    ],
  };
}

describe('CassetteRecorder (#1175)', () => {
  it('records transactions, operations, and Soroban events for every ledger in the range', async () => {
    const source: CassetteSource = {
      fetchLedger: async (seq) => ({ closed_at: `2026-01-01T00:00:0${seq - 99}.000Z` }),
      fetchTransactions: async (seq) => [{ id: `tx-${seq}`, paging_token: String(seq) }],
      fetchOperations: async (seq) => [{ id: `op-${seq}`, paging_token: String(seq) }],
      fetchEvents: async () => [
        { id: 'ev-100', ledger: 100, contractId: sampleContract },
        { id: 'ev-101', ledger: 101, contractId: sampleContract },
      ],
    };
    const recorder = new CassetteRecorder(source);
    const cassette = await recorder.record({ startLedger: 100, endLedger: 101, network: 'testnet' });

    expect(cassette.version).toBe(1);
    expect(cassette.ledgers.map((l) => l.sequence)).toEqual([100, 101]);
    expect(cassette.ledgers[0]?.transactions).toHaveLength(1);
    expect(cassette.ledgers[0]?.operations).toHaveLength(1);
    expect(cassette.ledgers[0]?.events).toEqual([expect.objectContaining({ id: 'ev-100' })]);
    expect(cassette.ledgers[1]?.events).toEqual([expect.objectContaining({ id: 'ev-101' })]);
  });

  it('rejects invalid ledger ranges', async () => {
    const recorder = new CassetteRecorder({
      fetchTransactions: async () => [],
      fetchOperations: async () => [],
      fetchEvents: async () => [],
    });
    await expect(recorder.record({ startLedger: 10, endLedger: 5 })).rejects.toThrow(/must be <=/);
    await expect(recorder.record({ startLedger: -1, endLedger: 5 })).rejects.toThrow(/non-negative/);
    expect(resolveLedgerRange({ ledgerRange: '100-200' })).toEqual({ startLedger: 100, endLedger: 200 });
    expect(resolveLedgerRange({ fromLedger: '10', toLedger: '11' })).toEqual({
      startLedger: 10,
      endLedger: 11,
    });
  });

  it('deterministically serializes schema with sorted keys', () => {
    const cassette = sampleCassette();
    const first = serializeCassette(cassette);
    const second = serializeCassette(deserializeCassette(first));
    expect(first).toBe(second);
    expect(first.indexOf('"endLedger"')).toBeLessThan(first.indexOf('"ledgers"'));
    expect(first.indexOf('"ledgers"')).toBeLessThan(first.indexOf('"network"'));
  });

  it('deterministically hashes memos and anonymizes addresses', () => {
    const cassette = sampleCassette();
    const scrubbed = scrubCassette(cassette, { scrubMemos: true, anonymizeAddresses: true });
    expect(scrubbed.ledgers[0]?.transactions[0]).toMatchObject({
      memo: hashMemo('invoice-42'),
      source_account: anonymizeAddress(sampleAddress),
    });
    expect(scrubbed.ledgers[0]?.events[0]).toMatchObject({
      contractId: anonymizeAddress(sampleContract),
    });
    expect(JSON.stringify(scrubbed)).not.toContain(sampleAddress);
    expect(JSON.stringify(scrubbed)).not.toContain(sampleContract);
    expect(JSON.stringify(scrubbed)).not.toContain('invoice-42');

    const again = scrubCassette(cassette, { scrubMemos: true, anonymizeAddresses: true });
    expect(JSON.stringify(again)).toBe(JSON.stringify(scrubbed));
  });

  it('writes and reads plain and gzipped cassettes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cassette-'));
    const jsonPath = path.join(dir, 'fixture.json');
    const gzPath = path.join(dir, 'fixture.json.gz');
    const cassette = sampleCassette();
    writeCassetteFile(jsonPath, cassette);
    writeCassetteFile(gzPath, cassette, { compress: true });

    expect(readCassetteFile(jsonPath)).toEqual(cassette);
    expect(readCassetteFile(gzPath)).toEqual(cassette);
    expect(zlib.gunzipSync(fs.readFileSync(gzPath)).toString('utf8')).toContain('"version": 1');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('ReplayPacingController & CassetteReplayer (#1175)', () => {
  it('parses speed formats and rejects invalid values', () => {
    expect(parseSpeed('10x')).toBe(10);
    expect(parseSpeed('0.5x')).toBe(0.5);
    expect(parseSpeed('2')).toBe(2);
    expect(() => parseSpeed('0x')).toThrow(/positive/);
    expect(() => parseSpeed('fast')).toThrow(/Invalid speed/);
  });

  it('scales ledger delays by speed with a zero floor', () => {
    const pacer = new ReplayPacingController({ speed: '10x' });
    expect(pacer.computeDelay(1000, 2000)).toBe(100);
    expect(pacer.computeDelay(2000, 2000)).toBe(0);
    expect(pacer.computeDelay(2000, 1500)).toBe(0);
    expect(pacer.computeDelay(undefined, 1500)).toBe(0);

    const slow = new ReplayPacingController({ speed: '0.5x' });
    expect(slow.computeDelay(1000, 2000)).toBe(2000);
  });

  it('feeds recorded ledgers in order at the configured speed', async () => {
    const delays: number[] = [];
    const requests: Array<{ url: string; body: any }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response('{}', { status: 200 });
    });
    const replayer = new CassetteReplayer({
      target: 'http://localhost:3001/',
      speed: '10x',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    const result = await replayer.replay(sampleCassette());
    expect(result.replayed).toBe(2);
    expect(result.ledgers).toEqual([100, 101]);
    // Ledger 100 has no prior timestamp (0 delay); ledger 101 is 1s later -> 100ms at 10x.
    expect(delays).toEqual([0, 100]);
    expect(requests.map((r) => r.url)).toEqual([
      `http://localhost:3001${DEFAULT_REPLAY_ENDPOINT}`,
      `http://localhost:3001${DEFAULT_REPLAY_ENDPOINT}`,
    ]);
    expect(requests[1]?.body).toMatchObject({ network: 'testnet', sequence: 101 });
  });

  it('fails when the target rejects a ledger', async () => {
    const replayer = new CassetteReplayer({
      target: 'http://localhost:3001',
      fetchImpl: (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch,
      sleep: async () => {},
    });
    await expect(replayer.replay(sampleCassette())).rejects.toThrow(/HTTP 500/);
  });
});
