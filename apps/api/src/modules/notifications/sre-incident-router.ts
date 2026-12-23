/**
 * Unified SRE incident-management router (#1178).
 *
 * Fans a single alert condition out to Datadog Events API v2, Grafana
 * OnCall's alerting webhook, and Incident.io's Alert Events API, attaching a
 * deterministic `dedup_key` per `(workspaceId, ruleId, entityId)` so a
 * sustained anomaly (e.g. repeated Horizon-lag checks against the same
 * ledger entity) collapses into one active incident thread per tool instead
 * of paging once per check, and auto-resolves that thread when the health
 * monitor recovers.
 *
 * Each adapter is independently optional (configured via its own env keys);
 * a workspace can wire up any subset of the three. `dispatchTrigger`/
 * `dispatchResolve` fan out to every *configured* adapter and never throw on
 * an individual adapter failure -- callers get a per-adapter result array so
 * one tool's outage doesn't swallow another's result.
 */
import { datadogAdapter } from './adapters/datadog.adapter';
import { grafanaOnCallAdapter } from './adapters/grafana-oncall.adapter';
import { incidentIoAdapter } from './adapters/incident-io.adapter';
import { env } from '../../config/env';

export type SreSeverity = 'critical' | 'warning' | 'info';
export type SreLifecycle = 'trigger' | 'resolve';

export interface SreIncidentEvent {
  dedupKey: string;
  lifecycle: SreLifecycle;
  title: string;
  message: string;
  severity: SreSeverity;
  timestamp: Date;
  dashboardUrl?: string;
}

export interface SreAdapterResult {
  adapter: 'datadog' | 'grafana-oncall' | 'incident-io';
  success: boolean;
  skipped?: boolean;
  statusCode?: number;
  error?: string;
}

export interface SreIncidentInput {
  workspaceId: string;
  ruleId: string;
  entityId: string;
  title: string;
  message: string;
  severity: SreSeverity;
  dashboardUrl?: string;
  timestamp?: Date;
}

const DEFAULT_TIMEOUT_MS = 8000;

export class SreIncidentRouter {
  /**
   * Deterministic per-(workspaceId, ruleId, entityId) key so every adapter's
   * native deduplication groups repeated triggers into one incident and
   * resolves the same group once a matching `resolve` event arrives.
   */
  buildDedupKey(workspaceId: string, ruleId: string, entityId: string): string {
    return `stellar-alerts:${workspaceId}:${ruleId}:${entityId}`;
  }

  private toEvent(input: SreIncidentInput, lifecycle: SreLifecycle): SreIncidentEvent {
    return {
      dedupKey: this.buildDedupKey(input.workspaceId, input.ruleId, input.entityId),
      lifecycle,
      title: input.title,
      message: input.message,
      severity: input.severity,
      timestamp: input.timestamp ?? new Date(),
      dashboardUrl: input.dashboardUrl,
    };
  }

  private async dispatch(event: SreIncidentEvent): Promise<SreAdapterResult[]> {
    const timeoutMs = env.NOTIFICATION_PROVIDER_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS;
    return Promise.all([
      datadogAdapter.dispatch(event, timeoutMs),
      grafanaOnCallAdapter.dispatch(event, timeoutMs),
      incidentIoAdapter.dispatch(event, timeoutMs),
    ]);
  }

  /**
   * Emits a TRIGGER event to every configured adapter. Call this each time a
   * health monitor (oracle staleness, circuit breaker, ledger lag, ...)
   * observes an unhealthy condition; the dedup key ensures repeats for the
   * same entity collapse into the adapter's existing open incident rather
   * than opening a new one.
   */
  async dispatchTrigger(input: SreIncidentInput): Promise<SreAdapterResult[]> {
    return this.dispatch(this.toEvent(input, 'trigger'));
  }

  /**
   * Emits a RESOLVE event for the same dedup key once the monitored
   * condition returns to healthy, auto-closing the open incident/alert on
   * every configured adapter.
   */
  async dispatchResolve(input: SreIncidentInput): Promise<SreAdapterResult[]> {
    return this.dispatch(this.toEvent(input, 'resolve'));
  }
}

export const sreIncidentRouter = new SreIncidentRouter();
