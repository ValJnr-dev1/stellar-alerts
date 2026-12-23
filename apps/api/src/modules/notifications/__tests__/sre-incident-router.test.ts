import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../config/env', () => ({
  env: {
    DATADOG_API_KEY: 'dd-test-key',
    DATADOG_SITE: 'datadoghq.com',
    GRAFANA_ONCALL_WEBHOOK_URL: 'https://oncall.example.org/integrations/v1/webhook/abc123/',
    INCIDENT_IO_API_KEY: 'incidentio-test-key',
    INCIDENT_IO_ALERT_SOURCE_CONFIG_ID: 'alert-source-config-1',
    NOTIFICATION_PROVIDER_TIMEOUT_MS: 8000,
  },
}));

import { sreIncidentRouter } from '../sre-incident-router';
import { datadogAdapter } from '../adapters/datadog.adapter';
import { grafanaOnCallAdapter } from '../adapters/grafana-oncall.adapter';
import { incidentIoAdapter } from '../adapters/incident-io.adapter';

const SAMPLE_INPUT = {
  workspaceId: 'ws-1',
  ruleId: 'rule-horizon-lag',
  entityId: 'ledger-stream-public',
  title: 'Horizon ledger lag detected',
  message: 'Horizon ingestion is 42 ledgers behind the network.',
  severity: 'critical' as const,
  dashboardUrl: 'https://stellar-alerts.com/alerts/ledger-stream-public',
};

function mockFetchOk() {
  return vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ ok: true }), { status: 202 }),
  );
}

describe('SreIncidentRouter.buildDedupKey', () => {
  it('is deterministic for the same (workspaceId, ruleId, entityId) tuple', () => {
    const a = sreIncidentRouter.buildDedupKey('ws-1', 'rule-1', 'entity-1');
    const b = sreIncidentRouter.buildDedupKey('ws-1', 'rule-1', 'entity-1');
    expect(a).toBe(b);
  });

  it('differs when any one of the three components differs', () => {
    const base = sreIncidentRouter.buildDedupKey('ws-1', 'rule-1', 'entity-1');
    expect(sreIncidentRouter.buildDedupKey('ws-2', 'rule-1', 'entity-1')).not.toBe(base);
    expect(sreIncidentRouter.buildDedupKey('ws-1', 'rule-2', 'entity-1')).not.toBe(base);
    expect(sreIncidentRouter.buildDedupKey('ws-1', 'rule-1', 'entity-2')).not.toBe(base);
  });
});

describe('Datadog adapter payload', () => {
  it('tags the event with the dedup key and lifecycle, mapping severity to alert_type', () => {
    const payload = datadogAdapter.buildPayload({
      dedupKey: 'stellar-alerts:ws-1:rule-1:entity-1',
      lifecycle: 'trigger',
      title: 'Oracle stale',
      message: 'Oracle feed has not updated in 10 minutes.',
      severity: 'critical',
      timestamp: new Date('2026-12-01T00:00:00.000Z'),
    }) as any;

    expect(payload.data.attributes.tags).toContain('dedup_key:stellar-alerts:ws-1:rule-1:entity-1');
    expect(payload.data.attributes.tags).toContain('lifecycle:trigger');
    expect(payload.data.attributes.alert_type).toBe('error');
  });

  it('always uses alert_type "success" for a resolve event, regardless of severity', () => {
    const payload = datadogAdapter.buildPayload({
      dedupKey: 'k',
      lifecycle: 'resolve',
      title: 't',
      message: 'm',
      severity: 'critical',
      timestamp: new Date(),
    }) as any;
    expect(payload.data.attributes.alert_type).toBe('success');
  });
});

describe('Grafana OnCall adapter payload', () => {
  it('uses the dedup key as alert_uid and maps lifecycle to state', () => {
    const trigger = grafanaOnCallAdapter.buildPayload({
      dedupKey: 'k-1',
      lifecycle: 'trigger',
      title: 't',
      message: 'm',
      severity: 'warning',
      timestamp: new Date(),
    }) as any;
    expect(trigger.alert_uid).toBe('k-1');
    expect(trigger.state).toBe('alerting');

    const resolve = grafanaOnCallAdapter.buildPayload({
      dedupKey: 'k-1',
      lifecycle: 'resolve',
      title: 't',
      message: 'm',
      severity: 'warning',
      timestamp: new Date(),
    }) as any;
    expect(resolve.state).toBe('resolved');
  });
});

