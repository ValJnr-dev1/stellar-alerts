import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  decodeIssuerFlags,
  FLAG_AUTH_REQUIRED,
  FLAG_AUTH_REVOCABLE,
  FLAG_AUTH_IMMUTABLE,
  FLAG_AUTH_CLAWBACK_ENABLED,
  IssuerFlagSentinelService,
  clearIssuerFlagCache,
} from '../issuer-flag-sentinel.service';

// ── decodeIssuerFlags — bitmask decoding ───────────────────────────────────

describe('decodeIssuerFlags()', () => {
  const ISSUER = 'GABC1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const CODE = 'USDC';

  it('classifies IMMUTABLE when AUTH_IMMUTABLE bit is set', () => {
    const profile = decodeIssuerFlags(ISSUER, CODE, FLAG_AUTH_IMMUTABLE);
    expect(profile.riskLevel).toBe('IMMUTABLE');
    expect(profile.flags.authImmutable).toBe(true);
    expect(profile.flags.authRevocable).toBe(false);
  });

  it('classifies CLAWBACK when AUTH_CLAWBACK_ENABLED is set without IMMUTABLE', () => {
    const profile = decodeIssuerFlags(ISSUER, CODE, FLAG_AUTH_CLAWBACK_ENABLED);
    expect(profile.riskLevel).toBe('CLAWBACK');
    expect(profile.flags.authClawbackEnabled).toBe(true);
  });

  it('classifies REVOCABLE when AUTH_REVOCABLE is set without CLAWBACK or IMMUTABLE', () => {
    const profile = decodeIssuerFlags(ISSUER, CODE, FLAG_AUTH_REVOCABLE);
    expect(profile.riskLevel).toBe('REVOCABLE');
    expect(profile.flags.authRevocable).toBe(true);
  });

  it('classifies STANDARD when no risk flags are set', () => {
    const profile = decodeIssuerFlags(ISSUER, CODE, 0);
    expect(profile.riskLevel).toBe('STANDARD');
    expect(profile.flags.raw).toBe(0);
  });

  it('classifies STANDARD when only AUTH_REQUIRED is set', () => {
    const profile = decodeIssuerFlags(ISSUER, CODE, FLAG_AUTH_REQUIRED);
    expect(profile.riskLevel).toBe('STANDARD');
    expect(profile.flags.authRequired).toBe(true);
  });

  it('IMMUTABLE takes precedence over CLAWBACK and REVOCABLE', () => {
    const combined = FLAG_AUTH_IMMUTABLE | FLAG_AUTH_CLAWBACK_ENABLED | FLAG_AUTH_REVOCABLE;
    const profile = decodeIssuerFlags(ISSUER, CODE, combined);
    expect(profile.riskLevel).toBe('IMMUTABLE');
  });

  it('CLAWBACK takes precedence over REVOCABLE when no IMMUTABLE', () => {
    const combined = FLAG_AUTH_CLAWBACK_ENABLED | FLAG_AUTH_REVOCABLE;
    const profile = decodeIssuerFlags(ISSUER, CODE, combined);
    expect(profile.riskLevel).toBe('CLAWBACK');
  });

  it('populates issuerAddress and assetCode on the profile', () => {
    const profile = decodeIssuerFlags(ISSUER, CODE, 0);
    expect(profile.issuerAddress).toBe(ISSUER);
    expect(profile.assetCode).toBe(CODE);
  });

  it('sets fetchedAt to an ISO string', () => {
    const before = Date.now();
    const profile = decodeIssuerFlags(ISSUER, CODE, 0);
    const fetchedMs = new Date(profile.fetchedAt).getTime();
    expect(fetchedMs).toBeGreaterThanOrEqual(before);
  });

  it('decodes all four flag bits independently', () => {
    const all = FLAG_AUTH_REQUIRED | FLAG_AUTH_REVOCABLE | FLAG_AUTH_IMMUTABLE | FLAG_AUTH_CLAWBACK_ENABLED;
    const profile = decodeIssuerFlags(ISSUER, CODE, all);
    expect(profile.flags.authRequired).toBe(true);
    expect(profile.flags.authRevocable).toBe(true);
    expect(profile.flags.authImmutable).toBe(true);
    expect(profile.flags.authClawbackEnabled).toBe(true);
    expect(profile.flags.raw).toBe(all);
  });
});

// ── IssuerFlagSentinelService — Horizon interactions ──────────────────────

