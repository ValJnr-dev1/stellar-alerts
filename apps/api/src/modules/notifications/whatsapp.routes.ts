import { FastifyInstance, FastifyRequest } from 'fastify';

import { env } from '../../config/env';
import { createLogger } from '../../lib/logger';
import { getRedisClient } from '../../lib/redis';
import {
  handleWebhookVerification,
  parseInteractiveReply,
  verifyMetaWebhookSignature,
} from './whatsapp.dispatcher';

const logger = createLogger({ module: 'WhatsAppWebhookRoutes' });

export const WHATSAPP_WEBHOOK_PATH = '/webhooks/whatsapp';

interface RequestWithRawBody extends FastifyRequest {
  rawBody?: Buffer;
}

const SNOOZE_KEY_PREFIX = 'whatsapp:alert-snooze:';
const ACK_KEY_PREFIX = 'whatsapp:alert-ack:';

/**
 * Meta requires the raw, unparsed request body to verify X-Hub-Signature-256,
 * so this plugin captures it before Fastify's default JSON parser runs,
 * matching the discord-interactions module's established pattern. Fastify
 * encapsulation keeps the custom parser scoped to this plugin only.
 */
export async function whatsappRoutes(app: FastifyInstance) {
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    const raw = body as Buffer;
    (request as RequestWithRawBody).rawBody = raw;
    try {
      done(null, raw.length ? JSON.parse(raw.toString('utf8')) : {});
    } catch {
      const parseError = new Error(
        "Body is not valid JSON but content-type is set to 'application/json'",
      ) as Error & { statusCode: number; code: string };
      parseError.statusCode = 400;
      parseError.code = 'FST_ERR_CTP_INVALID_JSON_BODY';
      done(parseError, undefined);
    }
  });

  app.get(WHATSAPP_WEBHOOK_PATH, async (request, reply) => {
    if (!env.META_WHATSAPP_WEBHOOK_VERIFY_TOKEN) {
      return reply.code(503).send({ error: 'WhatsApp webhook is not configured' });
    }

    const query = request.query as Record<string, string | undefined>;
    const challenge = handleWebhookVerification(env.META_WHATSAPP_WEBHOOK_VERIFY_TOKEN, {
      'hub.mode': query['hub.mode'],
      'hub.verify_token': query['hub.verify_token'],
      'hub.challenge': query['hub.challenge'],
    });

    if (challenge === null) {
      return reply.code(403).send({ error: 'Webhook verification failed' });
    }

    return reply.code(200).send(challenge);
  });

  app.post(WHATSAPP_WEBHOOK_PATH, async (request, reply) => {
    if (!env.META_WHATSAPP_APP_SECRET) {
      return reply.code(503).send({ error: 'WhatsApp webhook is not configured' });
    }

    const rawBody = (request as RequestWithRawBody).rawBody ?? Buffer.from('');
    const signature = request.headers['x-hub-signature-256'];
    const signatureHeader = Array.isArray(signature) ? signature[0] : signature;

    if (!verifyMetaWebhookSignature(env.META_WHATSAPP_APP_SECRET, rawBody, signatureHeader)) {
      logger.warn('Rejected WhatsApp webhook callback with invalid signature');
      return reply.code(401).send({ error: 'Invalid signature' });
    }

    const command = parseInteractiveReply(request.body);
    if (command) {
      const redis = getRedisClient();
      if (command.command === 'ack') {
        await redis.set(`${ACK_KEY_PREFIX}${command.alertId}`, '1', 'EX', 60 * 60 * 24 * 7);
      } else {
        await redis.set(
          `${SNOOZE_KEY_PREFIX}${command.alertId}`,
          String(Date.now() + command.durationMs),
          'PX',
          command.durationMs,
        );
      }
    }

    return reply.code(200).send({ status: 'ok' });
  });
}