describe('Incident.io adapter payload', () => {
  it('uses the dedup key as deduplication_key and maps lifecycle to status', () => {
    const trigger = incidentIoAdapter.buildPayload({
      dedupKey: 'k-2',
      lifecycle: 'trigger',
      title: 't',
      message: 'm',
      severity: 'info',
      timestamp: new Date(),
    }) as any;
    expect(trigger.deduplication_key).toBe('k-2');
    expect(trigger.status).toBe('firing');

    const resolve = incidentIoAdapter.buildPayload({
      dedupKey: 'k-2',
      lifecycle: 'resolve',
      title: 't',
      message: 'm',
      severity: 'info',
      timestamp: new Date(),
    }) as any;
    expect(resolve.status).toBe('resolved');
  });
});

describe('SreIncidentRouter TRIGGER -> RESOLVE lifecycle dispatch', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetchOk());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('dispatchTrigger fans out to all three configured adapters using the same dedup key', async () => {
    const results = await sreIncidentRouter.dispatchTrigger(SAMPLE_INPUT);

    expect(results).toHaveLength(3);
    expect(results.every((r) => r.success)).toBe(true);
    const adapters = results.map((r) => r.adapter).sort();
    expect(adapters).toEqual(['datadog', 'grafana-oncall', 'incident-io']);

    const bodies = (fetch as any).mock.calls.map(([, init]: any) => JSON.parse(init.body));
    const expectedKey = sreIncidentRouter.buildDedupKey(
      SAMPLE_INPUT.workspaceId,
      SAMPLE_INPUT.ruleId,
      SAMPLE_INPUT.entityId,
    );
    expect(bodies[0].data.attributes.tags).toContain(`dedup_key:${expectedKey}`);
    expect(bodies[1].alert_uid).toBe(expectedKey);
    expect(bodies[2].deduplication_key).toBe(expectedKey);
  });

  it('dispatchResolve reuses the identical dedup key so the adapters close the same thread', async () => {
    await sreIncidentRouter.dispatchTrigger(SAMPLE_INPUT);
    (fetch as any).mockClear();
    await sreIncidentRouter.dispatchResolve(SAMPLE_INPUT);

    const bodies = (fetch as any).mock.calls.map(([, init]: any) => JSON.parse(init.body));
    expect(bodies[0].data.attributes.alert_type).toBe('success');
    expect(bodies[1].state).toBe('resolved');
    expect(bodies[2].status).toBe('resolved');

    const expectedKey = sreIncidentRouter.buildDedupKey(
      SAMPLE_INPUT.workspaceId,
      SAMPLE_INPUT.ruleId,
      SAMPLE_INPUT.entityId,
    );
    expect(bodies[0].data.attributes.tags).toContain(`dedup_key:${expectedKey}`);
    expect(bodies[1].alert_uid).toBe(expectedKey);
    expect(bodies[2].deduplication_key).toBe(expectedKey);
  });

  it('reports a per-adapter failure without throwing or blocking the other adapters', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('service unavailable', { status: 503 }))
        .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 202 })),
    );

    const results = await sreIncidentRouter.dispatchTrigger(SAMPLE_INPUT);
    expect(results).toHaveLength(3);
    expect(results[0].success).toBe(false);
    expect(results[0].statusCode).toBe(503);
    expect(results[1].success).toBe(true);
    expect(results[2].success).toBe(true);
  });
});

describe('Adapter isConfigured / skip behavior', () => {
  it('skips an adapter and reports it rather than throwing when its env config is absent', async () => {
    vi.resetModules();
    vi.doMock('../../../config/env', () => ({ env: { NOTIFICATION_PROVIDER_TIMEOUT_MS: 8000 } }));

    const { datadogAdapter: unconfiguredDatadog } = await import('../adapters/datadog.adapter');
    const result = await unconfiguredDatadog.dispatch(
      {
        dedupKey: 'k',
        lifecycle: 'trigger',
        title: 't',
        message: 'm',
        severity: 'info',
        timestamp: new Date(),
      },
      8000,
    );

    expect(result.success).toBe(false);
    expect(result.skipped).toBe(true);
    vi.doUnmock('../../../config/env');
  });
});
