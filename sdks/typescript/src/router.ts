import { verifyWebhookSignature } from './verifier';
import type {
  EnvelopeFor,
  HeaderSource,
  RejectionReason,
  VerifyOptions,
  WebhookEnvelope,
  WebhookEventType,
} from './types';

/**
 * Issue-friendly alias: `on('soroban.event', ...)` receives the platform's
 * `soroban.contract_event` envelopes.
 */
const EVENT_ALIASES = { 'soroban.event': 'soroban.contract_event' } as const;
type EventAlias = keyof typeof EVENT_ALIASES;

/** Event names `on()` accepts: every envelope type, the alias, and `*` for all. */
export type HandlerKey = WebhookEventType | EventAlias | '*';

export type HandlerFor<K extends HandlerKey> = (
  envelope: K extends '*'
    ? WebhookEnvelope
    : K extends EventAlias
      ? EnvelopeFor<(typeof EVENT_ALIASES)[K]>
      : K extends WebhookEventType
        ? EnvelopeFor<K>
        : never,
  context: HandlerContext,
) => void | Promise<void>;

export interface HandlerContext {
  /** Raw body exactly as received. */
  rawBody: string;
  /** Signing timestamp in Unix ms, from the verified signature. */
  signedAt: number;
}

export interface RouterOptions
  extends Pick<VerifyOptions, 'secrets' | 'publicKeys' | 'toleranceMs' | 'replayStore'> {
  /**
   * What to do with a verified delivery nobody subscribed to. `ignore` (the
   * default) answers 200 so a new event type never causes retry storms;
   * `reject` answers 422.
   */
  onUnhandled?: 'ignore' | 'reject';
  /** Clock override (Unix ms), for tests. */
  now?: () => number;
}

export type RouterRejection =
  | RejectionReason
  | 'invalid-json'
  | 'invalid-envelope'
  | 'unhandled-event'
  | 'handler-error';

export type RouterResult =
  | { ok: true; status: 200; event: string; handled: number }
  | { ok: false; status: 400 | 401 | 422 | 500 | 503; reason: RouterRejection; message: string };

const STATUS_FOR: Record<RejectionReason, 400 | 401 | 503> = {
  'missing-signature': 401,
  'malformed-header': 400,
  'timestamp-out-of-tolerance': 401,
  'invalid-signature': 401,
  replayed: 401,
  'replay-store-error': 503,
};

export interface WebhookRouter {
  /** Registers a handler. Several handlers per event run in registration order. */
  on<K extends HandlerKey>(event: K, handler: HandlerFor<K>): this;
  /** Verifies, parses and dispatches one delivery. Never throws for bad input. */
  handle(input: { body: string | Uint8Array; headers: HeaderSource }): Promise<RouterResult>;
  /** Fetch-API adapter for Workers, Vercel Edge, Deno and Bun: `Request` in, `Response` out. */
  handleRequest(request: Request): Promise<Response>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createWebhookRouter(options: RouterOptions): WebhookRouter {
  const handlers = new Map<string, Array<(envelope: never, ctx: HandlerContext) => void | Promise<void>>>();

  const router: WebhookRouter = {
    on(event, handler) {
      const key = event in EVENT_ALIASES ? EVENT_ALIASES[event as EventAlias] : event;
      const list = handlers.get(key) ?? [];
      list.push(handler as (envelope: never, ctx: HandlerContext) => void | Promise<void>);
      handlers.set(key, list);
      return router;
    },

    async handle({ body, headers }) {
      const rawBody = typeof body === 'string' ? body : new TextDecoder().decode(body);

      const verification = await verifyWebhookSignature({
        payload: body,
        headers,
        secrets: options.secrets,
        publicKeys: options.publicKeys,
        toleranceMs: options.toleranceMs,
        replayStore: options.replayStore,
        now: options.now?.(),
      });
      if (!verification.valid) {
        return {
          ok: false,
          status: STATUS_FOR[verification.reason],
          reason: verification.reason,
          message: verification.message,
        };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return { ok: false, status: 400, reason: 'invalid-json', message: 'body is not valid JSON' };
      }
      if (
        !isPlainObject(parsed) ||
        typeof parsed.event !== 'string' ||
        !isPlainObject(parsed.data)
      ) {
        return {
          ok: false,
          status: 400,
          reason: 'invalid-envelope',
          message: 'expected an envelope with a string "event" and an object "data"',
        };
      }

      const envelope = parsed as unknown as WebhookEnvelope;
      const matched = [...(handlers.get(envelope.event) ?? []), ...(handlers.get('*') ?? [])];
      if (matched.length === 0) {
        if (options.onUnhandled === 'reject') {
          return {
            ok: false,
            status: 422,
            reason: 'unhandled-event',
            message: `no handler registered for "${envelope.event}"`,
          };
        }
        return { ok: true, status: 200, event: envelope.event, handled: 0 };
      }

      const context: HandlerContext = { rawBody, signedAt: verification.timestamp };
      try {
        for (const handler of matched) await handler(envelope as never, context);
      } catch (error) {
        // 500 tells the platform to retry; the replay entry is already spent, so a
        // retry carries a fresh signature and nonce rather than the same delivery.
        return {
          ok: false,
          status: 500,
          reason: 'handler-error',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      return { ok: true, status: 200, event: envelope.event, handled: matched.length };
    },

    async handleRequest(request) {
      const body = new Uint8Array(await request.arrayBuffer());
      const result = await router.handle({ body, headers: request.headers });
      return new Response(JSON.stringify(result.ok ? { ok: true, handled: result.handled } : { ok: false, reason: result.reason }), {
        status: result.status,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  return router;
}
