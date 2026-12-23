import crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

/**
 * Deterministic ledger cassette recorder (#1175).
 *
 * Captures Horizon transactions/operations and Soroban RPC events for a ledger
 * range into a scrubbed JSON fixture that can be replayed offline by
 * `stellar-alerts replay`.
 */

export const CASSETTE_VERSION = 1 as const;

export interface CassetteLedger {
  sequence: number;
  closedAt?: string;
  transactions: unknown[];
  operations: unknown[];
  events: unknown[];
}

export interface Cassette {
  version: typeof CASSETTE_VERSION;
  network: string;
  startLedger: number;
  endLedger: number;
  ledgers: CassetteLedger[];
}

export interface CassetteSource {
  fetchLedger?(sequence: number): Promise<Record<string, unknown> | undefined>;
  fetchTransactions(sequence: number): Promise<unknown[]>;
  fetchOperations(sequence: number): Promise<unknown[]>;
  fetchEvents(startLedger: number, endLedger: number): Promise<unknown[]>;
}

export interface RecordCassetteOptions {
  startLedger: number;
  endLedger: number;
  network?: string;
  scrubMemos?: boolean;
  anonymizeAddresses?: boolean;
  onProgress?: (message: string) => void;
}

export interface ScrubOptions {
  scrubMemos?: boolean;
  anonymizeAddresses?: boolean;
}

export const DEFAULT_HORIZON_URLS: Record<string, string> = {
  testnet: 'https://horizon-testnet.stellar.org',
  mainnet: 'https://horizon.stellar.org',
  public: 'https://horizon.stellar.org',
};

export const DEFAULT_SOROBAN_RPC_URLS: Record<string, string> = {
  testnet: 'https://soroban-testnet.stellar.org',
  mainnet: 'https://soroban.stellar.org',
  public: 'https://soroban.stellar.org',
};

export interface HttpCassetteSourceOptions {
  horizonUrl: string;
  sorobanRpcUrl: string;
  fetchImpl?: typeof fetch;
}

export function createHttpCassetteSource(options: HttpCassetteSourceOptions): CassetteSource {
  const horizonUrl = options.horizonUrl.replace(/\/+$/, '');
  const sorobanRpcUrl = options.sorobanRpcUrl.replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;

  const fetchJson = async (url: string, init?: RequestInit): Promise<any> => {
    const response = await fetchImpl(url, init);
    const text = await response.text();
    let body: any;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`Invalid JSON from ${url} (HTTP ${response.status})`);
    }
    if (!response.ok) {
      throw new Error(`Request to ${url} failed with HTTP ${response.status}`);
    }
    return body;
  };

  const fetchAllHorizon = async (pathname: string): Promise<unknown[]> => {
    const records: unknown[] = [];
    let url: string | undefined = `${horizonUrl}${pathname}${pathname.includes('?') ? '&' : '?'}limit=200`;
    const seen = new Set<string>();
    while (url && !seen.has(url)) {
      seen.add(url);
      const body = await fetchJson(url);
      const page = body?._embedded?.records ?? body?.records ?? (Array.isArray(body) ? body : []);
      records.push(...page);
      const next = body?._links?.next?.href;
      if (typeof next !== 'string' || next.length === 0 || next === url) break;
      url = next;
    }
    return records;
  };

  return {
    async fetchLedger(sequence: number) {
      try {
        return (await fetchJson(`${horizonUrl}/ledgers/${sequence}`)) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    },
    async fetchTransactions(sequence: number) {
      return fetchAllHorizon(`/ledgers/${sequence}/transactions`);
    },
    async fetchOperations(sequence: number) {
      return fetchAllHorizon(`/ledgers/${sequence}/operations`);
    },
    async fetchEvents(startLedger: number, endLedger: number) {
      const events: unknown[] = [];
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      for (let page = 0; page < 1000; page += 1) {
        const params: Record<string, unknown> = {
          startLedger,
          endLedger,
          pagination: { limit: 100, ...(cursor ? { cursor } : {}) },
        };
        const body = await fetchJson(sorobanRpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: page + 1, method: 'getEvents', params }),
        });
        if (body?.error) {
          throw new Error(`Soroban RPC getEvents failed: ${body.error.message ?? JSON.stringify(body.error)}`);
        }
        const result = body?.result ?? {};
        const pageEvents: unknown[] = Array.isArray(result.events) ? result.events : [];
        for (const event of pageEvents) {
          const ledger = Number((event as { ledger?: unknown; ledgerSequence?: unknown })?.ledger ??
            (event as { ledgerSequence?: unknown })?.ledgerSequence);
          if (!Number.isFinite(ledger) || (ledger >= startLedger && ledger <= endLedger)) {
            events.push(event);
          }
        }
        const nextCursor = typeof result.cursor === 'string' ? result.cursor : undefined;
        if (!nextCursor || nextCursor === cursor || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
        if (pageEvents.length === 0) break;
      }
      return events;
    },
  };
}

