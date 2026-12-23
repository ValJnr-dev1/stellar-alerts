/**
 * Datadog Events API v2 adapter for the SRE incident router (#1178).
 *
 * Datadog's Events API has no native lifecycle concept (no acknowledge/resolve
 * verb): a RESOLVE is expressed as a second event tagged `dedup_key` + an
 * `alert_type: 'success'` payload, which Datadog's monitor-correlation UI
 * threads onto the original event by matching on that tag.
 */
import { env } from '../../../config/env';
import { fetchWithTimeout } from '../../../lib/external-request';
import type { SreIncidentEvent, SreAdapterResult } from '../sre-incident-router';

const DATADOG_EVENTS_ENDPOINT_TEMPLATE = (site: string) => `https://api.${site}/api/v2/events`;

export class DatadogAdapter {
  isConfigured(): boolean {
    return Boolean(env.DATADOG_API_KEY);
  }

  buildPayload(event: SreIncidentEvent): Record<string, unknown> {
    return {
      data: {
        type: 'event',
        attributes: {
          title: event.title,
          text: event.message,
          date_happened: Math.floor(event.timestamp.getTime() / 1000),
          tags: [
            `dedup_key:${event.dedupKey}`,
            `lifecycle:${event.lifecycle}`,
            `source:stellar-alerts`,
          ],
          alert_type: event.lifecycle === 'resolve' ? 'success' : this.severityToAlertType(event.severity),
        },
      },
    };
  }

  private severityToAlertType(severity: SreIncidentEvent['severity']): string {
    switch (severity) {
      case 'critical':
        return 'error';
      case 'warning':
        return 'warning';
      default:
        return 'info';
    }
  }

  async dispatch(event: SreIncidentEvent, timeoutMs: number): Promise<SreAdapterResult> {
    if (!this.isConfigured()) {
      return { adapter: 'datadog', success: false, skipped: true, error: 'DATADOG_API_KEY not configured' };
    }

    const endpoint = DATADOG_EVENTS_ENDPOINT_TEMPLATE(env.DATADOG_SITE);
    try {
      const response = await fetchWithTimeout(
        endpoint,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'DD-API-KEY': env.DATADOG_API_KEY as string,
          },
          body: JSON.stringify(this.buildPayload(event)),
        },
        timeoutMs,
        undefined,
        'Datadog',
      );

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        return {
          adapter: 'datadog',
          success: false,
          statusCode: response.status,
          error: `Datadog responded with HTTP ${response.status}: ${text || 'no body'}`,
        };
      }

      return { adapter: 'datadog', success: true, statusCode: response.status };
    } catch (err: any) {
      return { adapter: 'datadog', success: false, error: err?.message || 'Failed to dispatch Datadog event' };
    }
  }
}

export const datadogAdapter = new DatadogAdapter();
