import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Keypair } from 'stellar-sdk';

vi.mock('../../lib/redis', () => ({
  redisCache: { get: vi.fn().mockResolvedValue(null), set: vi.fn() },
}));

const { ssrfSafeFetch } = vi.hoisted(() => ({ ssrfSafeFetch: vi.fn() }));
vi.mock('../../utils/ssrf', async () => {
  const actual = await vi.importActual<typeof import('../../utils/ssrf')>('../../utils/ssrf');
  return { ...actual, ssrfSafeFetch };
});

import {
  FederationResolutionError,
  parseFederationAddress,
  resolveFederationAddress,
} from './federation-resolver.service';

const ACCOUNT_ID = Keypair.random().publicKey();

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => body,
  } as unknown as Response;
}

describe('parseFederationAddress', () => {
  it('parses a valid name*domain address', () => {
    expect(parseFederationAddress('alice*example.com')).toEqual({ name: 'alice', domain: 'example.com' });
  });

  it('rejects addresses without exactly one "*"', () => {
    expect(parseFederationAddress('alice')).toBeNull();
    expect(parseFederationAddress('a*b*c')).toBeNull();
    expect(parseFederationAddress('')).toBeNull();
  });
});

describe('resolveFederationAddress', () => {
  beforeEach(() => vi.clearAllMocks());

  it('resolves a federation address to its account_id via the declared FEDERATION_SERVER', async () => {
    ssrfSafeFetch
      .mockResolvedValueOnce(jsonResponse(`FEDERATION_SERVER = "https://example.com/federation"`))
      .mockResolvedValueOnce(jsonResponse({ account_id: ACCOUNT_ID }));

    const result = await resolveFederationAddress('alice*example.com');
    expect(result.accountId).toBe(ACCOUNT_ID);
    expect(ssrfSafeFetch).toHaveBeenCalledTimes(2);
  });

  it('rejects a domain with no FEDERATION_SERVER declared', async () => {
    ssrfSafeFetch.mockResolvedValueOnce(jsonResponse(`OTHER_KEY = "value"`));
    await expect(resolveFederationAddress('alice*example.com')).rejects.toThrow(FederationResolutionError);
  });

  it('rejects a non-HTTPS FEDERATION_SERVER', async () => {
    ssrfSafeFetch.mockResolvedValueOnce(jsonResponse(`FEDERATION_SERVER = "http://example.com/federation"`));
    await expect(resolveFederationAddress('alice*example.com')).rejects.toThrow(/must be HTTPS/);
  });

  it('rejects a federation server response with an invalid account_id', async () => {
    ssrfSafeFetch
      .mockResolvedValueOnce(jsonResponse(`FEDERATION_SERVER = "https://example.com/federation"`))
      .mockResolvedValueOnce(jsonResponse({ account_id: 'not-a-real-key' }));
    await expect(resolveFederationAddress('alice*example.com')).rejects.toThrow(/invalid account_id/);
  });

  it('propagates SSRF blocking as a FederationResolutionError', async () => {
    const { SsrfValidationError } = await import('../../utils/ssrf');
    ssrfSafeFetch.mockRejectedValueOnce(new SsrfValidationError('blocked', 'https://169.254.169.254/'));
    await expect(resolveFederationAddress('alice*example.com')).rejects.toThrow(/Blocked unsafe/);
  });

  it('rejects a malformed address before any network call', async () => {
    await expect(resolveFederationAddress('not-a-federation-address')).rejects.toThrow(FederationResolutionError);
    expect(ssrfSafeFetch).not.toHaveBeenCalled();
  });
});