function canonicalSortKey(record: unknown): string {
  if (!record || typeof record !== 'object') return String(record);
  const object = record as Record<string, unknown>;
  const key =
    object.paging_token ??
    object.pagingToken ??
    object.id ??
    object.transaction_hash ??
    object.txHash ??
    object.sequence ??
    '';
  return String(key);
}

function sortRecords(records: unknown[]): unknown[] {
  return [...records].sort((a, b) => canonicalSortKey(a).localeCompare(canonicalSortKey(b)));
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Deterministically hashes a memo value so fixtures are safe to commit. */
export function hashMemo(memo: unknown): string {
  return `sha256:${sha256Hex(String(memo)).slice(0, 16)}`;
}

/** Deterministically anonymizes a Stellar address or contract ID. */
export function anonymizeAddress(address: string): string {
  return `anon_${sha256Hex(address).slice(0, 16)}`;
}

const STELLAR_ADDRESS_PATTERN = /(M[A-Z2-7]{68}|[GC][A-Z2-7]{55})(?![A-Z2-7])/g;
const MEMO_KEYS = new Set(['memo', 'memo_bytes', 'memobytes']);

/**
 * Recursively scrubs memo fields and/or Stellar addresses from a JSON value.
 * The same input always produces the same output.
 */
export function scrubValue<T>(value: T, options: ScrubOptions = {}): T {
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      if (!options.anonymizeAddresses) return node;
      return node.replace(STELLAR_ADDRESS_PATTERN, (match) => anonymizeAddress(match));
    }
    if (Array.isArray(node)) {
      return node.map((entry) => walk(entry));
    }
    if (node !== null && typeof node === 'object') {
      const output: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(node as Record<string, unknown>)) {
        if (options.scrubMemos && MEMO_KEYS.has(key.toLowerCase())) {
          if (entry === null || entry === undefined) {
            output[key] = entry;
          } else if (typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean') {
            const hashed = hashMemo(entry);
            output[key] = options.anonymizeAddresses
              ? hashed.replace(STELLAR_ADDRESS_PATTERN, (match) => anonymizeAddress(match))
              : hashed;
          } else {
            output[key] = walk(entry);
          }
          continue;
        }
        output[key] = walk(entry);
      }
      return output;
    }
    return node;
  };
  return walk(value) as T;
}

export function scrubCassette(cassette: Cassette, options: ScrubOptions): Cassette {
  return scrubValue(cassette, options);
}

export class CassetteRecorder {
  constructor(private readonly source: CassetteSource) {}

