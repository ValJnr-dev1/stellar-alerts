/**
 * Notifications Routes
 */

import crypto from 'node:crypto';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { notificationsController } from './notifications.controller';
import { deliveryActivityController } from './delivery-activity.controller';
import { telegramMiniAppController } from './telegram-miniapp.controller';
import { authenticateHook } from '../../middleware/auth.middleware';
import { idempotencyHooks } from '../../middleware/idempotency.middleware';
import {
  requireWorkspacePermission,
  resolveWorkspaceContext,
} from '../../middleware/workspace-auth.middleware';
import { env } from '../../config/env';
import { prisma } from '../../lib/prisma';
import { verifyEmailActionToken } from './signed-email-actions.service';

async function verifyTelegramBotSecretHook(request: FastifyRequest, reply: FastifyReply) {
  const configuredSecret = process.env.TELEGRAM_BOT_WEBHOOK_SECRET?.trim();
  if (!configuredSecret) {
    return;
  }

  const rawHeader =
    request.headers['x-telegram-bot-api-secret-token'] ??
    request.headers['x-telegram-sync-secret'];
  const providedSecret = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const expectedBuf = Buffer.from(configuredSecret, 'utf8');
  const providedBuf = Buffer.from(typeof providedSecret === 'string' ? providedSecret : '', 'utf8');

  if (
    expectedBuf.length === 0 ||
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return reply.status(401).send({ error: 'Invalid Telegram bot webhook secret' });
  }
}

function emailActionParams(request: FastifyRequest): {
  userId: unknown;
  action: unknown;
  expires: unknown;
  sig: unknown;
} {
  const source: Record<string, unknown> =
    request.method === 'GET'
      ? (request.query as Record<string, unknown>)
      : (request.body as Record<string, unknown>) ?? {};
  return {
    userId: source.userId,
    action: source.action,
    expires: typeof source.expires === 'string' ? Number(source.expires) : source.expires,
    sig: source.sig,
  };
}

/**
 * `GET /notifications/email-action` — the safe preview an inbox's link
 * scanner or a curious click lands on. Verifies the token so the rendered
 * confirmation reflects a real, unexpired action, but mutates nothing:
 * RFC 8058 requires the actual unsubscribe/snooze to happen only on
 * `POST`, precisely so an automated scanner following `GET` links cannot
 * trigger it by accident.
 */
async function previewEmailAction(request: FastifyRequest, reply: FastifyReply) {
  const { userId, action, expires, sig } = emailActionParams(request);
  const result = verifyEmailActionToken(env.JWT_SECRET, userId, action, expires, sig);

  if (result.status !== 'valid') {
    return reply.status(400).send({ error: `Invalid or expired link (${result.status})` });
  }

  return reply.status(200).send({
    action: result.action,
    confirmUrl: request.url,
    message:
      result.action === 'unsubscribe'
        ? 'Click confirm to stop all alert emails to this address.'
        : 'Click confirm to pause alert emails to this address for 24 hours.',
  });
}

/**
 * `POST /notifications/email-action` — the actual one-click mutation.
 * Unauthenticated by design (the signed token is the authentication), and
 * scoped by the token to exactly the one user and action it was minted
 * for, so it can never be used to touch another user's preferences or an
 * action other than the one named in the link.
 */
async function applyEmailAction(request: FastifyRequest, reply: FastifyReply) {
  const { userId, action, expires, sig } = emailActionParams(request);
  const result = verifyEmailActionToken(env.JWT_SECRET, userId, action, expires, sig);

  if (result.status !== 'valid') {
    return reply.status(400).send({ error: `Invalid or expired link (${result.status})` });
  }

  if (result.action === 'unsubscribe') {
    await prisma.notificationPreference.updateMany({
      where: { userId: result.userId },
      data: { emailEnabled: false },
    });
  } else {
    await prisma.notificationPreference.updateMany({
      where: { userId: result.userId },
      data: { emailSnoozedUntil: new Date(Date.now() + 24 * 60 * 60 * 1000) },
    });
  }

  return reply.status(200).send({ applied: result.action });
}

