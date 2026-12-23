import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateHook } from '../../middleware/auth.middleware';
import { PREFLIGHT_LIMITS, PreflightInputError, SorobanPreflightService } from './preflight-sim.service';

/** Base64 XDR cap: a maximal Soroban transaction envelope is well under 128 KiB. */
const MAX_XDR_LENGTH = 256 * 1024;

const address = z.string().regex(/^[GC][A-Z2-7]{55}$/, 'expected a G... or C... address');

export const preflightBodySchema = z.object({
  /** Base64 TransactionEnvelope, unsigned. */
  xdr: z.string().min(1).max(MAX_XDR_LENGTH),
  /** Addresses whose outflows should always be flagged, e.g. a treasury. */
  watchAddresses: z.array(address).max(PREFLIGHT_LIMITS.maxWatchedAddresses).optional(),
});

export interface PreflightRoutesOptions {
  /** Injectable for tests; defaults to the live Soroban RPC. */
  service?: SorobanPreflightService;
  /** Skip the bearer-token hook (tests register their own user). */
  skipAuth?: boolean;
}

/**
 * `POST /soroban/preflight` — simulate an unsigned Soroban transaction and
 * return decoded state diffs, balance deltas, fees, the authorization tree and
 * warnings. Nothing is signed or submitted.
 */
export async function preflightRoutes(app: FastifyInstance, options: PreflightRoutesOptions = {}) {
  const service = options.service ?? new SorobanPreflightService();

  app.post(
    '/soroban/preflight',
    {
      ...(options.skipAuth ? {} : { preHandler: authenticateHook }),
      // Each call costs a Soroban RPC simulation.
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const parsed = preflightBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request', details: parsed.error.format() });
      }
      try {
        return reply.send(await service.preflight(parsed.data));
      } catch (error) {
        if (error instanceof PreflightInputError) {
          return reply.status(400).send({ error: error.code, message: error.message });
        }
        request.log.error({ err: error }, 'Soroban preflight simulation failed');
        return reply.status(502).send({ error: 'SIMULATION_UNAVAILABLE', message: 'Soroban RPC could not simulate the transaction.' });
      }
    },
  );
}
