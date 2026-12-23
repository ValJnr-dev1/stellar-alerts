import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateHook } from '../../middleware/auth.middleware';
import { AUTH_TREE_MAX_DEPTH, AUTH_TREE_MAX_ENTRIES, AUTH_TREE_MAX_NODES, AuthTreeParseError, parseAuthTree } from './auth-tree-parser';
import { FetchedEnvelope, fetchTransactionEnvelope } from './soroban-rpc.adapter';

/** Base64 XDR cap: a maximal Soroban transaction envelope is well under 128 KiB. */
const MAX_XDR_LENGTH = 256 * 1024;

const xdrString = z.string().min(1).max(MAX_XDR_LENGTH);

export const parseAuthTreeBodySchema = z.object({
  /** Base64 TransactionEnvelope or SorobanAuthorizationEntry, or a list of base64 auth entries. */
  xdr: z.union([xdrString, z.array(xdrString).min(1).max(AUTH_TREE_MAX_ENTRIES)]),
  kind: z.enum(['auto', 'envelope', 'authEntry']).default('auto'),
  maxDepth: z.number().int().min(1).max(AUTH_TREE_MAX_DEPTH).optional(),
  maxNodes: z.number().int().min(1).max(AUTH_TREE_MAX_NODES).optional(),
});

const txHashParamsSchema = z.object({ hash: z.string().regex(/^[0-9a-fA-F]{64}$/) });

export interface AuthTreeRoutesOptions {
  /** Overrides the Soroban RPC lookup (tests). */
  fetchEnvelope?: (txHash: string) => Promise<FetchedEnvelope | null>;
  /** Skip the bearer-token hook (tests register their own user). */
  skipAuth?: boolean;
}

export async function authTreeRoutes(app: FastifyInstance, options: AuthTreeRoutesOptions = {}) {
  const fetchEnvelope = options.fetchEnvelope ?? ((hash: string) => fetchTransactionEnvelope(hash));
  if (!options.skipAuth) app.addHook('preHandler', authenticateHook);

  /** POST /soroban/auth-tree/parse — decode auth trees from caller-supplied XDR. */
  app.post(
    '/soroban/auth-tree/parse',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const parsed = parseAuthTreeBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request', details: parsed.error.format() });
      }
      const { xdr, kind, maxDepth, maxNodes } = parsed.data;
      try {
        return reply.send(parseAuthTree(xdr, { kind, maxDepth, maxNodes }));
      } catch (err) {
        if (err instanceof AuthTreeParseError) {
          return reply.status(400).send({ error: 'INVALID_XDR', message: err.message });
        }
        throw err;
      }
    },
  );

  /** GET /soroban/transactions/:hash/auth-tree — fetch a transaction from Soroban RPC and decode its auth trees. */
  app.get(
    '/soroban/transactions/:hash/auth-tree',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const params = txHashParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.status(400).send({ error: 'Invalid transaction hash' });
      }
      const hash = params.data.hash.toLowerCase();
      let fetched: FetchedEnvelope | null;
      try {
        fetched = await fetchEnvelope(hash);
      } catch (err) {
        request.log.warn({ err: err instanceof Error ? err.message : String(err), hash }, 'Soroban RPC getTransaction failed');
        return reply.status(502).send({ error: 'RPC_UNAVAILABLE', message: 'Could not fetch the transaction from Soroban RPC' });
      }
      if (!fetched) {
        return reply.status(404).send({ error: 'NOT_FOUND', message: 'Transaction not found within the RPC retention window' });
      }
      try {
        return reply.send({ txHash: hash, ledger: fetched.ledger, ...parseAuthTree(fetched.envelope) });
      } catch (err) {
        if (err instanceof AuthTreeParseError) {
          return reply.status(422).send({ error: 'UNPARSEABLE_AUTH', message: err.message });
        }
        throw err;
      }
    },
  );
}
