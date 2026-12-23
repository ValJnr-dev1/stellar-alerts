/**
 * issuer-flag-sentinel.service.ts  (#1124)
 *
 * Monitors Stellar asset issuer account flags and trustline-level operations
 * for all non-native assets held by watched wallets.
 *
 * Risk classification
 * ───────────────────
 *   IMMUTABLE   — AUTH_IMMUTABLE is set.  The issuer can never change flags;
 *                 holdings are safe from future revocation or clawback.
 *   REVOCABLE   — AUTH_REVOCABLE is set without AUTH_IMMUTABLE.  The issuer
 *                 can freeze individual trustlines at any time.
 *   CLAWBACK    — AUTH_CLAWBACK_ENABLED is set.  The issuer can reclaim tokens
 *                 from any holder account.
 *   STANDARD    — None of the above flags are set.  Normal issued asset.
 *
 * Flag bitmask values (Stellar protocol)
 * ───────────────────────────────────────
 *   AUTH_REQUIRED        = 0x1
 *   AUTH_REVOCABLE       = 0x2
 *   AUTH_IMMUTABLE       = 0x4
 *   AUTH_CLAWBACK_ENABLED = 0x8
 */

import * as StellarSdk from 'stellar-sdk';

// ── Flag bitmask constants ────────────────────────────────────────────────────

export const FLAG_AUTH_REQUIRED = 0x1;
export const FLAG_AUTH_REVOCABLE = 0x2;
export const FLAG_AUTH_IMMUTABLE = 0x4;
export const FLAG_AUTH_CLAWBACK_ENABLED = 0x8;

// ── Types ─────────────────────────────────────────────────────────────────────

export type IssuerRiskLevel = 'IMMUTABLE' | 'REVOCABLE' | 'CLAWBACK' | 'STANDARD';

export interface IssuerFlagProfile {
  issuerAddress: string;
  assetCode: string;
  flags: {
    authRequired: boolean;
    authRevocable: boolean;
    authImmutable: boolean;
    authClawbackEnabled: boolean;
    raw: number;
  };
  riskLevel: IssuerRiskLevel;
  fetchedAt: string; // ISO timestamp
}

export interface TrustlineAlert {
  walletAddress: string;
  issuerAddress: string;
  assetCode: string;
  alertType: 'TRUSTLINE_DEAUTHORIZED' | 'CLAWBACK_DEBITED' | 'FLAG_CHANGED';
  detail: string;
  detectedAt: string;
}

// ── Bitmask decoder ───────────────────────────────────────────────────────────

/**
 * Decodes an integer flags bitmask from a Horizon account record into a
 * structured profile and derives the risk classification.
 */
export function decodeIssuerFlags(
  issuerAddress: string,
  assetCode: string,
  rawFlags: number,
): IssuerFlagProfile {
  const authRequired = (rawFlags & FLAG_AUTH_REQUIRED) !== 0;
  const authRevocable = (rawFlags & FLAG_AUTH_REVOCABLE) !== 0;
  const authImmutable = (rawFlags & FLAG_AUTH_IMMUTABLE) !== 0;
  const authClawbackEnabled = (rawFlags & FLAG_AUTH_CLAWBACK_ENABLED) !== 0;

  let riskLevel: IssuerRiskLevel;
  if (authImmutable) {
    riskLevel = 'IMMUTABLE';
  } else if (authClawbackEnabled) {
    riskLevel = 'CLAWBACK';
  } else if (authRevocable) {
    riskLevel = 'REVOCABLE';
  } else {
    riskLevel = 'STANDARD';
  }

  return {
    issuerAddress,
    assetCode,
    flags: { authRequired, authRevocable, authImmutable, authClawbackEnabled, raw: rawFlags },
    riskLevel,
    fetchedAt: new Date().toISOString(),
  };
}

// ── In-memory cache ───────────────────────────────────────────────────────────

/**
 * Short-lived in-process cache of issuer flag profiles.
 * TTL: 5 minutes (flags rarely change; this avoids hammering Horizon).
 */
const CACHE_TTL_MS = 5 * 60 * 1000;

interface CacheEntry {
  profile: IssuerFlagProfile;
  expiresAt: number;
}

const profileCache = new Map<string, CacheEntry>();

function cacheKey(issuerAddress: string, assetCode: string): string {
  return `${issuerAddress}:${assetCode}`;
}

function getCached(issuerAddress: string, assetCode: string): IssuerFlagProfile | null {
  const key = cacheKey(issuerAddress, assetCode);
  const entry = profileCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    profileCache.delete(key);
    return null;
  }
  return entry.profile;
}

function putCache(profile: IssuerFlagProfile): void {
  const key = cacheKey(profile.issuerAddress, profile.assetCode);
  profileCache.set(key, { profile, expiresAt: Date.now() + CACHE_TTL_MS });
}

/** Exposed for tests — clears the in-process profile cache. */
export function clearIssuerFlagCache(): void {
  profileCache.clear();
}

// ── Sentinel service ──────────────────────────────────────────────────────────

export class IssuerFlagSentinelService {
  private horizonServer: StellarSdk.Horizon.Server;

  constructor(horizonUrl: string = process.env.HORIZON_URL ?? 'https://horizon-testnet.stellar.org') {
    this.horizonServer = new StellarSdk.Horizon.Server(horizonUrl);
  }

