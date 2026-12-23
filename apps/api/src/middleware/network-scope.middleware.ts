import { FastifyInstance, FastifyRequest } from 'fastify';
import { ValidationError } from '../lib/errors';

/**
 * Project-workspace network scoping (issue #1084).
 *
 * Project/developer workspaces test integrations on Stellar Testnet before
 * promoting rules and webhooks to Public Mainnet. The web client sends the
 * active environment in `X-Stellar-Network: testnet | public`; this middleware
 * validates the header, rejects malformed values with a 400 validation error,
 * and attaches a normalized scope to the request so downstream queries and
 * handlers can filter to the selected network.
 *
 * When the header is absent the request falls back to Public Mainnet so
 * production callers that do not opt in are never silently scoped to Testnet.
 */

export type StellarNetwork = 'testnet' | 'public';
export type StellarNetworkProfile = 'testnet' | 'mainnet';
export type SimulationNetwork = 'TESTNET' | 'PUBLIC';

export const STELLAR_NETWORK_HEADER = 'x-stellar-network';
export const DEFAULT_STELLAR_NETWORK: StellarNetwork = 'public';

export interface NetworkScope {
  /** Normalized value of the `X-Stellar-Network` header (`testnet` | `public`). */
  network: StellarNetwork;
  /** Profile label stored on network-aware records (e.g. balance snapshots). */
  profile: StellarNetworkProfile;
  /** Network label used by the transaction simulation domain. */
  simulationNetwork: SimulationNetwork;
  isTestnet: boolean;
  isMainnet: boolean;
  /** Path segment used by Stellar Expert explorer links. */
  explorerSegment: StellarNetwork;
  /** Prisma `where` fragment for network-aware tables such as BalanceSnapshot. */
  where: { network: StellarNetworkProfile };
}

declare module 'fastify' {
  interface FastifyRequest {
    stellarNetwork?: StellarNetwork;
    networkScope?: NetworkScope;
  }
}

function invalidNetworkHeader(raw: string): ValidationError {
  return new ValidationError(
    'X-Stellar-Network must be either "testnet" or "public".',
    { header: 'X-Stellar-Network', received: raw.slice(0, 64) },
    'INVALID_STELLAR_NETWORK',
  );
}

/**
 * Parses and validates the raw `X-Stellar-Network` header value.
 *
 * - Missing header: falls back to {@link DEFAULT_STELLAR_NETWORK} (`public`).
 * - `testnet` / `public` (case-insensitive, surrounding whitespace ignored): accepted.
 * - Anything else (including empty strings, aliases such as `mainnet`, or
 *   repeated/ambiguous headers): throws a 400 {@link ValidationError}.
 */
export function parseStellarNetworkHeader(
  raw: string | string[] | undefined | null,
): StellarNetwork {
  if (raw === undefined || raw === null) {
    return DEFAULT_STELLAR_NETWORK;
  }

  if (Array.isArray(raw)) {
    if (raw.length === 1) {
      return parseStellarNetworkHeader(raw[0]);
    }
    throw invalidNetworkHeader(raw.join(','));
  }

  const normalized = raw.trim().toLowerCase();
  if (normalized === 'testnet' || normalized === 'public') {
    return normalized;
  }
  throw invalidNetworkHeader(raw);
}

/** Builds the downstream scope for a validated network value. */
export function createNetworkScope(network: StellarNetwork): NetworkScope {
  const profile: StellarNetworkProfile = network === 'testnet' ? 'testnet' : 'mainnet';
  return {
    network,
    profile,
    simulationNetwork: network === 'testnet' ? 'TESTNET' : 'PUBLIC',
    isTestnet: network === 'testnet',
    isMainnet: network === 'public',
    explorerSegment: network,
    where: { network: profile },
  };
}

/** Validates the raw header and returns its normalized scope. */
export function resolveNetworkScope(raw: string | string[] | undefined | null): NetworkScope {
  return createNetworkScope(parseStellarNetworkHeader(raw));
}

/**
 * Registers the global `onRequest` hook that validates `X-Stellar-Network`,
 * attaches `request.stellarNetwork` / `request.networkScope`, and echoes the
 * resolved network back on the response for client/debug observability.
 *
 * Called directly from `app.ts` (not via `app.register`) so the hook is global
 * rather than encapsulated in a plugin scope.
 */
export async function registerNetworkScope(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', async (request) => {
    const raw = request.headers[STELLAR_NETWORK_HEADER];
    const scope = resolveNetworkScope(raw as string | string[] | undefined);
    request.networkScope = scope;
    request.stellarNetwork = scope.network;
  });

  app.addHook('onSend', async (request, reply, payload) => {
    if (request.stellarNetwork) {
      reply.header(STELLAR_NETWORK_HEADER, request.stellarNetwork);
    }
    return payload;
  });
}

/** Returns the request's validated network scope, if the middleware ran. */
export function getNetworkScope(request: FastifyRequest): NetworkScope | undefined {
  return request.networkScope;
}