  async record(options: RecordCassetteOptions): Promise<Cassette> {
    const { startLedger, endLedger, network = 'testnet' } = options;
    if (!Number.isInteger(startLedger) || startLedger < 0) {
      throw new Error('startLedger must be a non-negative integer');
    }
    if (!Number.isInteger(endLedger) || endLedger < 0) {
      throw new Error('endLedger must be a non-negative integer');
    }
    if (startLedger > endLedger) {
      throw new Error(`Invalid ledger range: startLedger (${startLedger}) must be <= endLedger (${endLedger})`);
    }

    const events = await this.source.fetchEvents(startLedger, endLedger);
    const eventsByLedger = new Map<number, unknown[]>();
    const unassignedEvents: unknown[] = [];
    for (const event of events) {
      const rawLedger =
        (event as { ledger?: unknown; ledgerSequence?: unknown; ledger_seq?: unknown })?.ledger ??
        (event as { ledgerSequence?: unknown })?.ledgerSequence ??
        (event as { ledger_seq?: unknown })?.ledger_seq;
      const sequence = Number(rawLedger);
      if (Number.isInteger(sequence) && sequence >= startLedger && sequence <= endLedger) {
        const list = eventsByLedger.get(sequence) ?? [];
        list.push(event);
        eventsByLedger.set(sequence, list);
      } else {
        unassignedEvents.push(event);
      }
    }
    if (unassignedEvents.length > 0) {
      const first = eventsByLedger.get(startLedger) ?? [];
      first.push(...unassignedEvents);
      eventsByLedger.set(startLedger, first);
    }

    const ledgers: CassetteLedger[] = [];
    for (let sequence = startLedger; sequence <= endLedger; sequence += 1) {
      options.onProgress?.(`Recording ledger ${sequence}...`);
      const [ledgerInfo, transactions, operations] = await Promise.all([
        this.source.fetchLedger?.(sequence) ?? Promise.resolve(undefined),
        this.source.fetchTransactions(sequence),
        this.source.fetchOperations(sequence),
      ]);
      const closedAt =
        (ledgerInfo?.closed_at as string | undefined) ??
        (ledgerInfo?.closedAt as string | undefined);
      ledgers.push({
        sequence,
        ...(closedAt ? { closedAt: String(closedAt) } : {}),
        transactions: sortRecords(transactions),
        operations: sortRecords(operations),
        events: sortRecords(eventsByLedger.get(sequence) ?? []),
      });
    }

    let cassette: Cassette = {
      version: CASSETTE_VERSION,
      network,
      startLedger,
      endLedger,
      ledgers,
    };

    if (options.scrubMemos || options.anonymizeAddresses) {
      cassette = scrubCassette(cassette, {
        scrubMemos: options.scrubMemos,
        anonymizeAddresses: options.anonymizeAddresses,
      });
    }
    return cassette;
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) output[key] = canonicalize(entry);
    }
    return output;
  }
  return value;
}

/** Serializes a cassette deterministically (sorted keys, stable spacing). */
export function serializeCassette(cassette: Cassette, options: { pretty?: boolean } = {}): string {
  const canonical = canonicalize(cassette);
  return options.pretty === false
    ? JSON.stringify(canonical)
    : JSON.stringify(canonical, null, 2) + '\n';
}

export function deserializeCassette(raw: string): Cassette {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid cassette JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid cassette: expected a JSON object');
  }
  const cassette = parsed as Partial<Cassette>;
  if (cassette.version !== CASSETTE_VERSION) {
    throw new Error(`Unsupported cassette version: ${String(cassette.version)}`);
  }
  if (!Array.isArray(cassette.ledgers)) {
    throw new Error('Invalid cassette: ledgers must be an array');
  }
  if (!Number.isInteger(cassette.startLedger) || !Number.isInteger(cassette.endLedger)) {
    throw new Error('Invalid cassette: startLedger and endLedger must be integers');
  }
  return cassette as Cassette;
}

/** Writes a deterministic cassette. `.gz` paths (or compress: true) are gzipped. */
export function writeCassetteFile(
  filePath: string,
  cassette: Cassette,
  options: { compress?: boolean; pretty?: boolean } = {},
): void {
  const absolutePath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  const serialized = serializeCassette(cassette, { pretty: options.pretty });
  const shouldCompress = options.compress ?? absolutePath.endsWith('.gz');
  const output = shouldCompress ? zlib.gzipSync(Buffer.from(serialized, 'utf8')) : Buffer.from(serialized, 'utf8');
  fs.writeFileSync(absolutePath, output);
}

/** Reads a cassette JSON file, transparently decompressing gzip files. */
export function readCassetteFile(filePath: string): Cassette {
  const absolutePath = path.resolve(filePath);
  const buffer = fs.readFileSync(absolutePath);
  const isGzip = buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
  const raw = (isGzip ? zlib.gunzipSync(buffer) : buffer).toString('utf8');
  return deserializeCassette(raw);
}
