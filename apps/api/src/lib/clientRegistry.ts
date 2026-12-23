/**
 * Tracks WebSocket clients per authenticated user and delivers messages
 * only within that user's own connections (tenant isolation), with a
 * bounded per-client outbound queue so a slow/reconnecting consumer can't
 * grow memory without limit while still receiving events in order.
 *
 * Subscription tracking (issue #333):
 * Each ClientEntry carries a `subscriptions` Set of channel/topic strings
 * the client has explicitly subscribed to. On reconnect, the caller
 * can read this set to restore exactly the same subscriptions without
 * duplicate listener registration.
 */
export interface RegistrySocket {
  readyState: number;
  send: (data: string) => void;
}

export type RealtimeMessageType =
  | 'payment'
  | 'wallet_update'
  | 'connection'
  | 'delivery'
  | 'token_expiring'
  | 'token_expired'
  | 'resync_required';

export interface WebSocketMessage {
  type: RealtimeMessageType;
  payload: any;
  timestamp: string;
  /** Replay cursor for persisted events (#1207). */
  id?: string;
}

const SOCKET_OPEN = 1;

export const DEFAULT_MAX_QUEUE_SIZE = 50;

export interface ClientEntry {
  socket: RegistrySocket;
  queue: WebSocketMessage[];
  /**
   * Channels / topics this client is subscribed to.
   * Populated by the WebSocket plugin when the client sends a `subscribe`
   * message; restored verbatim when the client reconnects (re-auth).
   */
  subscriptions: Set<string>;
  /** Messages discarded from `queue` since the last successful flush (#1207). */
  dropped: number;
}

export class ClientRegistry {
  private clientsByUser = new Map<string, Set<ClientEntry>>();

  constructor(private readonly maxQueueSize: number = DEFAULT_MAX_QUEUE_SIZE) {}

  register(userId: string, socket: RegistrySocket): ClientEntry {
    const entry: ClientEntry = { socket, queue: [], subscriptions: new Set(), dropped: 0 };
    if (!this.clientsByUser.has(userId)) {
      this.clientsByUser.set(userId, new Set());
    }
    this.clientsByUser.get(userId)!.add(entry);
    return entry;
  }

  /**
   * Re-registers a socket for an existing entry after successful re-auth.
   * Replaces the underlying socket reference so queued messages can be
   * flushed to the new socket, and preserves the existing subscription set
   * so the caller can restore listeners without duplicating them.
   */
  reregister(entry: ClientEntry, newSocket: RegistrySocket): void {
    entry.socket = newSocket;
    entry.queue = [];
    // subscriptions intentionally kept intact for the caller to restore
  }

  /**
   * Adds a subscription topic to a client entry.
   * Safe to call multiple times — the Set prevents duplicates.
   */
  subscribe(entry: ClientEntry, topic: string): void {
    entry.subscriptions.add(topic);
  }

  /**
   * Removes a subscription topic from a client entry.
   */
  unsubscribe(entry: ClientEntry, topic: string): void {
    entry.subscriptions.delete(topic);
  }

  unregister(userId: string, entry: ClientEntry): void {
    const entries = this.clientsByUser.get(userId);
    if (!entries) return;
    entries.delete(entry);
    if (entries.size === 0) {
      this.clientsByUser.delete(userId);
    }
  }

  /** Queues a message for one client and flushes, dropping the oldest queued
   * message if the bound is exceeded so delivery stays order-preserving for
   * whatever remains rather than growing without limit. */
  sendToEntry(entry: ClientEntry, message: WebSocketMessage): void {
    entry.queue.push(message);
    if (entry.queue.length > this.maxQueueSize) {
      entry.queue.shift();
      entry.dropped += 1;
    }
    this.flush(entry);
  }

  /** Re-attempts delivery of anything still queued for an entry; call after
   * a socket transitions to OPEN (e.g. once auth/upgrade completes). Before
   * queued messages, a client that lost messages to overflow is told to resume
   * from its last cursor (#1207). */
  flush(entry: ClientEntry): void {
    if (entry.socket.readyState !== SOCKET_OPEN) return;
    if (entry.dropped > 0) {
      const notice: WebSocketMessage = {
        type: 'resync_required',
        payload: { reason: 'queue_overflow', dropped: entry.dropped },
        timestamp: new Date().toISOString(),
      };
      try {
        entry.socket.send(JSON.stringify(notice));
        entry.dropped = 0;
      } catch {
        return;
      }
    }
    while (entry.queue.length > 0) {
      const next = entry.queue[0];
      try {
        entry.socket.send(JSON.stringify(next));
        entry.queue.shift();
      } catch {
        // Leave the remaining queue intact; a later flush() will retry.
        break;
      }
    }
  }

  broadcastToUser(userId: string, message: WebSocketMessage): void {
    const entries = this.clientsByUser.get(userId);
    if (!entries) return;
    for (const entry of entries) {
      this.sendToEntry(entry, message);
    }
  }

  clientCountForUser(userId: string): number {
    return this.clientsByUser.get(userId)?.size ?? 0;
  }

  connectedUserIds(): string[] {
    return Array.from(this.clientsByUser.keys());
  }

  getAllEntries(): ClientEntry[] {
    return Array.from(this.clientsByUser.values()).flatMap((set) => Array.from(set));
  }
}
