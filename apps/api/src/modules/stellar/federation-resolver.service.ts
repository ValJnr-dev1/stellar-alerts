import { isValidEd25519PublicKey } from '@stellar-alerts/shared';
import { ssrfSafeFetch, SsrfValidationError } from '../../utils/ssrf';
import { parseStellarToml, TomlParseError, type TomlTable } from './sep1-crawler.service';
import { redisCache } from '../../lib/redis';
import { createLogger } from '../../lib/logger';

const log = createLogger({ module: 'FederationResolver' });

export class FederationResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FederationResolutionError';
  }
}

const CACHE_PREFIX = 'federation-resolver:';
const CACHE_TTL_SECONDS = 5 * 60;
const FEDERATION_REQUEST_TIMEOUT_MS = 5000;

/** `name*domain` -> `{ name, domain }`. Returns null for anything else. */
export function parseFederationAddress(address: string): { name: string; domain: string } | null {
  const match = /^([^*\s]+)\*([^*\s]+)$/.exec(address.trim());
  if (!match) return null;
  const [, name, domain] = match;
  return { name, domain };
}

async function fetchStellarToml(domain: string): Promise<TomlTable> {
  const url = `https://${domain}/.well-known/stellar.toml`;
  let response: Response;
  try {
    response = await ssrfSafeFetch(url, { method: 'GET' });
  } catch (err: unknown) {
    if (err instanceof SsrfValidationError) {
      throw new FederationResolutionError(`Blocked unsafe stellar.toml URL for "${domain}": ${err.message}`);
    }
    throw new FederationResolutionError(`Failed to fetch stellar.toml for "${domain}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!response.ok) {
    throw new FederationResolutionError(`stellar.toml for "${domain}" returned HTTP ${response.status}`);
  }
  const text = await response.text();
  try {
    return parseStellarToml(text);
  } catch (err: unknown) {
    const detail = err instanceof TomlParseError ? err.message : 'unknown parse error';
    throw new FederationResolutionError(`stellar.toml for "${domain}" is not valid TOML: ${detail}`);
  }
}

async function fetchFederationRecord(federationServer: string, address: string): Promise<unknown> {
  const url = new URL(federationServer);
  url.searchParams.set('q', address);
  url.searchParams.set('type', 'name');

  let response: Response;
  try {
    response = await ssrfSafeFetch(url.toString(), { method: 'GET' });
  } catch (err: unknown) {
    if (err instanceof SsrfValidationError) {
      throw new FederationResolutionError(`Blocked unsafe FEDERATION_SERVER for "${address}": ${err.message}`);
    }
    throw new FederationResolutionError(`Failed to reach federation server for "${address}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!response.ok) {
    throw new FederationResolutionError(`Federation server returned HTTP ${response.status} for "${address}"`);
  }
  return response.json();
}

export interface ResolvedFederationAddress {
  address: string;
  accountId: string;
  memo?: string;
  memoType?: string;
}

/**
 * Resolves a SEP-0002 federation address (`name*domain`) to its underlying
 * `G...` Stellar public key, with:
 *  - SSRF-safe HTTPS-only fetches for both the domain's stellar.toml and its
 *    declared FEDERATION_SERVER (private/loopback/link-local/metadata IPs blocked),
 *  - StrKey validation of the resolved account id,
 *  - a short Redis TTL cache so repeated lookups (e.g. preview + submit) don't
 *    double-hit the anchor's federation server.
 */
export async function resolveFederationAddress(address: string): Promise<ResolvedFederationAddress> {
  const parsed = parseFederationAddress(address);
  if (!parsed) {
    throw new FederationResolutionError(`"${address}" is not a valid name*domain federation address`);
  }

  const cacheKey = `${CACHE_PREFIX}${address.toLowerCase()}`;
  const cached = await redisCache.get(cacheKey);
  if (cached) {
    try {
      return JSON.parse(cached) as ResolvedFederationAddress;
    } catch {
      // fall through and re-resolve on a corrupted cache entry
    }
  }

  const tomlDoc = await fetchStellarToml(parsed.domain);
  const federationServer = tomlDoc.FEDERATION_SERVER;
  if (typeof federationServer !== 'string' || !federationServer) {
    throw new FederationResolutionError(`"${parsed.domain}" does not declare a FEDERATION_SERVER`);
  }
  if (!federationServer.startsWith('https://')) {
    throw new FederationResolutionError(`FEDERATION_SERVER for "${parsed.domain}" must be HTTPS`);
  }

  const record = await fetchFederationRecord(federationServer, address);
  const accountId = (record as Record<string, unknown> | null)?.account_id;
  if (typeof accountId !== 'string' || !isValidEd25519PublicKey(accountId)) {
    throw new FederationResolutionError(`Federation server returned an invalid account_id for "${address}"`);
  }

  const memo = (record as Record<string, unknown>).memo;
  const memoType = (record as Record<string, unknown>).memo_type;
  const resolved: ResolvedFederationAddress = {
    address,
    accountId,
    ...(typeof memo === 'string' ? { memo } : {}),
    ...(typeof memoType === 'string' ? { memoType } : {}),
  };

  try {
    await redisCache.set(cacheKey, JSON.stringify(resolved), CACHE_TTL_SECONDS);
  } catch (err: unknown) {
    log.warn(`Failed to cache federation resolution for "${address}": ${err instanceof Error ? err.message : String(err)}`);
  }

  return resolved;
}
