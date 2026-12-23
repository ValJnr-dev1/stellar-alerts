import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REPLAY_MAX_EVENTS,
  DEFAULT_REPLAY_RETENTION_MS,
  ReplayWindow,
  compareEventIds,
  replayWindowOptionsFromEnv,
} from '../replay-window';
import { ClientRegistry, RegistrySocket, WebSocketMessage } from '../clientRegistry';
import { WsReplayEvent, resumeClientEntry } from '../realtime-resume';

function makeClock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function ev(userId: string, time: number, seq: number): WsReplayEvent {
  return {
    id: `${time}-${seq}`,
    userId,
    type: 'payment',
    payload: { seq },
    timestamp: new Date(time).toISOString(),
  };
}

describe('ReplayWindow (#1207)', () => {
  it('returns retained events after a supplied cursor, in order', () => {
    const window = new ReplayWindow<WsReplayEvent>({ maxEventsPerUser: 10, retentionMs: 60_000 });
    for (let i = 1; i <= 5; i += 1) window.append(ev('user-a', 100, i));

    const result = window.replay('user-a', '100-2');
    expect(result.status).toBe('events');
    if (result.status !== 'events') return;
    expect(result.events.map((e) => e.id)).toEqual(['100-3', '100-4', '100-5']);
  });

  it('returns everything when no cursor is supplied and ignores duplicate deliveries', () => {
    const window = new ReplayWindow<WsReplayEvent>({ maxEventsPerUser: 10, retentionMs: 60_000 });
    expect(window.append(ev('user-a', 100, 1))).toBe(true);
    expect(window.append(ev('user-a', 100, 1))).toBe(false);
    const result = window.replay('user-a');
    expect(result.status === 'events' && result.events).toHaveLength(1);
  });

  it('signals resync-required when the cursor was evicted by the count bound', () => {
    const window = new ReplayWindow<WsReplayEvent>({ maxEventsPerUser: 3, retentionMs: 60_000 });
    for (let i = 1; i <= 6; i += 1) window.append(ev('user-a', 100, i));

    expect(window.bufferedCount('user-a')).toBe(3);
    expect(window.replay('user-a', '100-1')).toEqual({
      status: 'resync-required',
      oldestRetainedId: '100-4',
    });
    // A cursor at or after the newest evicted event is still fully replayable.
    const resumable = window.replay('user-a', '100-3');
    expect(resumable.status === 'events' && resumable.events.map((e) => e.id)).toEqual(['100-4', '100-5', '100-6']);
  });

  it('signals resync-required when the cursor is older than the retention window', () => {
    const clock = makeClock();
    const window = new ReplayWindow<WsReplayEvent>({ maxEventsPerUser: 100, retentionMs: 1_000, now: clock.now });
    window.append(ev('user-a', 100, 1));
    clock.advance(600);
    window.append(ev('user-a', 200, 2));
    clock.advance(600); // first event is now 1,200ms old and expires

    const expired = window.replay('user-a', 'unknown-0');
    expect(expired.status).toBe('resync-required');
    const kept = window.replay('user-a', '100-1');
    expect(kept.status === 'events' && kept.events.map((e) => e.id)).toEqual(['200-2']);
  });

  it('conservatively requires resync for an unknown cursor when continuity cannot be proven', () => {
    const window = new ReplayWindow<WsReplayEvent>({ maxEventsPerUser: 10, retentionMs: 60_000 });
    expect(window.replay('user-a', '1-1')).toEqual({ status: 'resync-required', oldestRetainedId: null });

    window.append(ev('user-a', 500, 1));
    expect(window.replay('user-a', '100-1')).toEqual({
      status: 'resync-required',
      oldestRetainedId: '500-1',
    });
  });

  it('never replays another user’s events (tenant isolation)', () => {
    const window = new ReplayWindow<WsReplayEvent>({ maxEventsPerUser: 10, retentionMs: 60_000 });
    window.append(ev('user-a', 100, 1));
    window.append(ev('user-b', 100, 2));
    window.append(ev('user-a', 100, 3));

    const b = window.replay('user-b');
    expect(b.status === 'events' && b.events.map((e) => e.userId)).toEqual(['user-b']);

    const aFromB = window.replay('user-a', '100-1');
    expect(aFromB.status === 'events' && aFromB.events.map((e) => e.id)).toEqual(['100-3']);
  });

  it('keeps the count bound per user and reports eviction counters', () => {
    const window = new ReplayWindow<WsReplayEvent>({ maxEventsPerUser: 2, retentionMs: 60_000 });
    for (let i = 1; i <= 4; i += 1) window.append(ev('user-a', 100, i));
    window.append(ev('user-b', 100, 1));

    expect(window.stats()).toEqual({
      users: 2,
      buffered: 3,
      evicted: 2,
      maxEventsPerUser: 2,
      retentionMs: 60_000,
    });
  });

  it('orders cursors by time and then sequence', () => {
    expect(compareEventIds('100-2', '100-10')).toBeLessThan(0);
    expect(compareEventIds('101-1', '100-99')).toBeGreaterThan(0);
  });

  it('reads bounds from the environment and falls back on invalid values', () => {
    expect(replayWindowOptionsFromEnv({})).toEqual({
      maxEventsPerUser: DEFAULT_REPLAY_MAX_EVENTS,
      retentionMs: DEFAULT_REPLAY_RETENTION_MS,
    });
    expect(
      replayWindowOptionsFromEnv({ REALTIME_REPLAY_MAX_EVENTS: '25', REALTIME_REPLAY_RETENTION_MS: '5000' }),
    ).toEqual({ maxEventsPerUser: 25, retentionMs: 5000 });
    expect(replayWindowOptionsFromEnv({ REALTIME_REPLAY_MAX_EVENTS: '-1', REALTIME_REPLAY_RETENTION_MS: 'abc' })).toEqual({
      maxEventsPerUser: DEFAULT_REPLAY_MAX_EVENTS,
      retentionMs: DEFAULT_REPLAY_RETENTION_MS,
    });
  });
});

