import { ClientEntry, ClientRegistry } from './clientRegistry';
import { ReplayWindow, ReplayableEvent, ReplayResult } from './replay-window';
import type { RealtimeEnvelope } from './realtime';

/** A persisted realtime event retained for resumable WebSocket replay (#1207). */
export interface WsReplayEvent extends ReplayableEvent {
  type: RealtimeEnvelope['type'];
  payload: unknown;
  timestamp: string;
}

/**
 * Sends the retained events after `cursor` to one client entry, in order. An
 * expired or unknown cursor yields an explicit resync_required message instead
 * of a silent gap. Only the entry's own userId is ever replayed.
 */
export function resumeClientEntry(
  registry: ClientRegistry,
  entry: ClientEntry,
  window: ReplayWindow<WsReplayEvent>,
  userId: string,
  cursor: string,
): ReplayResult<WsReplayEvent> {
  const result = window.replay(userId, cursor);
  if (result.status === 'resync-required') {
    registry.sendToEntry(entry, {
      type: 'resync_required',
      payload: { reason: 'cursor_expired', oldestRetainedId: result.oldestRetainedId },
      timestamp: new Date().toISOString(),
    });
    return result;
  }
  for (const event of result.events) {
    registry.sendToEntry(entry, {
      type: event.type,
      payload: event.payload,
      timestamp: event.timestamp,
      id: event.id,
    });
  }
  return result;
}
