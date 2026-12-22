import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { redis } from '../lib/redis';

/**
 * Idempotency key support for mutation endpoints (POST/PUT/PATCH/DELETE).
 *
 * Clients include an `Idempotency-Key` header (UUID or opaque string, max
 * 255 chars) with any mutation request.  When the server has already
 * processed a request with that key it returns the original response from
 * cache without re-executing the handler.
 *
 * Cache entry shape stored in Redis (JSON string):
 *   { statusCode: number; body: string; contentType: string }
 *
 * TTL: 24 hours (configurable via IDEMPOTENCY_TTL_SECONDS env var).
 * Key namespace: `idempotency:<userId>:<key>` — scoped per-user so different
 *   users' idempotency keys cannot collide or leak each other's responses.
 *   Falls back to `idempotency:anon:<key>` for unauthenticated routes.
 *
 * Only POST/PUT/PATCH/DELETE methods are checked; GET/HEAD/OPTIONS are
 * naturally idempotent and skipped.
 */

export const IDEMPOTENCY_HEADER = 'idempotency-key';
const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_KEY_LENGTH = 255;
const SAFE_KEY_RE = /^[\w\-]{1,255}$/;
const DEFAULT_TTL_SECONDS = 86_400; // 24 hours

interface CachedResponse {
  statusCode: number;
  body: string;
  contentType: string;
}

function ttl(): number {
  const raw = process.env.IDEMPOTENCY_TTL_SECONDS;
  if (raw) {
    const parsed = parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_TTL_SECONDS;
}

function buildRedisKey(userId: string | undefined, key: string): string {
  const scope = userId ?? 'anon';
  return `idempotency:${scope}:${key}`;
}

export async function registerIdempotency(app: FastifyInstance): Promise<void> {
  // ── Pre-handler: check whether we have a cached response ────────────────
  app.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!MUTATION_METHODS.has(request.method)) return;

    const raw = request.headers[IDEMPOTENCY_HEADER];
    const keyHeader = Array.isArray(raw) ? raw[0] : raw;
    if (!keyHeader) return;

    if (keyHeader.length > MAX_KEY_LENGTH || !SAFE_KEY_RE.test(keyHeader)) {
      return reply.status(400).send({
        error: 'Invalid Idempotency-Key',
        message: `Idempotency-Key must be 1–${MAX_KEY_LENGTH} alphanumeric/hyphen/underscore characters.`,
        code: 'INVALID_IDEMPOTENCY_KEY',
      });
    }

    const userId = (request as any).user?.id as string | undefined;
    const redisKey = buildRedisKey(userId, keyHeader);

    let cached: CachedResponse | null = null;
    try {
      const raw = await redis.get(redisKey);
      if (raw) cached = JSON.parse(raw) as CachedResponse;
    } catch {
      // Redis unavailable — fail open and let the handler run normally.
      request.log.warn('[Idempotency] Redis unavailable; proceeding without idempotency check');
      return;
    }

    if (cached) {
      request.log.info(
        { idempotencyKey: keyHeader },
        '[Idempotency] Returning cached response',
      );
      return reply
        .status(cached.statusCode)
        .header('Idempotency-Replayed', 'true')
        .header('Content-Type', cached.contentType)
        .send(cached.body);
    }

    // Stash the key on the request so the onSend hook can persist the result.
    (request as any)._idempotencyKey = keyHeader;
    (request as any)._idempotencyRedisKey = redisKey;
  });

  // ── onSend: persist the response so future requests with the same key
  //    get the cached result.
  app.addHook('onSend', async (request: FastifyRequest, reply: FastifyReply, payload) => {
    const redisKey: string | undefined = (request as any)._idempotencyRedisKey;
    if (!redisKey) return payload;

    // Only cache successful responses (2xx).
    const statusCode = reply.statusCode;
    if (statusCode < 200 || statusCode >= 300) return payload;

    const contentType = reply.getHeader('content-type') as string ?? 'application/json';
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);

    const entry: CachedResponse = { statusCode, body, contentType };

    try {
      await redis.set(redisKey, JSON.stringify(entry), 'EX', ttl());
    } catch {
      request.log.warn('[Idempotency] Redis unavailable; response not cached');
    }

    return payload;
  });
}

/** Per-route form used when idempotency should apply only to selected writes. */
export function idempotencyHooks() {
  return {
    preValidation: async (request: FastifyRequest, reply: FastifyReply) => {
      if (!MUTATION_METHODS.has(request.method)) return;
      const raw = request.headers[IDEMPOTENCY_HEADER];
      const key = Array.isArray(raw) ? raw[0] : raw;
      if (!key) return;
      if (key.length > MAX_KEY_LENGTH || !SAFE_KEY_RE.test(key)) {
        return reply.status(400).send({ error: 'Invalid Idempotency-Key', code: 'INVALID_IDEMPOTENCY_KEY' });
      }
      const redisKey = buildRedisKey((request as any).user?.id, key);
      (request as any)._idempotencyRedisKey = redisKey;
      try {
        const rawCached = await redis.get(redisKey);
        if (!rawCached) return;
        const cached = JSON.parse(rawCached) as CachedResponse;
        return reply.status(cached.statusCode).header('Idempotency-Replayed', 'true')
          .header('Content-Type', cached.contentType).send(cached.body);
      } catch {
        request.log.warn('[Idempotency] Redis unavailable; proceeding without idempotency check');
      }
    },
    onSend: async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
      const redisKey = (request as any)._idempotencyRedisKey as string | undefined;
      if (!redisKey || reply.statusCode < 200 || reply.statusCode >= 300) return payload;
      const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
      const entry: CachedResponse = {
        statusCode: reply.statusCode,
        body,
        contentType: String(reply.getHeader('content-type') ?? 'application/json'),
      };
      try { await redis.set(redisKey, JSON.stringify(entry), 'EX', ttl()); }
      catch { request.log.warn('[Idempotency] Redis unavailable; response not cached'); }
      return payload;
    },
    onResponse: async () => undefined,
  };
}
