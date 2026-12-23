/**
 * Incident.io Alert Events API adapter for the SRE incident router (#1178).
 *
 * Incident.io's Alert Events API deduplicates and auto-resolves purely off
 * the `deduplication_key` + `status` fields on each event: posting a second
 * event with the same key and `status: "resolved"` closes the open alert.
 */
import { env } from '../../../config/env';
import { fetchWithTimeout } from '../../../lib/external-request';
import type { SreIncidentEvent, SreAdapterResult } from '../sre-incident-router';

const INCIDENT_IO_EVENTS_ENDPOINT = (alertSourceConfigId: string) =>
  `https://api.incident.io/v2/alert_events/http/${alertSourceConfigId}`;

export class IncidentIoAdapter {
  isConfigured(): boolean {
    return Boolean(env.INCIDENT_IO_API_KEY && env.INCIDENT_IO_ALERT_SOURCE_CONFIG_ID);
  }

  buildPayload(event: SreIncidentEvent): Record<string, unknown> {
    return {
      title: event.title,
      description: event.message,
      deduplication_key: event.dedupKey,
      status: event.lifecycle === 'resolve' ? 'resolved' : 'firing',
      metadata: {
        severity: event.severity,
        dashboard_url: event.dashboardUrl,
      },
    };
  }

  async dispatch(event: SreIncidentEvent, timeoutMs: number): Promise<SreAdapterResult> {
    if (!this.isConfigured()) {
      return {
        adapter: 'incident-io',
        success: false,
        skipped: true,
        error: 'INCIDENT_IO_API_KEY / INCIDENT_IO_ALERT_SOURCE_CONFIG_ID not configured',
      };
    }

    try {
      const response = await fetchWithTimeout(
        INCIDENT_IO_EVENTS_ENDPOINT(env.INCIDENT_IO_ALERT_SOURCE_CONFIG_ID as string),
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.INCIDENT_IO_API_KEY}`,
          },
          body: JSON.stringify(this.buildPayload(event)),
        },
        timeoutMs,
        undefined,
        'IncidentIo',
      );

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        return {
          adapter: 'incident-io',
          success: false,
          statusCode: response.status,
          error: `Incident.io responded with HTTP ${response.status}: ${text || 'no body'}`,
        };
      }

      return { adapter: 'incident-io', success: true, statusCode: response.status };
    } catch (err: any) {
      return { adapter: 'incident-io', success: false, error: err?.message || 'Failed to dispatch Incident.io event' };
    }
  }
}

export const incidentIoAdapter = new IncidentIoAdapter();
