import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

export interface WorkspaceWebhook {
  id: string;
  workspaceId: string;
  url: string;
  secret: string;
  enabled: boolean;
  createdAt: string;
}

export interface WebhookDeliveryLog {
  id: string;
  webhookId: string;
  workspaceId: string;
  status: number;
  durationMs: number;
  signature: string;
  payload: Record<string, unknown>;
  responseBody: string;
  deadLetter: boolean;
  createdAt: string;
}

export interface WorkspaceWebhookStore {
  listWebhooks(workspaceId: string): Promise<WorkspaceWebhook[]>;
  createWebhook(input: { workspaceId: string; url: string; secret: string }): Promise<WorkspaceWebhook>;
  listDeliveries(workspaceId: string, webhookId: string): Promise<WebhookDeliveryLog[]>;
  getDlqItem(dlqId: string): Promise<WebhookDeliveryLog | null>;
  recordReplay(dlqItem: WebhookDeliveryLog, signature: string): Promise<WebhookDeliveryLog>;
}

export function signWebhookPayload(payload: Record<string, unknown>, secret: string): string {
  const canonical = JSON.stringify(payload);
  return `sha256=${createHmac('sha256', secret).update(canonical).digest('hex')}`;
}

function getWorkspaceAuth(request: any): { workspaceId: string; permissions: Set<string> } | null {
  const ctx = request.workspaceContext;
  if (!ctx?.workspaceId) return null;
  const role = String(ctx.role ?? 'viewer').toLowerCase();
  const perms = new Set<string>(ctx.permissions ?? []);
  if (role === 'owner' || role === 'admin' || role === 'developer') {
    perms.add('webhooks:read');
    perms.add('webhooks:write');
  } else if (role === 'viewer' || role === 'analyst') {
    perms.add('webhooks:read');
  }
  return { workspaceId: ctx.workspaceId, permissions: perms };
}

export function registerWorkspaceWebhookRoutes(
  app: FastifyInstance,
  store: WorkspaceWebhookStore,
) {
  app.get('/workspaces/:id/webhooks', async (request: any, reply) => {
    const auth = getWorkspaceAuth(request);
    if (!auth || auth.workspaceId !== request.params.id || !auth.permissions.has('webhooks:read')) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    const items = await store.listWebhooks(auth.workspaceId);
    return reply.send({ webhooks: items });
  });

  app.post('/workspaces/:id/webhooks', async (request: any, reply) => {
    const auth = getWorkspaceAuth(request);
    if (!auth || auth.workspaceId !== request.params.id || !auth.permissions.has('webhooks:write')) {
      return reply.code(403).send({ error: 'Forbidden: webhooks:write required' });
    }
    const body = (request.body ?? {}) as { url?: string; secret?: string };
    if (!body.url || !body.secret) {
      return reply.code(400).send({ error: 'url and secret are required' });
    }
    const created = await store.createWebhook({
      workspaceId: auth.workspaceId,
      url: body.url,
      secret: body.secret,
    });
    return reply.code(201).send({ webhook: created });
  });

  app.get('/workspaces/:id/webhooks/:webhookId/deliveries', async (request: any, reply) => {
    const auth = getWorkspaceAuth(request);
    if (!auth || auth.workspaceId !== request.params.id || !auth.permissions.has('webhooks:read')) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    const deliveries = await store.listDeliveries(auth.workspaceId, request.params.webhookId);
    return reply.send({ deliveries });
  });

  app.post('/workspaces/:id/webhooks/:webhookId/ping', async (request: any, reply) => {
    const auth = getWorkspaceAuth(request);
    if (!auth || auth.workspaceId !== request.params.id || !auth.permissions.has('webhooks:write')) {
      return reply.code(403).send({ error: 'Forbidden: webhooks:write required' });
    }
    const payload = { event: 'webhook.ping', workspaceId: auth.workspaceId, timestamp: new Date().toISOString() };
    const signature = signWebhookPayload(payload, 'ping-secret');
    return reply.send({ ok: true, signature, payload });
  });

  app.post('/workspaces/:id/webhooks/dlq/:dlqId/replay', async (request: any, reply) => {
    const auth = getWorkspaceAuth(request);
    if (!auth || auth.workspaceId !== request.params.id || !auth.permissions.has('webhooks:write')) {
      return reply.code(403).send({ error: 'Forbidden: webhooks:write required' });
    }
    const item = await store.getDlqItem(request.params.dlqId);
    if (!item || item.workspaceId !== auth.workspaceId) {
      return reply.code(404).send({ error: 'Dead-letter item not found in workspace' });
    }
    const signature = signWebhookPayload(item.payload, 'workspace-replay-secret');
    const replayed = await store.recordReplay(item, signature);
    return reply.send({ replayed, signature });
  });
}
