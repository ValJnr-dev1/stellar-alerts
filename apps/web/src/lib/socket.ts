import { PaymentDTO, DeliveryEventDTO } from '@stellar-alerts/shared';

export interface WebSocketMessage {
  type: 'payment' | 'wallet_update' | 'connection' | 'delivery' | 'resync_required';
  payload: any;
  timestamp: string;
  /** Replay cursor of a persisted event (#1207). */
  id?: string;
}

export type MessageHandler = (message: WebSocketMessage) => void;
export type PaymentHandler = (payment: PaymentDTO) => void;
export type DeliveryHandler = (delivery: DeliveryEventDTO) => void;

export class StellarAlertsSocket {
  private ws: WebSocket | null = null;
  private url: string;
  private handlers: Map<string, Set<MessageHandler>> = new Map();
  private paymentHandlers: Set<PaymentHandler> = new Set();
  private deliveryHandlers: Set<DeliveryHandler> = new Set();
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 10;
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  private isConnecting = false;
  private token: string | null = null;
  /** Cursor of the last persisted event this client processed; sent on reconnect to resume (#1207). */
  private lastEventId: string | null = null;
  /** Recently processed cursors, so a resume that overlaps live delivery does not double-handle events (#1207). */
  private recentEventIds: Set<string> = new Set();

  constructor(url?: string) {
    this.url = url || this.getDefaultUrl();
  }

  private getDefaultUrl(): string {
    const apiUrl = process.env.NEXT_PUBLIC_API_URL?.trim();
    if (apiUrl) {
      const normalized = apiUrl.replace(/\/+$/, '');
      if (/^wss?:\/\//i.test(normalized)) {
        return normalized.endsWith('/ws') ? normalized : `${normalized}/ws`;
      }
      if (/^https?:\/\//i.test(normalized)) {
        const wsBase = normalized.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
        return wsBase.endsWith('/ws') ? wsBase : `${wsBase}/ws`;
      }
      const protocol =
        typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${protocol}//${normalized}/ws`;
    }
    if (typeof window === 'undefined') {
      return 'ws://localhost:3001/ws';
    }
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.host}/ws`;
  }

  /**
   * @param token Session JWT to authenticate the handshake with. Required —
   * the server closes the connection with code 4401 if it's missing or
   * invalid. Passed as a query param since browsers can't set custom
   * headers (e.g. Authorization) on a native WebSocket handshake.
   */
  connect(token?: string): void {
    if (token) {
      this.token = token;
    }

    if (this.ws?.readyState === WebSocket.OPEN || this.isConnecting) {
      return;
    }

    this.isConnecting = true;

    try {
      const params = new URLSearchParams();
      if (this.token) params.set('token', this.token);
      if (this.lastEventId) params.set('lastEventId', this.lastEventId);
      const query = params.toString();
      const url = query ? `${this.url}?${query}` : this.url;
      this.ws = new WebSocket(url);

      this.ws.onopen = () => {
        console.log('🔗 WebSocket connected');
        this.reconnectAttempts = 0;
        this.isConnecting = false;
        this.emit('connection', { status: 'connected' });
      };

      this.ws.onmessage = (event) => {
        try {
          const message: WebSocketMessage = JSON.parse(event.data);
          if (typeof message.id === 'string') {
            if (this.recentEventIds.has(message.id)) return;
            this.recentEventIds.add(message.id);
            if (this.recentEventIds.size > 500) {
              const oldest = this.recentEventIds.values().next().value;
              if (oldest !== undefined) this.recentEventIds.delete(oldest);
            }
          }
          this.trackCursor(message);
          this.handleMessage(message);
        } catch (error) {
          console.error('Failed to parse WebSocket message:', error);
        }
      };

      this.ws.onclose = (event) => {
        console.log('🔌 WebSocket disconnected:', event.code, event.reason);
        this.isConnecting = false;
        this.emit('connection', { status: 'disconnected', code: event.code });

        // Auto-reconnect with exponential backoff
        if (this.reconnectAttempts < this.maxReconnectAttempts) {
          const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000);
          console.log(`🔄 Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts + 1})`);
          
          this.reconnectTimeout = setTimeout(() => {
            this.reconnectAttempts++;
            this.connect();
          }, delay);
        }
      };

      this.ws.onerror = () => {
        console.warn(`WebSocket connection error for ${this.url}`);
        this.isConnecting = false;
      };
    } catch (error) {
      console.error('Failed to create WebSocket:', error);
      this.isConnecting = false;
    }
  }

  disconnect(): void {
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    
    this.reconnectAttempts = this.maxReconnectAttempts; // Prevent auto-reconnect
  }

  /**
   * Keeps the resume cursor current. A cursor_expired resync means the server no
   * longer holds the gap, so the caller must reload state and the cursor is cleared.
   * A queue_overflow resync is recovered by asking the server to replay after the last cursor.
   */
  private trackCursor(message: WebSocketMessage): void {
    if (message.type === 'resync_required') {
      if (message.payload?.reason === 'cursor_expired') {
        this.lastEventId = null;
      } else if (this.lastEventId) {
        this.send({ type: 'resume', cursor: this.lastEventId });
      }
      return;
    }
    if (typeof message.id === 'string' && message.id.length > 0) {
      this.lastEventId = message.id;
    }
  }

  private handleMessage(message: WebSocketMessage): void {
    // Notify type-specific handlers
    const typeHandlers = this.handlers.get(message.type);
    if (typeHandlers) {
      for (const handler of typeHandlers) {
        handler(message);
      }
    }

    // Notify payment-specific handlers
    if (message.type === 'payment') {
      for (const handler of this.paymentHandlers) {
        handler(message.payload as PaymentDTO);
      }
    }

    // Notify delivery-specific handlers
    if (message.type === 'delivery') {
      for (const handler of this.deliveryHandlers) {
        handler(message.payload as DeliveryEventDTO);
      }
    }

    // Notify all-message handlers
    const allHandlers = this.handlers.get('*');
    if (allHandlers) {
      for (const handler of allHandlers) {
        handler(message);
      }
    }
  }

  on(type: string, handler: MessageHandler): () => void {
    if (!this.handlers.has(type)) {
      this.handlers.set(type, new Set());
    }
    this.handlers.get(type)!.add(handler);

    // Return unsubscribe function
    return () => {
      this.handlers.get(type)?.delete(handler);
    };
  }

  onPayment(handler: PaymentHandler): () => void {
    this.paymentHandlers.add(handler);
    return () => {
      this.paymentHandlers.delete(handler);
    };
  }

  onDelivery(handler: DeliveryHandler): () => void {
    this.deliveryHandlers.add(handler);
    return () => {
      this.deliveryHandlers.delete(handler);
    };
  }

  send(message: any): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    } else {
      console.warn('WebSocket is not connected');
    }
  }

  subscribe(walletId: string): void {
    this.send({
      type: 'subscribe',
      payload: walletId,
    });
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private emit(type: string, payload: any): void {
    const message: WebSocketMessage = {
      type: type as any,
      payload,
      timestamp: new Date().toISOString(),
    };
    this.handleMessage(message);
  }
}

// Singleton instance
let instance: StellarAlertsSocket | null = null;

export function getSocket(): StellarAlertsSocket {
  if (!instance) {
    instance = new StellarAlertsSocket();
  }
  return instance;
}

export function connectSocket(token?: string): StellarAlertsSocket {
  const socket = getSocket();
  socket.connect(token);
  return socket;
}
