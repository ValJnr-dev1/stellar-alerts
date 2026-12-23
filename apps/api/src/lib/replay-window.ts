/**
 * Bounded, per-user replay window for realtime streams (issue #1207).
 *
 * Every retained event carries a stable cursor (`<epoch-ms>-<sequence>`).
 * Clients hand back the last cursor they processed and receive only the
 * events that followed it. Replay never crosses users: each user has an
 * independent buffer, so the same authorisation boundary as live delivery
 * applies.
 *
 * When a cursor falls behind the retained window (the events it points past
 * were evicted by count or age), replay returns `resync-required` instead of
 * silently skipping events. The caller must then reload its state.
 */

export interface ReplayableEvent {
  id: string;
  userId: string;
}

export interface ReplayWindowOptions {
  /** Maximum retained events per user before the oldest is evicted. */
  maxEventsPerUser: number;
  /** Events older than this are evicted on the next append or replay. */
  retentionMs: number;
  now?: () => number;
}

export type ReplayResult<T> =
  | { status: 'events'; events: T[] }
  | { status: 'resync-required'; oldestRetainedId: string | null };

export interface ReplayWindowStats {
  users: number;
  buffered: number;
  evicted: number;
  maxEventsPerUser: number;
  retentionMs: number;
}

export const DEFAULT_REPLAY_MAX_EVENTS = 1000;
export const DEFAULT_REPLAY_RETENTION_MS = 15 * 60_000;

/** Orders cursors: by epoch time first, then by sequence within the same millisecond. */
export function compareEventIds(left: string, right: string): number {
  const a = parseEventId(left);
  const b = parseEventId(right);
  return a.time - b.time || a.sequence - b.sequence;
}

function parseEventId(id: string): { time: number; sequence: number } {
  const [time, sequence] = id.split('-');
  const parsedTime = Number(time);
  const parsedSequence = Number(sequence);
  return {
    time: Number.isFinite(parsedTime) ? parsedTime : 0,
    sequence: Number.isFinite(parsedSequence) ? parsedSequence : 0,
  };
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Reads REALTIME_REPLAY_MAX_EVENTS and REALTIME_REPLAY_RETENTION_MS; invalid values fall back to defaults. */
export function replayWindowOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): ReplayWindowOptions {
  return {
    maxEventsPerUser: positiveInt(env.REALTIME_REPLAY_MAX_EVENTS, DEFAULT_REPLAY_MAX_EVENTS),
    retentionMs: positiveInt(env.REALTIME_REPLAY_RETENTION_MS, DEFAULT_REPLAY_RETENTION_MS),
  };
}

interface Retained<T> {
  event: T;
  storedAt: number;
}

export class ReplayWindow<T extends ReplayableEvent> {
  private readonly buffers = new Map<string, Retained<T>[]>();
  /** Newest cursor evicted per user. Anything at or after it is still fully replayable. */
  private readonly floors = new Map<string, string>();
  private evicted = 0;
  private readonly now: () => number;

  constructor(private readonly options: ReplayWindowOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  /** Stores an event for its user. Returns false for duplicates (for example a Redis echo). */
  append(event: T): boolean {
    if (!event?.id || !event.userId) return false;
    const buffer = this.buffers.get(event.userId) ?? [];
    if (buffer.some((retained) => retained.event.id === event.id)) return false;

    buffer.push({ event, storedAt: this.now() });
    this.buffers.set(event.userId, buffer);
    this.prune(event.userId, buffer);
    return true;
  }

  /**
   * Returns the events after `cursor` in delivery order, or a resync signal when
   * the cursor is older than what is still retained. Without a cursor, every
   * retained event is returned.
   */
  replay(userId: string, cursor?: string): ReplayResult<T> {
    const buffer = this.buffers.get(userId) ?? [];
    this.prune(userId, buffer);
    const retained = this.buffers.get(userId) ?? [];

    if (!cursor) {
      return { status: 'events', events: retained.map((item) => item.event) };
    }

    const exact = retained.findIndex((item) => item.event.id === cursor);
    if (exact >= 0) {
      return { status: 'events', events: retained.slice(exact + 1).map((item) => item.event) };
    }

    // Unknown cursor: continuity can only be proven down to the anchor, which is
    // the newest evicted cursor or, when nothing was evicted, the oldest retained event.
    const anchor = this.floors.get(userId) ?? retained[0]?.event.id;
    const oldestRetainedId = retained[0]?.event.id ?? null;
    if (!anchor || compareEventIds(cursor, anchor) < 0) {
      return { status: 'resync-required', oldestRetainedId };
    }
    return {
      status: 'events',
      events: retained
        .filter((item) => compareEventIds(item.event.id, cursor) > 0)
        .map((item) => item.event),
    };
  }

  bufferedCount(userId: string): number {
    return this.buffers.get(userId)?.length ?? 0;
  }

  stats(): ReplayWindowStats {
    let buffered = 0;
    for (const buffer of this.buffers.values()) buffered += buffer.length;
    return {
      users: this.buffers.size,
      buffered,
      evicted: this.evicted,
      maxEventsPerUser: this.options.maxEventsPerUser,
      retentionMs: this.options.retentionMs,
    };
  }

  private prune(userId: string, buffer: Retained<T>[]): void {
    const cutoff = this.now() - this.options.retentionMs;
    while (
      buffer.length > 0 &&
      (buffer.length > this.options.maxEventsPerUser || buffer[0].storedAt < cutoff)
    ) {
      const dropped = buffer.shift()!;
      this.evicted += 1;
      const floor = this.floors.get(userId);
      if (floor === undefined || compareEventIds(dropped.event.id, floor) > 0) {
        this.floors.set(userId, dropped.event.id);
      }
    }
    if (buffer.length === 0) {
      this.buffers.delete(userId);
    }
  }
}
