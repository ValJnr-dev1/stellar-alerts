import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authenticateHook } from '../../middleware/auth.middleware';
import { loadProtocolStatus, type LedgerFetcher } from './protocol-monitor.service';

export interface ProtocolStatusRouteOptions {
  /** Injection point for tests; defaults to Horizon. */
  fetchLedgers?: LedgerFetcher;
}

/**
 * `GET /api/v1/network/protocol-status` — active protocol version, base
 * fee/reserve, max tx set size, ledger-close percentiles and recent parameter
 * changes, computed from the latest ledger headers.
 */
export async function protocolStatusRoutes(app: FastifyInstance, options: ProtocolStatusRouteOptions = {}) {
  app.get(
    '/api/v1/network/protocol-status',
    { preHandler: authenticateHook },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      try {
        const status = await loadProtocolStatus({ fetchLedgers: options.fetchLedgers });
        if (status.health === 'unknown') {
          return reply.status(503).send({ error: 'No ledger headers available from Horizon', status });
        }
        return reply.send(status);
      } catch {
        return reply.status(502).send({ error: 'Unable to read ledger headers from Horizon' });
      }
    },
  );
}
