import { FastifyReply, FastifyRequest } from 'fastify';
import {
  MeteredMetric,
  usageMeteringService,
} from '../modules/workspaces/usage-metering.service';

export interface EntitlementGuardOptions {
  /** HTTP status code on quota exhaustion (402 for plan caps, 429 for rate/burst caps). */
  statusCode?: 402 | 429;
  /** Number of units this operation consumes (default: 1). */
  incrementBy?: number;
  /** Automatically increment the metered counter when allowed (default: true). */
  recordOnAllow?: boolean;
  /** Optional custom extractor for workspaceId from the incoming request. */
  resolveWorkspaceId?: (request: FastifyRequest) => string | undefined;
}

const DEFAULT_RATE_METRICS = new Set<MeteredMetric>(['api_requests', 'webhook_deliveries']);

function extractWorkspaceId(request: FastifyRequest): string | undefined {
  const params = (request.params ?? {}) as Record<string, unknown>;
  if (typeof params.workspaceId === 'string' && params.workspaceId.trim()) {
    return params.workspaceId.trim();
  }

  const header = request.headers['x-workspace-id'];
  if (typeof header === 'string' && header.trim()) {
    return header.trim();
  }

  const query = (request.query ?? {}) as Record<string, unknown>;
  if (typeof query.workspaceId === 'string' && query.workspaceId.trim()) {
    return query.workspaceId.trim();
  }

  const body = (request.body ?? {}) as Record<string, unknown>;
  if (body && typeof body.workspaceId === 'string' && body.workspaceId.trim()) {
    return body.workspaceId.trim();
  }

  return undefined;
}

/**
 * Fastify preHandler middleware enforcing workspace plan entitlements and hard
 * quota caps with structured HTTP 402 / 429 payloads.
 */
export function requireEntitlement(
  metric: MeteredMetric,
  options: EntitlementGuardOptions = {},
) {
  const statusCode = options.statusCode ?? (DEFAULT_RATE_METRICS.has(metric) ? 429 : 402);
  const incrementBy = options.incrementBy ?? 1;
  const recordOnAllow = options.recordOnAllow ?? true;

  return async function entitlementGuard(request: FastifyRequest, reply: FastifyReply) {
    const workspaceId = (options.resolveWorkspaceId ?? extractWorkspaceId)(request);
    if (!workspaceId) {
      // Request is not scoped to a workspace; let downstream handler proceed.
      return;
    }

    const check = await usageMeteringService.checkQuota(workspaceId, metric, incrementBy);

    reply
      .header('X-Quota-Metric', metric)
      .header('X-Quota-Limit', String(check.limit))
      .header('X-Quota-Used', String(check.current))
      .header('X-Quota-Remaining', String(check.remaining))
      .header('X-Quota-Reset', check.resetAt);

    if (!check.allowed) {
      const code = statusCode === 429 ? 'QUOTA_RATE_EXCEEDED' : 'PLAN_ENTITLEMENT_EXCEEDED';
      return reply.code(statusCode).send({
        error: {
          code,
          message: `Workspace quota exceeded for ${metric} (${check.current}/${check.limit} used for billing period ${check.periodKey}).`,
          details: {
            workspaceId: check.workspaceId,
            planTier: check.planTier,
            metric: check.metric,
            current: check.current,
            limit: check.limit,
            remaining: check.remaining,
            utilizationPct: check.utilizationPct,
            periodKey: check.periodKey,
            resetAt: check.resetAt,
            upgradeUrl: `/workspaces/${check.workspaceId}/billing/upgrade`,
          },
          requestId: request.id,
        },
      });
    }

    if (recordOnAllow) {
      const updated = await usageMeteringService.recordUsage(workspaceId, metric, incrementBy, {
        planTier: check.planTier,
        periodKey: check.periodKey,
      });
      reply
        .header('X-Quota-Used', String(updated.current))
        .header('X-Quota-Remaining', String(updated.remaining));
    }
  };
}