  /**
   * Fetches the flag profile for an asset issuer from Horizon (or cache).
   * Returns null when the issuer account cannot be loaded (e.g. invalid key,
   * unfunded account, or Horizon timeout).
   */
  async getIssuerFlagProfile(
    issuerAddress: string,
    assetCode: string,
  ): Promise<IssuerFlagProfile | null> {
    const cached = getCached(issuerAddress, assetCode);
    if (cached) return cached;

    if (!StellarSdk.StrKey.isValidEd25519PublicKey(issuerAddress)) {
      return null;
    }

    try {
      const account = await this.horizonServer.loadAccount(issuerAddress);
      // Horizon returns flags as an object; the integer bitmask is in
      // account.flags (deprecated) or we reconstruct it from the bool fields.
      const f = (account as any).flags ?? {};
      const raw =
        (f.auth_required ? FLAG_AUTH_REQUIRED : 0) |
        (f.auth_revocable ? FLAG_AUTH_REVOCABLE : 0) |
        (f.auth_immutable ? FLAG_AUTH_IMMUTABLE : 0) |
        (f.auth_clawback_enabled ? FLAG_AUTH_CLAWBACK_ENABLED : 0);

      const profile = decodeIssuerFlags(issuerAddress, assetCode, raw);
      putCache(profile);
      return profile;
    } catch {
      return null;
    }
  }

  /**
   * Scans a Horizon account's current non-native balances and returns flag
   * profiles for every unique asset issuer.
   */
  async scanWalletIssuers(walletAddress: string): Promise<IssuerFlagProfile[]> {
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(walletAddress)) return [];

    let account: Awaited<ReturnType<typeof this.horizonServer.loadAccount>>;
    try {
      account = await this.horizonServer.loadAccount(walletAddress);
    } catch {
      return [];
    }

    const profiles: IssuerFlagProfile[] = [];
    for (const balance of account.balances) {
      if (balance.asset_type === 'native') continue;

      const issuer = (balance as any).asset_issuer;
      const code = (balance as any).asset_code;
      if (!issuer || !code) continue;

      const profile = await this.getIssuerFlagProfile(issuer, code);
      if (profile) profiles.push(profile);
    }

    return profiles;
  }

  /**
   * Checks recent operations on a wallet for set_trust_line_flags and
   * clawback effects against assets issued by known issuers.
   *
   * Returns an array of TrustlineAlert objects for any events that require
   * immediate workspace notification.
   */
  async detectTrustlineAlerts(
    walletAddress: string,
    knownIssuerProfiles: IssuerFlagProfile[],
    limit: number = 20,
  ): Promise<TrustlineAlert[]> {
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(walletAddress)) return [];

    const issuedAssetIssuers = new Set(
      knownIssuerProfiles
        .filter((p) => p.riskLevel === 'REVOCABLE' || p.riskLevel === 'CLAWBACK')
        .map((p) => p.issuerAddress),
    );

    if (issuedAssetIssuers.size === 0) return [];

    let operations: any[];
    try {
      const response = await this.horizonServer
        .operations()
        .forAccount(walletAddress)
        .order('desc')
        .limit(limit)
        .call();
      operations = response.records;
    } catch {
      return [];
    }

    const alerts: TrustlineAlert[] = [];
    const detectedAt = new Date().toISOString();

    for (const op of operations) {
      // set_trust_line_flags — deauthorisation
      if (op.type === 'set_trust_line_flags' && op.trustor === walletAddress) {
        const clearsAuth =
          typeof op.clear_flags_s === 'string' &&
          op.clear_flags_s.toLowerCase().includes('authorized');

        const issuer: string = op.asset_issuer ?? '';
        if (clearsAuth && issuedAssetIssuers.has(issuer)) {
          alerts.push({
            walletAddress,
            issuerAddress: issuer,
            assetCode: op.asset_code ?? 'UNKNOWN',
            alertType: 'TRUSTLINE_DEAUTHORIZED',
            detail: `Issuer ${issuer.slice(0, 8)}… cleared the AUTHORIZED flag on your trustline. Your ${op.asset_code} balance may now be frozen.`,
            detectedAt,
          });
        }
      }

      // clawback — issuer reclaimed tokens from this wallet
      if (op.type === 'clawback' && op.from === walletAddress) {
        const issuer: string = op.asset_issuer ?? '';
        if (issuedAssetIssuers.has(issuer)) {
          alerts.push({
            walletAddress,
            issuerAddress: issuer,
            assetCode: op.asset_code ?? 'UNKNOWN',
            alertType: 'CLAWBACK_DEBITED',
            detail: `Issuer ${issuer.slice(0, 8)}… clawed back ${op.amount ?? '?'} ${op.asset_code} from your wallet.`,
            detectedAt,
          });
        }
      }
    }

    return alerts;
  }

  /**
   * Convenience method: compare a previously-cached profile against a fresh
   * fetch and return an alert if critical flags have changed.
   */
  async detectFlagChange(
    previousProfile: IssuerFlagProfile,
  ): Promise<TrustlineAlert | null> {
    // Force a fresh fetch by evicting the cache entry first.
    profileCache.delete(cacheKey(previousProfile.issuerAddress, previousProfile.assetCode));

    const fresh = await this.getIssuerFlagProfile(
      previousProfile.issuerAddress,
      previousProfile.assetCode,
    );

    if (!fresh) return null;
    if (fresh.flags.raw === previousProfile.flags.raw) return null;

    return {
      walletAddress: '',
      issuerAddress: fresh.issuerAddress,
      assetCode: fresh.assetCode,
      alertType: 'FLAG_CHANGED',
      detail:
        `Issuer ${fresh.issuerAddress.slice(0, 8)}… changed flags for ${fresh.assetCode}: ` +
        `was ${previousProfile.riskLevel} (0x${previousProfile.flags.raw.toString(16)}), ` +
        `now ${fresh.riskLevel} (0x${fresh.flags.raw.toString(16)}).`,
      detectedAt: new Date().toISOString(),
    };
  }
}

export const issuerFlagSentinel = new IssuerFlagSentinelService();