export async function notificationsRoutes(app: FastifyInstance) {
  // RFC 8058 one-click email unsubscribe/snooze action handler (#1129).
  // No authenticateHook: the signed token in the link is the credential.
  app.get(
    '/notifications/email-action',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    previewEmailAction
  );

  app.post(
    '/notifications/email-action',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    applyEmailAction
  );

  // Notification Preferences (MFA protected update)
  app.post(
    '/notifications/preferences',
    { preHandler: [authenticateHook] },
    notificationsController.updatePreferences.bind(notificationsController)
  );

  app.get(
    '/notifications/preferences',
    { preHandler: [authenticateHook] },
    notificationsController.getPreferences.bind(notificationsController)
  );

  // Current-user alias of the preference endpoints, used by the dashboard's
  // notification preferences modal. Same controller, same MFA protection.
  app.get(
    '/users/me/preferences',
    { preHandler: [authenticateHook] },
    notificationsController.getPreferences.bind(notificationsController)
  );

  app.put(
    '/users/me/preferences',
    { preHandler: [authenticateHook] },
    notificationsController.updatePreferences.bind(notificationsController)
  );

  // Freelancer Channel Preferences setup flow (#259)
  app.post(
    '/freelancer/preferences',
    { preHandler: [authenticateHook] },
    notificationsController.updateFreelancerPreferences.bind(notificationsController)
  );

  app.get(
    '/freelancer/preferences',
    { preHandler: [authenticateHook] },
    notificationsController.getFreelancerPreferences.bind(notificationsController)
  );

  // Telegram Account Linking with expiring one-time sync codes (#260)
  app.post(
    '/notifications/telegram/sync-code',
    { preHandler: [authenticateHook] },
    notificationsController.generateTelegramSyncCode.bind(notificationsController)
  );

  app.post(
    '/notifications/telegram/confirm-sync',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      preHandler: [verifyTelegramBotSecretHook],
    },
    notificationsController.confirmTelegramSync.bind(notificationsController)
  );

  app.get(
    '/notifications/telegram/sync-status/:code',
    { preHandler: [authenticateHook] },
    notificationsController.getTelegramSyncStatus.bind(notificationsController)
  );

  app.post(
    '/notifications/telegram/unlink',
    { preHandler: [authenticateHook] },
    notificationsController.unlinkTelegram.bind(notificationsController)
  );

  // Test Ping (supports telegram and push protocol)
  app.post(
    '/notifications/test-ping',
    { preHandler: [authenticateHook] },
    notificationsController.sendTestPing.bind(notificationsController)
  );

  // Workspace-scoped Notification Delivery Activity Center (#1212)
  const idempotent = idempotencyHooks();

  app.get(
    '/notifications/deliveries',
    {
      preHandler: [
        authenticateHook,
        resolveWorkspaceContext,
        requireWorkspacePermission('payments:read'),
      ],
    },
    deliveryActivityController.list.bind(deliveryActivityController)
  );

  app.get(
    '/notifications/deliveries/:id',
    {
      preHandler: [
        authenticateHook,
        resolveWorkspaceContext,
        requireWorkspacePermission('payments:read'),
      ],
    },
    deliveryActivityController.getById.bind(deliveryActivityController)
  );

  app.post(
    '/notifications/deliveries/:id/retry',
    {
      preValidation: idempotent.preValidation,
      preHandler: [
        authenticateHook,
        resolveWorkspaceContext,
        requireWorkspacePermission('payments:read', 'wallets:manage'),
      ],
      onSend: idempotent.onSend,
      onResponse: idempotent.onResponse,
    },
    deliveryActivityController.retry.bind(deliveryActivityController)
  );

  // Telegram Mini App — real-time alert triage & filter tuning (#1006).
  // These endpoints authenticate per-request via the signed `initData` passed
  // in the `X-Telegram-Init-Data` header, so they intentionally do NOT use the
  // bearer-token authenticateHook.
  app.get(
    '/notifications/telegram/miniapp/state',
    telegramMiniAppController.getState.bind(telegramMiniAppController)
  );

  app.get(
    '/notifications/telegram/miniapp/feed',
    telegramMiniAppController.getFeed.bind(telegramMiniAppController)
  );

  app.post(
    '/notifications/telegram/miniapp/routes',
    telegramMiniAppController.toggleRoute.bind(telegramMiniAppController)
  );

  app.post(
    '/notifications/telegram/miniapp/thresholds',
    telegramMiniAppController.setThreshold.bind(telegramMiniAppController)
  );
}