describe('IssuerFlagSentinelService', () => {
  const ISSUER = 'GABC2BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
  const CODE = 'EURT';

  beforeEach(() => {
    clearIssuerFlagCache();
    vi.restoreAllMocks();
  });

  function makeSentinel(flags: Partial<{ auth_required: boolean; auth_revocable: boolean; auth_immutable: boolean; auth_clawback_enabled: boolean }> = {}) {
    const mockLoadAccount = vi.fn().mockResolvedValue({ flags, balances: [] });
    const mockOperations = vi.fn().mockReturnValue({
      forAccount: () => ({
        order: () => ({ limit: () => ({ call: () => Promise.resolve({ records: [] }) }) }),
      }),
    });

    const sentinel = new IssuerFlagSentinelService('https://horizon-testnet.stellar.org');
    (sentinel as any).horizonServer = {
      loadAccount: mockLoadAccount,
      operations: mockOperations,
    };
    return { sentinel, mockLoadAccount };
  }

  it('returns null for an invalid issuer key', async () => {
    const { sentinel } = makeSentinel();
    const result = await sentinel.getIssuerFlagProfile('INVALID_KEY', CODE);
    expect(result).toBeNull();
  });

  it('returns a profile for a valid key', async () => {
    const { sentinel } = makeSentinel({ auth_revocable: true });
    const result = await sentinel.getIssuerFlagProfile(ISSUER, CODE);
    expect(result).not.toBeNull();
    expect(result!.riskLevel).toBe('REVOCABLE');
  });

  it('caches the profile on second call', async () => {
    const { sentinel, mockLoadAccount } = makeSentinel({ auth_clawback_enabled: true });
    await sentinel.getIssuerFlagProfile(ISSUER, CODE);
    await sentinel.getIssuerFlagProfile(ISSUER, CODE);
    expect(mockLoadAccount).toHaveBeenCalledOnce();
  });

  it('returns null when Horizon throws', async () => {
    const sentinel = new IssuerFlagSentinelService();
    (sentinel as any).horizonServer = {
      loadAccount: vi.fn().mockRejectedValue(new Error('timeout')),
    };
    const result = await sentinel.getIssuerFlagProfile(ISSUER, CODE);
    expect(result).toBeNull();
  });

  it('detects flag change between two fetches', async () => {
    const { sentinel } = makeSentinel({ auth_revocable: true });
    const oldProfile = decodeIssuerFlags(ISSUER, CODE, 0); // STANDARD
    const alert = await sentinel.detectFlagChange(oldProfile);
    expect(alert).not.toBeNull();
    expect(alert!.alertType).toBe('FLAG_CHANGED');
    expect(alert!.detail).toContain('STANDARD');
    expect(alert!.detail).toContain('REVOCABLE');
  });

  it('returns null when flags have not changed', async () => {
    const { sentinel } = makeSentinel({ auth_revocable: true });
    const oldProfile = decodeIssuerFlags(ISSUER, CODE, FLAG_AUTH_REVOCABLE);
    // Clear cache so the sentinel re-fetches
    clearIssuerFlagCache();
    const alert = await sentinel.detectFlagChange(oldProfile);
    expect(alert).toBeNull();
  });

  it('detects set_trust_line_flags deauthorisation operation', async () => {
    const sentinel = new IssuerFlagSentinelService();
    const revocableProfile = decodeIssuerFlags(ISSUER, CODE, FLAG_AUTH_REVOCABLE);

    (sentinel as any).horizonServer = {
      operations: vi.fn().mockReturnValue({
        forAccount: () => ({
          order: () => ({
            limit: () => ({
              call: () =>
                Promise.resolve({
                  records: [
                    {
                      type: 'set_trust_line_flags',
                      trustor: 'GWALLET1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
                      asset_issuer: ISSUER,
                      asset_code: CODE,
                      clear_flags_s: 'authorized',
                    },
                  ],
                }),
            }),
          }),
        }),
      }),
    };

    const alerts = await sentinel.detectTrustlineAlerts(
      'GWALLET1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      [revocableProfile],
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0].alertType).toBe('TRUSTLINE_DEAUTHORIZED');
  });

  it('detects clawback operation', async () => {
    const sentinel = new IssuerFlagSentinelService();
    const clawbackProfile = decodeIssuerFlags(ISSUER, CODE, FLAG_AUTH_CLAWBACK_ENABLED);

    (sentinel as any).horizonServer = {
      operations: vi.fn().mockReturnValue({
        forAccount: () => ({
          order: () => ({
            limit: () => ({
              call: () =>
                Promise.resolve({
                  records: [
                    {
                      type: 'clawback',
                      from: 'GWALLET2BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
                      asset_issuer: ISSUER,
                      asset_code: CODE,
                      amount: '50',
                    },
                  ],
                }),
            }),
          }),
        }),
      }),
    };

    const alerts = await sentinel.detectTrustlineAlerts(
      'GWALLET2BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      [clawbackProfile],
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0].alertType).toBe('CLAWBACK_DEBITED');
    expect(alerts[0].detail).toContain('50');
  });

  it('returns empty alerts array when no risk issuers are present', async () => {
    const sentinel = new IssuerFlagSentinelService();
    const standardProfile = decodeIssuerFlags(ISSUER, CODE, 0); // STANDARD — no risk
    const alerts = await sentinel.detectTrustlineAlerts('GWALLET3', [standardProfile]);
    expect(alerts).toHaveLength(0);
  });
});
