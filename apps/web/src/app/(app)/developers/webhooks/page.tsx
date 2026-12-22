'use client';

import React, { useState } from 'react';
import {
  WebhookDeliveryDrawer,
  type WebhookDeliveryInspectorItem,
} from '@/components/developers/WebhookDeliveryDrawer';

export default function DeveloperWebhooksPage() {
  const [selected, setSelected] = useState<WebhookDeliveryInspectorItem | null>(null);
  const canWrite = true;

  return (
    <main className="space-y-6 p-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">Workspace Webhooks & Dead-Letter Console</h1>
          <p className="text-sm text-slate-400">
            Inspect signed webhook deliveries, latency, and replay failed DLQ events.
          </p>
        </div>
        <button
          type="button"
          disabled={!canWrite}
          onClick={() =>
            setSelected({
              id: 'ping-preview',
              status: 200,
              durationMs: 42,
              signature: 'sha256=preview',
              payload: { event: 'webhook.ping' },
              responseBody: '{"ok":true}',
              deadLetter: false,
            })
          }
          className="rounded bg-indigo-600 px-3 py-2 text-xs font-medium text-white disabled:opacity-50"
        >
          Send Test Ping
        </button>
      </div>

      <WebhookDeliveryDrawer delivery={selected} canWrite={canWrite} />
    </main>
  );
}
