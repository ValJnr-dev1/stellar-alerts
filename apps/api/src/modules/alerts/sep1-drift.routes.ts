import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticateHook } from '../../middleware/auth.middleware';
import {
  PrismaSep1DriftStore,
  Sep1DriftHistoryService,
} from '../stellar/sep1-drift-history.service';
import {
  SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE,
  Sep1TomlCrawler,
  createHttpTomlFetcher,
} from '../stellar/sep1-crawler.service';
import { stellar } from '../../lib/stellar';

const historyQuerySchema = z.object({
  assetCode: z.string().trim().min(1).max(12),
  issuer: z.string().trim().min(1).max(64),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});

const subscribeBodySchema = z.object({
  workspaceId: z.string().trim().min(1),
  assetCode: z.string().trim().min(1).max(12),
  issuer: z.string().trim().min(1).max(64),
  notifyOnMaterialChange: z.boolean().optional(),
  notifyOnFetchFailure: z.boolean().optional(),
  notifyOnStale: z.boolean().optional(),
  staleAfterMs: z.number().int().min(60_000).optional(),
  enabled: z.boolean().optional(),
});

const listSubscriptionsQuerySchema = z.object({
  workspaceId: z.string().trim().min(1),
});

export interface Sep1DriftRouteOptions {
  driftService?: Sep1DriftHistoryService;
}

function createDefaultDriftService(): Sep1DriftHistoryService {
  const crawler = new Sep1TomlCrawler({
    async getHomeDomain(issuer: string): Promise<string | null> {
      const account = await (stellar as unknown as {
        getAccountHomeDomain?: (addr: string) => Promise<string | null>;
      }).getAccountHomeDomain?.(issuer);
      return account ?? null;
    },
    fetchToml: createHttpTomlFetcher(),
  });
  return new Sep1DriftHistoryService(crawler, new PrismaSep1DriftStore());
}

/**
 * SEP-1 metadata drift history and workspace subscription routes (mounted under `/api/v1`).
 * Every response explicitly labels issuer metadata as unverified external content.
 */
export async function registerSep1DriftRoutes(
  app: FastifyInstance,
  options: Sep1DriftRouteOptions = {},
): Promise<void> {
  const service = options.driftService ?? createDefaultDriftService();

  app.get(
    '/sep1/history',
    { preHandler: authenticateHook },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = historyQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid query parameters',
          issues: parsed.error.issues,
        });
      }
      const history = await service.getAssetHistory(
        parsed.data.assetCode,
        parsed.data.issuer,
        parsed.data.limit,
      );
      return reply.send(history);
    },
  );

  app.post(
    '/sep1/subscriptions',
    { preHandler: authenticateHook },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = subscribeBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid subscription payload',
          issues: parsed.error.issues,
        });
      }
      const subscription = await service.subscribeWorkspace(parsed.data);
      return reply.status(201).send({
        subscription,
        unverifiedExternalContent: true,
        trustNotice: SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE,
      });
    },
  );

  app.get(
    '/sep1/subscriptions',
    { preHandler: authenticateHook },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = listSubscriptionsQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid workspaceId parameter',
          issues: parsed.error.issues,
        });
      }
      const subscriptions = await service.listWorkspaceSubscriptions(parsed.data.workspaceId);
      return reply.send({
        subscriptions,
        unverifiedExternalContent: true,
        trustNotice: SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE,
      });
    },
  );
}
