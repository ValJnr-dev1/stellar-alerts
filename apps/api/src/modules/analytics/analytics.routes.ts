import type { FastifyInstance } from 'fastify';
import { authenticateHook } from '../../middleware/auth.middleware';
import { requireWorkspacePermission, resolveWorkspaceContext } from '../../middleware/workspace-auth.middleware';
import { AuthorizationError, ValidationError } from '../../lib/errors';
import { departmentDigestService, DEPARTMENT_PERIODS } from './department-digest.service';
import { readDailyDepartmentDigest } from './department-digest.store';
import type { DepartmentPeriod } from '@stellar-alerts/shared';
import {
  TIME_SERIES_INTERVALS,
  timeSeriesRollupEngine,
  type TimeSeriesInterval,
} from './timeseries-rollup';
import { queryBalanceHistory, MAX_HISTORY_PAGE_SIZE } from './balance-snapshot.service';
import { prismaBalanceHistoryReader } from './balance-snapshot.adapters';
import { stellarNetwork } from '../../config/network';

export async function analyticsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticateHook);

  app.get<{ Querystring: { period?: string; day?: string } }>('/analytics/departments', {
    preHandler: [resolveWorkspaceContext, requireWorkspacePermission('analytics:read')],
  }, async (request, reply) => {
    const context = request.workspaceContext!;
    if (context.workspaceType !== 'business' || !context.grantedExperiences.includes('merchant')) {
      throw new AuthorizationError('Merchant analytics require a Business workspace.');
    }
    const { period = '24h', day } = request.query;
    if (!Object.prototype.hasOwnProperty.call(DEPARTMENT_PERIODS, period)) {
      throw new ValidationError('period must be 24h, 7d, or 30d.');
    }
    if (day !== undefined && request.query.period !== undefined) {
      throw new ValidationError('Choose either day or period, not both.');
    }
    reply.header('Cache-Control', 'private, no-store');
    return day !== undefined
      ? readDailyDepartmentDigest(context.workspaceId, day)
      : departmentDigestService.build(context.workspaceId, period as DepartmentPeriod);
  });

  app.get<{
    Querystring: { interval?: string; from?: string; to?: string; asset?: string; limit?: string };
  }>('/analytics/timeseries', async (request, reply) => {
    const { interval, from, to, asset, limit } = request.query;
    if (!interval || !(interval in TIME_SERIES_INTERVALS)) {
      return reply.code(400).send({ error: 'interval must be one of 1m, 5m, or 1h' });
    }

    const start = new Date(from ?? '');
    const end = new Date(to ?? '');
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) {
      return reply.code(400).send({ error: 'from and to must be valid timestamps and from must precede to' });
    }

    const parsedLimit = limit === undefined ? undefined : Number(limit);
    if (parsedLimit !== undefined && (!Number.isInteger(parsedLimit) || parsedLimit < 1)) {
      return reply.code(400).send({ error: 'limit must be a positive integer' });
    }

    const buckets = await timeSeriesRollupEngine.query({
      interval: interval as TimeSeriesInterval,
      from: start,
      to: end,
      asset,
      limit: parsedLimit,
    });
    return { buckets };
  });

  // Ledger-referenced balance history for one wallet (#1209). Owner-scoped and optionally workspace-scoped.
  app.get<{
    Params: { walletId: string };
    Querystring: { from?: string; to?: string; workspaceId?: string; limit?: string; cursor?: string };
  }>('/analytics/wallets/:walletId/balance-history', async (request, reply) => {
    const userId = request.user?.id;
    if (!userId) return reply.code(401).send({ error: 'Authentication required' });

    const { walletId } = request.params;
    const { from, to, workspaceId, limit, cursor } = request.query;
    const start = new Date(from ?? '');
    const end = new Date(to ?? '');
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) {
      return reply.code(400).send({ error: 'from and to must be valid timestamps and from must precede to' });
    }

    const parsedLimit = limit === undefined ? 100 : Number(limit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_HISTORY_PAGE_SIZE) {
      return reply.code(400).send({ error: `limit must be an integer between 1 and ${MAX_HISTORY_PAGE_SIZE}` });
    }

    return queryBalanceHistory(prismaBalanceHistoryReader(), {
      walletId,
      userId,
      workspaceId: workspaceId || undefined,
      // Issue #1084: scope network-aware queries to the X-Stellar-Network header.
      network: request.networkScope?.profile ?? stellarNetwork.profile,
      from: start,
      to: end,
      cursor: cursor || undefined,
      limit: parsedLimit,
    });
  });
}
