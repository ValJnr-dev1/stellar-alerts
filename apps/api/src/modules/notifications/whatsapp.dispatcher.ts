/**
 * Meta WhatsApp Business Cloud API notification channel (#1177).
 *
 * Distinct from `utils/whatsapp.ts`'s existing Twilio-backed dispatcher
 * (#562): this sends through Meta's own Graph API, using interactive
 * reply-button templates so a recipient can acknowledge or snooze an alert
 * without leaving WhatsApp, and verifies Meta's `X-Hub-Signature-256` on the
 * webhook callbacks those buttons produce.
 */
import crypto from 'node:crypto';
import { createLogger } from '../../lib/logger';

const logger = createLogger({ module: 'WhatsAppCloudDispatcher' });

const GRAPH_API_VERSION = 'v19.0';
const GRAPH_API_BASE = 'https://graph.facebook.com';

export interface MetaWhatsAppConfig {
  accessToken: string;
  phoneNumberId: string;
}

export interface WhatsAppAlertTemplateData {
  alertId: string;
  title: string;
  body: string;
}

export interface WhatsAppSendResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

const E164_PATTERN = /^\+[1-9]\d{6,14}$/;

function normalizeNumber(value: string): string {
  return value.trim().replace(/^whatsapp:/i, '');
}

/**
 * Escapes WhatsApp's lightweight markdown formatting tokens so untrusted
 * alert text cannot break the message layout. Shared escaping convention
 * with `utils/whatsapp.ts#buildWhatsAppMessage`.
 */
function escapeForWhatsApp(value: string): string {
  return value.replace(/([*_~`])/g, '\\$1');
}

/**
 * Sends an interactive alert message with "Acknowledge" and "Snooze 1h"
 * quick-reply buttons via the Meta Graph API's `interactive` message type.
 * The button `id`s (`ACK:<alertId>`, `SNOOZE:1h:<alertId>`) are exactly what
 * comes back unmodified in the webhook callback's button reply, so no
 * server-side state is needed to know which alert a reply refers to.
 */
export async function sendWhatsAppInteractiveAlert(
  config: MetaWhatsAppConfig,
  to: string,
  data: WhatsAppAlertTemplateData,
): Promise<WhatsAppSendResult> {
  const normalized = normalizeNumber(to);
  if (!E164_PATTERN.test(normalized)) {
    return { success: false, error: `"${to}" is not a valid E.164 WhatsApp number` };
  }

  const payload = {
    messaging_product: 'whatsapp',
    to: normalized.replace(/^\+/, ''),
    type: 'interactive',
    interactive: {
      type: 'button',
      body: {
        text: `*${escapeForWhatsApp(data.title)}*\n${escapeForWhatsApp(data.body)}`,
      },
      action: {
        buttons: [
          {
            type: 'reply',
            reply: { id: `ACK:${data.alertId}`, title: 'Acknowledge' },
          },
          {
            type: 'reply',
            reply: { id: `SNOOZE:1h:${data.alertId}`, title: 'Snooze 1h' },
          },
        ],
      },
    },
  };

  try {
    const response = await fetch(
      `${GRAPH_API_BASE}/${GRAPH_API_VERSION}/${config.phoneNumberId}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      },
    );

    const json: any = await response.json().catch(() => undefined);

    if (!response.ok) {
      const error = json?.error?.message || `Meta Graph API responded with status ${response.status}`;
      logger.warn({ status: response.status, error }, 'WhatsApp Cloud API send failed');
      return { success: false, error };
    }

    return { success: true, messageId: json?.messages?.[0]?.id };
  } catch (err: any) {
    const error = err?.message || 'Unknown network error';
    logger.warn({ error }, 'WhatsApp Cloud API send threw');
    return { success: false, error };
  }
}

/**
 * Verifies Meta's `X-Hub-Signature-256: sha256=<hex hmac>` header over the
 * **raw, unparsed** request body. Must be computed against the raw bytes
 * Meta signed, not a re-serialized JSON object, or a semantically identical
 * payload with different key ordering/whitespace would wrongly fail.
 */
export function verifyMetaWebhookSignature(
  appSecret: string,
  rawBody: string | Buffer,
  signatureHeader: string | undefined | null,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const provided = signatureHeader.slice('sha256='.length);
  if (!/^[0-9a-f]{64}$/i.test(provided)) {
    return false;
  }

  const expected = crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  const providedBuf = Buffer.from(provided, 'hex');
  return expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Handles Meta's `GET /webhooks/whatsapp` subscription handshake: returns
 * `hub.challenge` unchanged when `hub.mode` is `subscribe` and
 * `hub.verify_token` matches, so Meta considers the endpoint valid.
 */
export function handleWebhookVerification(
  verifyToken: string,
  query: { 'hub.mode'?: string; 'hub.verify_token'?: string; 'hub.challenge'?: string },
): string | null {
  if (query['hub.mode'] === 'subscribe' && query['hub.verify_token'] === verifyToken) {
    return query['hub.challenge'] ?? '';
  }
  return null;
}

export type WhatsAppInteractiveCommand =
  | { command: 'ack'; alertId: string }
  | { command: 'snooze'; alertId: string; durationMs: number };

/**
 * Extracts the button-reply command from a Meta webhook payload's
 * `entry[].changes[].value.messages[].interactive.button_reply.id`, in the
 * `ACK:<alertId>` / `SNOOZE:1h:<alertId>` shape `sendWhatsAppInteractiveAlert`
 * generates. Returns `null` for any payload that is not a recognized button
 * reply (e.g. a plain text message, or a status update callback).
 */
export function parseInteractiveReply(body: any): WhatsAppInteractiveCommand | null {
  const buttonReplyId: unknown =
    body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.interactive?.button_reply?.id;

  if (typeof buttonReplyId !== 'string') {
    return null;
  }

  const ackMatch = buttonReplyId.match(/^ACK:(.+)$/);
  if (ackMatch) {
    return { command: 'ack', alertId: ackMatch[1] };
  }

  const snoozeMatch = buttonReplyId.match(/^SNOOZE:(\d+)h:(.+)$/);
  if (snoozeMatch) {
    return { command: 'snooze', alertId: snoozeMatch[2], durationMs: Number(snoozeMatch[1]) * 60 * 60 * 1000 };
  }

  return null;
}
