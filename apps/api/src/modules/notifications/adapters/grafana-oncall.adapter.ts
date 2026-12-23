/**
 * Grafana OnCall "Alerting Webhook" adapter for the SRE incident router (#1178).
 *
 * OnCall's generic webhook integration natively threads alerts into a single
 * group when successive payloads carry the same `alert_uid`, and resolves
 * that group when a payload sets `state: "resolved"` -- no separate endpoint
 * or verb is needed for the TRIGGER/RESOLVE lifecycle.
 */
import { env } from '../../../config/env';
import { fetchWithTimeout } from '../../../lib/external-request';
import type { SreIncidentEvent, SreAdapterResult } from '../sre-incident-router';

export class GrafanaOnCallAdapter {
  isConfigured(): boolean {
    return Boolean(env.GRAFANA_ONCALL_WEBHOOK_URL);
  }

  buildPayload(event: SreIncidentEvent): Record<string, unknown> {
    return {
      alert_uid: event.dedupKey,
      title: event.title,
      message: event.message,
      state: event.lifecycle === 'resolve' ? 'resolved' : 'alerting',
      severity: event.severity,
      image_url: null,
      link_to_upstream_details: event.dashboardUrl,
    };
  }

  async dispatch(event: SreIncidentEvent, timeoutMs: number): Promise<SreAdapterResult> {
    if (!this.isConfigured()) {
      return {
        adapter: 'grafana-oncall',
        success: false,
        skipped: true,
        error: 'GRAFANA_ONCALL_WEBHOOK_URL not configured',
      };
    }

    try {
      const response = await fetchWithTimeout(
        env.GRAFANA_ONCALL_WEBHOOK_URL as string,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(this.buildPayload(event)),
        },
        timeoutMs,
        undefined,
        'GrafanaOnCall',
      );

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        return {
          adapter: 'grafana-oncall',
          success: false,
          statusCode: response.status,
          error: `Grafana OnCall responded with HTTP ${response.status}: ${text || 'no body'}`,
        };
      }

      return { adapter: 'grafana-oncall', success: true, statusCode: response.status };
    } catch (err: any) {
      return {
        adapter: 'grafana-oncall',
        success: false,
        error: err?.message || 'Failed to dispatch Grafana OnCall event',
      };
    }
  }
}

export const grafanaOnCallAdapter = new GrafanaOnCallAdapter();
