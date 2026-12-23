import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateHook } from '../../middleware/auth.middleware';
import { zodValidationError } from '../../lib/errors';
import { corridorBenchmarkService } from './corridor-benchmark.service';

const recordSnapshotSchema = z.object({
  baseCurrency: z.string().min(2).max(16),
  quoteCurrency: z.string().min(2).max(16),
  midRate: z.union([z.string().min(1), z.number().positive()]),
  source: z.string().min(1).max(64).optional(),
  capturedAt: z.string().datetime().optional(),
});

const recordSettlementSchema = z.object({
  workspaceId: z.string().min(1).optional(),
  txHash: z.string().min(8).max(128),
  settlementRail: z.enum(['path_payment', 'sep38', 'traditional_fx']),
  anchorDomain: z.string().min(1).max(128).optional(),
  sourceCurrency: z.string().min(2).max(16),
  destinationCurrency: z.string().min(2).max(16),
  sourceAmount: z.union([z.string().min(1), z.number().positive()]),
  destinationAmount: z.union([z.string().min(1), z.number().positive()]),
  networkFeeSource: z.union([z.string().min(1), z.number().nonnegative()]).optional(),
  anchorFeeSource: z.union([z.string().min(1), z.number().nonnegative()]).optional(),
  midMarketRate: z.union([z.string().min(1), z.number().positive()]).optional(),
  traditionalFeePct: z.union([z.string().min(1), z.number().nonnegative()]).optional(),
  hopCount: z.number().int().positive().max(10).optional(),
  pathAssets: z.array(z.string().min(1)).optional(),
  settledAt: z.string().datetime().optional(),
});

const analyticsQuerySchema = z.object({
  window: z.enum(['7d', '30d', '90d']).optional().default('30d'),
  workspaceId: z.string().min(1).optional(),
  sourceCurrency: z.string().min(2).max(16).optional(),
  destinationCurrency: z.string().min(2).max(16).optional(),
  anchorDomain: z.string().min(1).max(128).optional(),
});

const createAlertRuleSchema = z.object({
  workspaceId: z.string().min(1).optional(),
  sourceCurrency: z.string().min(2).max(16),
  destinationCurrency: z.string().min(2).max(16),
  anchorDomain: z.string().min(1).max(128).nullable().optional(),
  maxSpreadBps: z.union([z.string().min(1), z.number().nonnegative()]),
});

export async function corridorBenchmarkRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticateHook);

  app.post('/merchant/corridors/fx-snapshots', async (request, reply) => {
    const parsed = recordSnapshotSchema.safeParse(request.body);
    if (!parsed.success) throw zodValidationError(parsed);

    const snapshot = await corridorBenchmarkService.recordMidMarketSnapshot({
      ...parsed.data,
      capturedAt: parsed.data.capturedAt ? new Date(parsed.data.capturedAt) : undefined,
    });
    return reply.code(201).send(snapshot);
  });

  app.post('/merchant/corridors/settlements', async (request, reply) => {
    const parsed = recordSettlementSchema.safeParse(request.body);
    if (!parsed.success) throw zodValidationError(parsed);

    const result = await corridorBenchmarkService.recordSettlement({
      ...parsed.data,
      merchantUserId: request.user!.id,
      settledAt: parsed.data.settledAt ? new Date(parsed.data.settledAt) : undefined,
    });
    return reply.code(201).send(result);
  });

  app.get('/merchant/corridors/analytics', async (request, reply) => {
    const parsed = analyticsQuerySchema.safeParse(request.query);
    if (!parsed.success) throw zodValidationError(parsed);

    const corridors = await corridorBenchmarkService.aggregateCorridors({
      merchantUserId: request.user!.id,
      ...parsed.data,
    });
    return reply.send({ window: parsed.data.window, corridors });
  });

  app.post('/merchant/corridors/alert-rules', async (request, reply) => {
    const parsed = createAlertRuleSchema.safeParse(request.body);
    if (!parsed.success) throw zodValidationError(parsed);

    const rule = await corridorBenchmarkService.createAlertRule({
      ...parsed.data,
      merchantUserId: request.user!.id,
    });
    return reply.code(201).send(rule);
  });

  app.get('/merchant/corridors/alert-rules', async (request, reply) => {
    const rules = await corridorBenchmarkService.listAlertRules(request.user!.id);
    return reply.send({ rules });
  });

  app.delete('/merchant/corridors/alert-rules/:ruleId', async (request, reply) => {
    const { ruleId } = request.params as { ruleId: string };
    const result = await corridorBenchmarkService.deleteAlertRule(request.user!.id, ruleId);
    return reply.send(result);
  });

  app.get('/merchant/corridors/alerts', async (request, reply) => {
    const query = request.query as { acknowledged?: string };
    const acknowledged =
      query.acknowledged === 'true' ? true : query.acknowledged === 'false' ? false : undefined;
    const alerts = await corridorBenchmarkService.listAlerts(request.user!.id, acknowledged);
    return reply.send({ alerts });
  });

  app.post('/merchant/corridors/alerts/:alertId/acknowledge', async (request, reply) => {
    const { alertId } = request.params as { alertId: string };
    const alert = await corridorBenchmarkService.acknowledgeAlert(request.user!.id, alertId);
    return reply.send(alert);
  });
}
