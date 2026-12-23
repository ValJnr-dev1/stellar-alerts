import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  registerWorkspaceWebhookRoutes,
  type WebhookDeliveryLog,
  type WorkspaceWebhookStore,
} from '../workspace-webhooks.routes';

function makeStore(): WorkspaceWebhookStore {
  const dlqItems = new Map<string, WebhookDeliveryLog>([
    [
      'dlq-ws-b',
      {
        id: 'dlq-ws-b',
        webhookId: 'wh-b',
        workspaceId: 'ws-b',
        status: 500,
        durationMs: 180,
        signature: 'sha256=orig',
        payload: { event: 'payment.received', amount: '10' },
        responseBody: 'Internal Server Error',
        deadLetter: true,
        createdAt: '2026-12-01T00:00:00Z',
      },
    ],
  ]);

  return {
    async listWebhooks(workspaceId) {
      return [{ id: 'wh-1', workspaceId, url: 'https://example.com/hook', secret: 's', enabled: true, createdAt: '2026-12-01T00:00:00Z' }];
    },
    async createWebhook(input) {
      return { id: 'wh-new', ...input, enabled: true, createdAt: '2026-12-01T00:00:00Z' };
    },
    async listDeliveries() {
      return [];
    },
    async getDlqItem(dlqId) {
      return dlqItems.get(dlqId) ?? null;
    },
    async recordReplay(item, signature) {
      return { ...item, status: 200, deadLetter: false, signature };
    },
  };
}

describe('Workspace Webhooks & Dead-Letter Console routes (#1113)', () => {
  it('blocks cross-workspace DLQ replay and enforces read-only viewer role', async () => {
    const app = Fastify();
    app.addHook('onRequest', async (req: any) => {
      req.workspaceContext = {
        workspaceId: req.headers['x-ws'] ?? 'ws-a',
        role: req.headers['x-role'] ?? 'developer',
      };
    });
    registerWorkspaceWebhookRoutes(app, makeStore());

    // Workspace A cannot replay Workspace B's DLQ item
    const crossWs = await app.inject({
      method: 'POST',
      url: '/workspaces/ws-a/webhooks/dlq/dlq-ws-b/replay',
      headers: { 'x-ws': 'ws-a', 'x-role': 'developer' },
    });
    expect(crossWs.statusCode).toBe(404);

    // Viewer role is blocked from write/replay actions (403)
    const viewerReplay = await app.inject({
      method: 'POST',
      url: '/workspaces/ws-b/webhooks/dlq/dlq-ws-b/replay',
      headers: { 'x-ws': 'ws-b', 'x-role': 'viewer' },
    });
    expect(viewerReplay.statusCode).toBe(403);

    // Authorized developer in Workspace B can replay and receives signed payload
    const okReplay = await app.inject({
      method: 'POST',
      url: '/workspaces/ws-b/webhooks/dlq/dlq-ws-b/replay',
      headers: { 'x-ws': 'ws-b', 'x-role': 'developer' },
    });
    expect(okReplay.statusCode).toBe(200);
    expect(okReplay.json().signature).toMatch(/^sha256=/);
  });
});
