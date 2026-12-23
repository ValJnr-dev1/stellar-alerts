import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/** WebSocket double that records every URL it was opened with, so reconnect cursors can be asserted (#1207). */
class RecordingWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: RecordingWebSocket[] = [];

  readyState = RecordingWebSocket.CONNECTING;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: string[] = [];

  constructor(public url: string) {
    RecordingWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = RecordingWebSocket.CLOSED;
    this.onclose?.({ code: 1000, reason: '' });
  }

  open() {
    this.readyState = RecordingWebSocket.OPEN;
    this.onopen?.({});
  }

  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

describe('StellarAlertsSocket resume cursor (#1207)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let Socket: any;

  beforeEach(async () => {
    RecordingWebSocket.instances = [];
    vi.stubGlobal('WebSocket', RecordingWebSocket);
    vi.resetModules();
    const mod = await import('./socket');
    Socket = mod.StellarAlertsSocket;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends the last processed cursor when reconnecting so the server replays the gap', () => {
    const socket = new Socket('ws://localhost:3001/ws');
    socket.connect('token-1');
    const first = RecordingWebSocket.instances[0];
    first.open();
    first.receive({ type: 'payment', payload: {}, timestamp: 't', id: '100-1' });
    first.receive({ type: 'payment', payload: {}, timestamp: 't', id: '100-2' });

    socket.disconnect();
    socket.connect('token-1');
    const second = RecordingWebSocket.instances[1];

    expect(second.url).toBe('ws://localhost:3001/ws?token=token-1&lastEventId=100-2');
  });

  it('drops a repeated cursor so a resume that overlaps live delivery is not handled twice', () => {
    const socket = new Socket('ws://localhost:3001/ws');
    const handler = vi.fn();
    socket.on('payment', handler);
    socket.connect('token-1');
    const ws = RecordingWebSocket.instances[0];
    ws.open();

    ws.receive({ type: 'payment', payload: { n: 1 }, timestamp: 't', id: '100-1' });
    ws.receive({ type: 'payment', payload: { n: 1 }, timestamp: 't', id: '100-1' });

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('asks the server to resume after its last cursor when the queue overflowed', () => {
    const socket = new Socket('ws://localhost:3001/ws');
    socket.connect('token-1');
    const ws = RecordingWebSocket.instances[0];
    ws.open();
    ws.receive({ type: 'payment', payload: {}, timestamp: 't', id: '100-7' });

    ws.receive({ type: 'resync_required', payload: { reason: 'queue_overflow', dropped: 2 }, timestamp: 't' });

    expect(ws.sent.map((raw) => JSON.parse(raw))).toEqual([{ type: 'resume', cursor: '100-7' }]);
  });

  it('clears the cursor after cursor_expired so the next connection does not resume from a stale position', () => {
    const socket = new Socket('ws://localhost:3001/ws');
    socket.connect('token-1');
    const ws = RecordingWebSocket.instances[0];
    ws.open();
    ws.receive({ type: 'payment', payload: {}, timestamp: 't', id: '100-7' });
    ws.receive({ type: 'resync_required', payload: { reason: 'cursor_expired', oldestRetainedId: '100-9' }, timestamp: 't' });

    socket.disconnect();
    socket.connect('token-1');

    expect(RecordingWebSocket.instances[1].url).toBe('ws://localhost:3001/ws?token=token-1');
  });
});
