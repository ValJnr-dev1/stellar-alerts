'use client';

import React from 'react';

export interface WebhookDeliveryInspectorItem {
  id: string;
  status: number;
  durationMs: number;
  signature: string;
  payload: Record<string, unknown>;
  responseBody: string;
  deadLetter: boolean;
}

export interface WebhookDeliveryDrawerProps {
  delivery: WebhookDeliveryInspectorItem | null;
  canWrite: boolean;
  onReplay?: (id: string) => void;
}

export function WebhookDeliveryDrawer({
  delivery,
  canWrite,
  onReplay,
}: WebhookDeliveryDrawerProps) {
  if (!delivery) {
    return (
      <aside aria-label="Webhook delivery inspector" className="rounded border p-4 text-sm text-slate-400">
        Select a delivery to inspect headers, payload, and response details.
      </aside>
    );
  }

  return (
    <aside aria-label="Webhook delivery inspector" className="space-y-3 rounded border p-4 text-sm">
      <div className="flex items-center justify-between">
        <span className="font-semibold">HTTP {delivery.status}</span>
        <span className="text-xs text-slate-400">{delivery.durationMs} ms</span>
      </div>

      <div>
        <div className="text-xs font-medium text-slate-400">X-Stellar-Alerts-Signature</div>
        <code className="block break-all rounded bg-slate-900 p-2 text-xs">{delivery.signature}</code>
      </div>

      <div>
        <div className="text-xs font-medium text-slate-400">Payload JSON</div>
        <pre className="overflow-auto rounded bg-slate-900 p-2 text-xs">
          {JSON.stringify(delivery.payload, null, 2)}
        </pre>
      </div>

      <div>
        <div className="text-xs font-medium text-slate-400">Response Body</div>
        <pre className="overflow-auto rounded bg-slate-900 p-2 text-xs">{delivery.responseBody}</pre>
      </div>

      {delivery.deadLetter && (
        <button
          type="button"
          disabled={!canWrite}
          onClick={() => onReplay?.(delivery.id)}
          className="rounded bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
        >
          Replay Failed Delivery
        </button>
      )}
    </aside>
  );
}