function makeSocket(readyState: number) {
  const sent: string[] = [];
  const socket: RegistrySocket & { sent: string[] } = {
    readyState,
    sent,
    send: (data: string) => {
      sent.push(data);
    },
  };
  return socket;
}

describe('resumeClientEntry over the client registry (#1207)', () => {
  it('reconnect after dropped events: delivers the missed events in order from the supplied cursor', () => {
    const window = new ReplayWindow<WsReplayEvent>({ maxEventsPerUser: 50, retentionMs: 60_000 });
    for (let i = 1; i <= 5; i += 1) window.append(ev('user-a', 100, i));

    const registry = new ClientRegistry();
    const socket = makeSocket(1);
    const entry = registry.register('user-a', socket);
    resumeClientEntry(registry, entry, window, 'user-a', '100-2');

    const delivered = socket.sent.map((raw) => JSON.parse(raw) as WebSocketMessage);
    expect(delivered.map((m) => m.id)).toEqual(['100-3', '100-4', '100-5']);
    expect(delivered.map((m) => m.payload.seq)).toEqual([3, 4, 5]);
  });

  it('cursor expiry: sends an explicit resync_required message and no silent gap', () => {
    const window = new ReplayWindow<WsReplayEvent>({ maxEventsPerUser: 2, retentionMs: 60_000 });
    for (let i = 1; i <= 4; i += 1) window.append(ev('user-a', 100, i));

    const registry = new ClientRegistry();
    const socket = makeSocket(1);
    const entry = registry.register('user-a', socket);
    resumeClientEntry(registry, entry, window, 'user-a', '100-1');

    const delivered = socket.sent.map((raw) => JSON.parse(raw) as WebSocketMessage);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].type).toBe('resync_required');
    expect(delivered[0].payload).toEqual({ reason: 'cursor_expired', oldestRetainedId: '100-3' });
  });

  it('cross-workspace isolation: a client only receives replay for its own user', () => {
    const window = new ReplayWindow<WsReplayEvent>({ maxEventsPerUser: 50, retentionMs: 60_000 });
    window.append(ev('user-b', 100, 1));
    window.append(ev('user-b', 100, 2));

    const registry = new ClientRegistry();
    const socket = makeSocket(1);
    const entry = registry.register('user-a', socket);
    resumeClientEntry(registry, entry, window, 'user-a', '100-0');

    // user-a has no retained events, so only the resync signal may be sent; no user-b payload may leak.
    const delivered = socket.sent.map((raw) => JSON.parse(raw) as WebSocketMessage);
    expect(delivered.every((m) => m.type === 'resync_required')).toBe(true);
    expect(socket.sent.join('')).not.toContain('"seq":1');
    expect(socket.sent.join('')).not.toContain('"seq":2');
  });

  it('bounded delivery to a slow consumer: overflow is signalled and the window still holds the dropped events', () => {
    const window = new ReplayWindow<WsReplayEvent>({ maxEventsPerUser: 50, retentionMs: 60_000 });
    const registry = new ClientRegistry(3);
    const socket = makeSocket(1);
    const entry = registry.register('user-a', socket);
    const send = (i: number) => {
      const event = ev('user-a', 100, i);
      window.append(event);
      registry.sendToEntry(entry, { type: 'payment', payload: event.payload, timestamp: event.timestamp, id: event.id });
    };

    send(1); // delivered live; the client acknowledges 100-1
    socket.readyState = 0; // the consumer stalls: messages queue up
    for (let i = 2; i <= 6; i += 1) send(i);

    expect(entry.queue.map((m) => m.id)).toEqual(['100-4', '100-5', '100-6']);
    expect(entry.dropped).toBe(2);

    // Socket recovers: the overflow notice is delivered before the queued messages.
    socket.readyState = 1;
    registry.flush(entry);
    const live = socket.sent.map((raw) => JSON.parse(raw) as WebSocketMessage);
    expect(live[0].id).toBe('100-1');
    expect(live[1]).toMatchObject({ type: 'resync_required', payload: { reason: 'queue_overflow', dropped: 2 } });
    expect(live.slice(2).map((m) => m.id)).toEqual(['100-4', '100-5', '100-6']);
    expect(entry.dropped).toBe(0);

    // The client resumes from its last acknowledged cursor and recovers the dropped 100-2 and 100-3.
    const recovered = new ClientRegistry();
    const recoverSocket = makeSocket(1);
    const recoverEntry = recovered.register('user-a', recoverSocket);
    resumeClientEntry(recovered, recoverEntry, window, 'user-a', '100-1');
    const recoveredIds = recoverSocket.sent.map((raw) => (JSON.parse(raw) as WebSocketMessage).id);
    expect(recoveredIds).toEqual(['100-2', '100-3', '100-4', '100-5', '100-6']);
  });
});
