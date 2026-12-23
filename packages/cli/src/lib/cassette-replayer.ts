import {
  deserializeCassette,
  readCassetteFile,
  type Cassette,
  type CassetteLedger,
} from './cassette-recorder.js';

/**
 * Offline cassette replayer (#1175). Feeds recorded ledgers into a local
 * ingestion target while preserving the relative ledger timing scaled by the
 * configured speed (`--speed 10x` replays ten times faster).
 */

export const DEFAULT_REPLAY_ENDPOINT = '/api/v1/replay/ledger';
export const DEFAULT_SPEED = 1;

export type SleepFn = (ms: number) => Promise<void>;

const defaultSleep: SleepFn = (ms) =>
  new Promise((resolve) => {
    if (ms <= 0) resolve();
    else setTimeout(resolve, ms);
  });

/** Parses `1x`, `10x`, `0.5x`, or a plain positive number into a numeric speed. */
export function parseSpeed(speed: string | number | undefined): number {
  if (speed === undefined) return DEFAULT_SPEED;
  if (typeof speed === 'number') {
    if (!Number.isFinite(speed) || speed <= 0) {
      throw new Error('Speed must be a positive number');
    }
    return speed;
  }
  const raw = String(speed).trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?|\.\d+)\s*x?$/.exec(raw);
  if (!match) {
    throw new Error(`Invalid speed "${speed}". Use a positive number such as 1x, 10x, or 0.5x.`);
  }
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('Speed must be a positive number');
  }
  return value;
}

export function ledgerTimestampMs(ledger: CassetteLedger): number | undefined {
  const raw =
    (ledger as unknown as { closedAt?: unknown; closed_at?: unknown }).closedAt ??
    (ledger as unknown as { closed_at?: unknown }).closed_at;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const asNumber = Number(raw);
    if (Number.isFinite(asNumber) && raw.trim() !== '') return asNumber;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export interface ReplayPacingOptions {
  speed?: string | number;
  sleep?: SleepFn;
}

/**
 * Computes inter-ledger delay from original ledger close timestamps scaled by
 * the playback speed. Injectable sleep makes it unit-testable without timers.
 */
export class ReplayPacingController {
  readonly speed: number;
  private readonly sleepFn: SleepFn;

  constructor(options: ReplayPacingOptions = {}) {
    this.speed = parseSpeed(options.speed);
    this.sleepFn = options.sleep ?? defaultSleep;
  }

  computeDelay(previousTimestampMs: number | undefined, currentTimestampMs: number | undefined): number {
    if (
      previousTimestampMs === undefined ||
      currentTimestampMs === undefined ||
      !Number.isFinite(previousTimestampMs) ||
      !Number.isFinite(currentTimestampMs)
    ) {
      return 0;
    }
    const delta = currentTimestampMs - previousTimestampMs;
    if (delta <= 0) return 0;
    return Math.max(0, Math.round(delta / this.speed));
  }

  async waitBetween(
    previous: CassetteLedger | undefined,
    current: CassetteLedger,
  ): Promise<number> {
    const delay = this.computeDelay(
      previous ? ledgerTimestampMs(previous) : undefined,
      ledgerTimestampMs(current),
    );
    await this.sleepFn(delay);
    return delay;
  }
}

/** Alias kept for callers that use the shorter name. */
export { ReplayPacingController as ReplayPacer };

export interface ReplayResult {
  replayed: number;
  total: number;
  ledgers: number[];
  totalDelayMs: number;
}

export interface CassetteReplayerOptions {
  target: string;
  speed?: string | number;
  endpoint?: string;
  token?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  sleep?: SleepFn;
  onLedger?: (ledger: CassetteLedger, index: number, total: number) => void;
}

export class CassetteReplayer {
  private readonly target: string;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pacer: ReplayPacingController;
  private readonly token?: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly onLedger?: (ledger: CassetteLedger, index: number, total: number) => void;

  constructor(options: CassetteReplayerOptions) {
    if (!options.target) throw new Error('Replay target URL is required');
    this.target = options.target.replace(/\/+$/, '');
    this.endpoint = options.endpoint ?? DEFAULT_REPLAY_ENDPOINT;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.pacer = new ReplayPacingController({ speed: options.speed, sleep: options.sleep });
    this.token = options.token;
    this.extraHeaders = options.headers ?? {};
    this.onLedger = options.onLedger;
  }

  async replay(cassette: Cassette): Promise<ReplayResult> {
    const ledgers = [...cassette.ledgers].sort((a, b) => a.sequence - b.sequence);
    const result: ReplayResult = {
      replayed: 0,
      total: ledgers.length,
      ledgers: [],
      totalDelayMs: 0,
    };

    let previous: CassetteLedger | undefined;
    for (let index = 0; index < ledgers.length; index += 1) {
      const ledger = ledgers[index]!;
      const delay = await this.pacer.waitBetween(previous, ledger);
      result.totalDelayMs += delay;

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...this.extraHeaders,
      };
      if (this.token) headers.Authorization = `Bearer ${this.token}`;

      const url = `${this.target}${this.endpoint.startsWith('/') ? '' : '/'}${this.endpoint}`;
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          cassetteVersion: cassette.version,
          network: cassette.network,
          ...ledger,
        }),
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(
          `Replay target rejected ledger ${ledger.sequence}: HTTP ${response.status}${text ? ` ${text.slice(0, 200)}` : ''}`,
        );
      }

      result.replayed += 1;
      result.ledgers.push(ledger.sequence);
      this.onLedger?.(ledger, index, ledgers.length);
      previous = ledger;
    }
    return result;
  }
}

export { deserializeCassette, readCassetteFile };
