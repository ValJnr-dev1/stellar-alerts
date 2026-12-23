import * as crypto from 'crypto';
import * as net from 'net';
import { Prisma, WorkspaceRole } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { createLogger } from '../../lib/logger';
import {
  AuthenticationError,
  AuthorizationError,
  NotFoundError,
  ProviderError,
  ValidationError,
} from '../../lib/errors';
import { cryptoVault } from '../../utils/crypto-vault';
import { generateAccessToken } from '../../utils/jwt';
import { isPrivateIpv4, isPrivateIpv6 } from '../../utils/ssrf';
import { dataGovernanceService } from './data-governance.service';

const log = createLogger({ module: 'OidcSsoService' });

const OIDC_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const JWKS_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const ALLOWED_ALGS = new Set(['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512']);

const ROLE_PRECEDENCE: Record<WorkspaceRole, number> = {
  [WorkspaceRole.OWNER]: 5,
  [WorkspaceRole.ADMIN]: 4,
  [WorkspaceRole.FINANCE]: 3,
  [WorkspaceRole.MEMBER]: 2,
  [WorkspaceRole.VIEWER]: 1,
};

export type OidcProviderType = 'okta' | 'entra_id' | 'google_workspace' | 'oidc';

export interface OidcDiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
}

export interface JwkKey {
  kid?: string;
  kty: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
  [key: string]: unknown;
}

export interface JwksDocument {
  keys: JwkKey[];
}

export interface ConfigureSsoInput {
  providerType?: OidcProviderType;
  issuerUrl: string;
  clientId: string;
  clientSecret?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  jwksUri?: string;
  verifiedDomains: string[];
  groupRoleMapping?: Record<string, WorkspaceRole>;
  defaultRole?: WorkspaceRole;
  groupsClaimName?: string;
  isEnabled?: boolean;
  enforceSsoOnly?: boolean;
}

export interface VerifiedIdTokenClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  iat?: number;
  nbf?: number;
  nonce?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  [key: string]: unknown;
}

function base64UrlEncode(buffer: Buffer): string {
  return buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(input: string): Buffer {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padding = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padding), 'base64');
}

export function generatePkcePair(): { codeVerifier: string; codeChallenge: string; method: 'S256' } {
  const codeVerifier = base64UrlEncode(crypto.randomBytes(32));
  const codeChallenge = base64UrlEncode(crypto.createHash('sha256').update(codeVerifier).digest());
  return { codeVerifier, codeChallenge, method: 'S256' };
}

export function verifyPkceChallenge(codeVerifier: string, expectedChallenge: string): boolean {
  const computed = base64UrlEncode(crypto.createHash('sha256').update(codeVerifier).digest());
  const a = Buffer.from(computed);
  const b = Buffer.from(expectedChallenge);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function assertSafeOidcUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ValidationError(`Invalid OIDC URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new ValidationError(`OIDC URL must use HTTPS: ${rawUrl}`);
  }
  const hostname = parsed.hostname;
  if (net.isIPv4(hostname) && isPrivateIpv4(hostname)) {
    throw new ValidationError(`OIDC URL must not target a private IP address`);
  }
  if (net.isIPv6(hostname) && isPrivateIpv6(hostname)) {
    throw new ValidationError(`OIDC URL must not target a private IP address`);
  }
  return rawUrl.replace(/\/+$/, '');
}

function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/^@+/, '');
}

export function isEmailDomainAllowed(email: string, verifiedDomains: string[]): boolean {
  const parts = email.trim().toLowerCase().split('@');
  if (parts.length !== 2 || !parts[1]) return false;
  const emailDomain = parts[1];
  const allowed = verifiedDomains.map(normalizeDomain);
  return allowed.includes(emailDomain);
}

/**
 * Maps IdP group claims to the highest-precedence WorkspaceRole defined in groupRoleMapping.
 */
export function resolveRoleFromGroups(
  idpGroups: string[],
  groupRoleMapping: Record<string, WorkspaceRole>,
  defaultRole: WorkspaceRole = WorkspaceRole.MEMBER
): WorkspaceRole {
  let bestRole: WorkspaceRole | null = null;
  for (const group of idpGroups) {
    const mapped = groupRoleMapping[group];
    if (!mapped) continue;
    if (!bestRole || ROLE_PRECEDENCE[mapped] > ROLE_PRECEDENCE[bestRole]) {
      bestRole = mapped;
    }
  }
  return bestRole ?? defaultRole;
}

function nodeDigestForAlg(alg: string): string {
  switch (alg) {
    case 'RS256':
    case 'ES256':
      return 'RSA-SHA256';
    case 'RS384':
    case 'ES384':
      return 'RSA-SHA384';
    case 'RS512':
    case 'ES512':
      return 'RSA-SHA512';
    default:
      throw new AuthenticationError(`Unsupported ID token signing algorithm: ${alg}`);
  }
}

/**
 * Verifies an OIDC ID token's JWS signature against a JWKS document and validates
 * standard claims (iss, aud, exp, nbf, nonce).
 */
export function verifyIdTokenWithJwks(params: {
  idToken: string;
  jwks: JwksDocument;
  expectedIssuer: string;
  expectedAudience: string;
  expectedNonce: string;
  nowSeconds?: number;
  clockSkewSeconds?: number;
}): VerifiedIdTokenClaims {
  const segments = params.idToken.split('.');
  if (segments.length !== 3) {
    throw new AuthenticationError('Malformed ID token JWT format', 'INVALID_ID_TOKEN');
  }

  const [headerB64, payloadB64, signatureB64] = segments;

  let header: { alg?: string; kid?: string; typ?: string };
  let claims: VerifiedIdTokenClaims;
  try {
    header = JSON.parse(base64UrlDecode(headerB64).toString('utf8'));
    claims = JSON.parse(base64UrlDecode(payloadB64).toString('utf8'));
  } catch {
    throw new AuthenticationError('Unable to decode ID token header or payload', 'INVALID_ID_TOKEN');
  }

  if (!header.alg || header.alg === 'none' || !ALLOWED_ALGS.has(header.alg)) {
    throw new AuthenticationError(`Rejected ID token algorithm: ${header.alg ?? 'missing'}`, 'INVALID_ID_TOKEN_ALG');
  }

  const candidateKeys = params.jwks.keys.filter((k) => {
    if (header.kid && k.kid) return k.kid === header.kid;
    return k.use === undefined || k.use === 'sig';
  });

  if (candidateKeys.length === 0) {
    throw new AuthenticationError('No matching JWKS key found for ID token', 'JWKS_KEY_NOT_FOUND');
  }

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  const signature = base64UrlDecode(signatureB64);

  let verified = false;
  for (const jwk of candidateKeys) {
    try {
      const publicKey = crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: 'jwk' });
      const digestAlg = nodeDigestForAlg(header.alg);
      if (header.alg.startsWith('ES')) {
        const hashName = digestAlg.replace('RSA-', '');
        verified = crypto.verify(hashName, signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature);
      } else {
        verified = crypto.verify(digestAlg, signingInput, publicKey, signature);
      }
      if (verified) break;
    } catch {
      // Try next key candidate.
    }
  }

  if (!verified) {
    throw new AuthenticationError('ID token signature verification failed', 'INVALID_ID_TOKEN_SIGNATURE');
  }

  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const skew = params.clockSkewSeconds ?? 60;

  const normalizedIss = (claims.iss ?? '').replace(/\/+$/, '');
  const expectedIss = params.expectedIssuer.replace(/\/+$/, '');
  if (normalizedIss !== expectedIss) {
    throw new AuthenticationError('ID token issuer mismatch', 'INVALID_ID_TOKEN_ISSUER');
  }

  const audList = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audList.includes(params.expectedAudience)) {
    throw new AuthenticationError('ID token audience mismatch', 'INVALID_ID_TOKEN_AUDIENCE');
  }

  if (typeof claims.exp !== 'number' || claims.exp + skew < now) {
    throw new AuthenticationError('ID token has expired', 'ID_TOKEN_EXPIRED');
  }

  if (typeof claims.nbf === 'number' && claims.nbf - skew > now) {
    throw new AuthenticationError('ID token is not yet valid', 'ID_TOKEN_NOT_YET_VALID');
  }

  if (!claims.nonce || claims.nonce !== params.expectedNonce) {
    throw new AuthenticationError('ID token nonce mismatch', 'INVALID_ID_TOKEN_NONCE');
  }

  return claims;
}

export class OidcSsoService {
  private async assertWorkspaceOwner(workspaceId: string, userId: string): Promise<void> {
    const member = await prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
    });
    if (!member || member.role !== WorkspaceRole.OWNER) {
      throw new AuthorizationError('Only workspace Owners can manage SSO configuration');
    }
  }

  /**
   * Fetches the OpenID Connect discovery document (`/.well-known/openid-configuration`).
   */
  async discoverProvider(issuerUrl: string): Promise<OidcDiscoveryDocument> {
    const safeIssuer = assertSafeOidcUrl(issuerUrl);
    const discoveryUrl = `${safeIssuer}/.well-known/openid-configuration`;

    const response = await fetch(discoveryUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new ProviderError(`OIDC discovery failed with HTTP ${response.status}`, 'OIDC_DISCOVERY_FAILED');
    }

    const doc = (await response.json()) as OidcDiscoveryDocument;
    if (!doc.issuer || !doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
      throw new ProviderError('OIDC discovery document is missing required endpoints', 'OIDC_DISCOVERY_INVALID');
    }
    return doc;
  }

  /**
   * Fetches and caches a workspace's JWKS keys.
   */
  async getJwks(workspaceId: string, forceRefresh = false): Promise<JwksDocument> {
    const config = await prisma.workspaceSsoConfig.findUnique({ where: { workspaceId } });
    if (!config || !config.jwksUri) {
      throw new NotFoundError('Workspace OIDC JWKS URI is not configured');
    }

    const isFresh =
      !forceRefresh &&
      config.cachedJwks &&
      config.jwksCachedAt &&
      Date.now() - config.jwksCachedAt.getTime() < JWKS_CACHE_TTL_MS;

    if (isFresh) {
      return config.cachedJwks as unknown as JwksDocument;
    }

    assertSafeOidcUrl(config.jwksUri);
    const response = await fetch(config.jwksUri, {
      method: 'GET',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new ProviderError(`Failed to fetch JWKS: HTTP ${response.status}`, 'JWKS_FETCH_FAILED');
    }

    const jwks = (await response.json()) as JwksDocument;
    if (!Array.isArray(jwks.keys)) {
      throw new ProviderError('Invalid JWKS document format', 'JWKS_INVALID');
    }

    await prisma.workspaceSsoConfig.update({
      where: { workspaceId },
      data: {
        cachedJwks: jwks as unknown as Prisma.InputJsonValue,
        jwksCachedAt: new Date(),
      },
    });

    return jwks;
  }

  /**
   * Configures or updates OIDC SSO settings for a workspace (Owner only).
   * Encrypts clientSecret using CryptoVault (AES-256-GCM).
   */
  async configureSso(workspaceId: string, actorUserId: string, input: ConfigureSsoInput) {
    await this.assertWorkspaceOwner(workspaceId, actorUserId);

    const safeIssuer = assertSafeOidcUrl(input.issuerUrl);
    const normalizedDomains = Array.from(new Set(input.verifiedDomains.map(normalizeDomain).filter(Boolean)));
    if (normalizedDomains.length === 0) {
      throw new ValidationError('At least one verified email domain is required');
    }

    let authorizationEndpoint = input.authorizationEndpoint
      ? assertSafeOidcUrl(input.authorizationEndpoint)
      : undefined;
    let tokenEndpoint = input.tokenEndpoint ? assertSafeOidcUrl(input.tokenEndpoint) : undefined;
    let jwksUri = input.jwksUri ? assertSafeOidcUrl(input.jwksUri) : undefined;
    let discoveryCachedAt: Date | undefined;

    if (!authorizationEndpoint || !tokenEndpoint || !jwksUri) {
      try {
        const discovered = await this.discoverProvider(safeIssuer);
        authorizationEndpoint = authorizationEndpoint ?? assertSafeOidcUrl(discovered.authorization_endpoint);
        tokenEndpoint = tokenEndpoint ?? assertSafeOidcUrl(discovered.token_endpoint);
        jwksUri = jwksUri ?? assertSafeOidcUrl(discovered.jwks_uri);
        discoveryCachedAt = new Date();
      } catch (err) {
        log.warn({ err, workspaceId, issuerUrl: safeIssuer }, 'OIDC discovery skipped during configuration');
      }
    }

    const encryptedClientSecret = input.clientSecret ? cryptoVault.encrypt(input.clientSecret) : undefined;
    const enforceSsoOnly = input.enforceSsoOnly ?? false;

    const [config] = await prisma.$transaction([
      prisma.workspaceSsoConfig.upsert({
        where: { workspaceId },
        create: {
          workspaceId,
          providerType: input.providerType ?? 'oidc',
          issuerUrl: safeIssuer,
          clientId: input.clientId,
          encryptedClientSecret: encryptedClientSecret ?? null,
          authorizationEndpoint: authorizationEndpoint ?? null,
          tokenEndpoint: tokenEndpoint ?? null,
          jwksUri: jwksUri ?? null,
          verifiedDomains: normalizedDomains,
          groupRoleMapping: (input.groupRoleMapping ?? {}) as Prisma.InputJsonValue,
          defaultRole: input.defaultRole ?? WorkspaceRole.MEMBER,
          groupsClaimName: input.groupsClaimName ?? 'groups',
          isEnabled: input.isEnabled ?? true,
          enforceSsoOnly,
          discoveryCachedAt: discoveryCachedAt ?? null,
        },
        update: {
          providerType: input.providerType ?? undefined,
          issuerUrl: safeIssuer,
          clientId: input.clientId,
          ...(encryptedClientSecret !== undefined ? { encryptedClientSecret } : {}),
          ...(authorizationEndpoint !== undefined ? { authorizationEndpoint } : {}),
          ...(tokenEndpoint !== undefined ? { tokenEndpoint } : {}),
          ...(jwksUri !== undefined ? { jwksUri } : {}),
          verifiedDomains: normalizedDomains,
          groupRoleMapping: (input.groupRoleMapping ?? {}) as Prisma.InputJsonValue,
          defaultRole: input.defaultRole ?? undefined,
          groupsClaimName: input.groupsClaimName ?? undefined,
          isEnabled: input.isEnabled ?? undefined,
          enforceSsoOnly,
          ...(discoveryCachedAt ? { discoveryCachedAt } : {}),
        },
      }),
      prisma.workspace.update({
        where: { id: workspaceId },
        data: { enforceSsoOnly },
      }),
    ]);

    await dataGovernanceService.appendAuditLog({
      workspaceId,
      actorUserId,
      action: 'sso_config_updated',
      subjectType: 'workspace_sso_config',
      subjectId: config.id,
      metadata: {
        providerType: config.providerType,
        issuerUrl: config.issuerUrl,
        verifiedDomains: config.verifiedDomains,
        enforceSsoOnly: config.enforceSsoOnly,
      },
    });

    return {
      id: config.id,
      workspaceId: config.workspaceId,
      providerType: config.providerType,
      issuerUrl: config.issuerUrl,
      clientId: config.clientId,
      hasClientSecret: Boolean(config.encryptedClientSecret),
      authorizationEndpoint: config.authorizationEndpoint,
      tokenEndpoint: config.tokenEndpoint,
      jwksUri: config.jwksUri,
      verifiedDomains: config.verifiedDomains,
      groupRoleMapping: config.groupRoleMapping,
      defaultRole: config.defaultRole,
      groupsClaimName: config.groupsClaimName,
      isEnabled: config.isEnabled,
      enforceSsoOnly: config.enforceSsoOnly,
    };
  }

  /**
   * Discovers the workspace SSO configuration for a corporate email address via verified domain match.
   */
  async discoverByEmail(email: string) {
    const parts = email.trim().toLowerCase().split('@');
    if (parts.length !== 2 || !parts[1]) {
      throw new ValidationError('Invalid email address');
    }
    const domain = parts[1];

    const config = await prisma.workspaceSsoConfig.findFirst({
      where: {
        isEnabled: true,
        verifiedDomains: { has: domain },
      },
      include: { workspace: { select: { id: true, name: true, slug: true, enforceSsoOnly: true } } },
    });

    if (!config) return null;

    return {
      workspaceId: config.workspaceId,
      workspaceSlug: config.workspace.slug,
      workspaceName: config.workspace.name,
      providerType: config.providerType,
      issuerUrl: config.issuerUrl,
      enforceSsoOnly: config.enforceSsoOnly,
    };
  }

  /**
   * Toggles the 'Enforce SSO Only' workspace policy (blocks password logins for non-Owners).
   */
  async setEnforceSsoOnly(workspaceId: string, actorUserId: string, enforceSsoOnly: boolean) {
    await this.assertWorkspaceOwner(workspaceId, actorUserId);

    const config = await prisma.workspaceSsoConfig.findUnique({ where: { workspaceId } });
    if (!config) {
      throw new NotFoundError('Workspace SSO configuration not found');
    }

    await prisma.$transaction([
      prisma.workspaceSsoConfig.update({
        where: { workspaceId },
        data: { enforceSsoOnly },
      }),
      prisma.workspace.update({
        where: { id: workspaceId },
        data: { enforceSsoOnly },
      }),
    ]);

    return { workspaceId, enforceSsoOnly };
  }

  /**
   * Enforces SSO-only login policy: blocks password logins for non-Owner members
   * of any workspace where `enforceSsoOnly` is enabled.
   */
  async assertPasswordLoginAllowed(email: string, workspaceId?: string): Promise<void> {
    const user = await prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
      include: {
        workspaceMemberships: {
          where: workspaceId ? { workspaceId } : undefined,
          include: { workspace: { select: { id: true, slug: true, enforceSsoOnly: true } } },
        },
      },
    });
    if (!user) return;

    const blocked = user.workspaceMemberships.find(
      (membership) => membership.workspace.enforceSsoOnly && membership.role !== WorkspaceRole.OWNER
    );

    if (blocked) {
      throw new AuthorizationError(
        `Workspace "${blocked.workspace.slug}" enforces SSO-only login for non-Owner members`,
        'SSO_REQUIRED'
      );
    }
  }

  /**
   * Initiates an OIDC Authorization Code + PKCE (S256) login flow.
   */
  async initiateLogin(params: {
    workspaceId: string;
    redirectUri: string;
    expectedEmail?: string;
    scopes?: string[];
  }) {
    const config = await prisma.workspaceSsoConfig.findUnique({ where: { workspaceId: params.workspaceId } });
    if (!config || !config.isEnabled) {
      throw new NotFoundError('SSO is not enabled for this workspace');
    }
    if (!config.authorizationEndpoint) {
      throw new ValidationError('OIDC authorization_endpoint is not configured');
    }

    if (params.expectedEmail && !isEmailDomainAllowed(params.expectedEmail, config.verifiedDomains)) {
      throw new AuthorizationError('Email domain is not verified for this workspace SSO provider', 'DOMAIN_MISMATCH');
    }

    const { codeVerifier, codeChallenge, method } = generatePkcePair();
    const state = base64UrlEncode(crypto.randomBytes(24));
    const nonce = base64UrlEncode(crypto.randomBytes(24));
    const expiresAt = new Date(Date.now() + OIDC_STATE_TTL_MS);

    await prisma.oidcAuthState.create({
      data: {
        workspaceId: config.workspaceId,
        state,
        nonce,
        codeVerifier,
        redirectUri: params.redirectUri,
        expectedEmail: params.expectedEmail?.trim().toLowerCase() ?? null,
        expiresAt,
      },
    });

    const authUrl = new URL(config.authorizationEndpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', config.clientId);
    authUrl.searchParams.set('redirect_uri', params.redirectUri);
    authUrl.searchParams.set('scope', (params.scopes ?? ['openid', 'email', 'profile', 'groups']).join(' '));
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', method);

    return {
      authorizationUrl: authUrl.toString(),
      state,
      expiresAt,
    };
  }

  /**
   * Handles the OIDC callback: validates state/PKCE/nonce, exchanges the code (or verifies
   * a directly supplied id_token), verifies JWKS signature, checks email domain, and JIT
   * provisions/updates the workspace membership with IdP group-to-role mapping.
   */
  async handleCallback(params: {
    workspaceId: string;
    state: string;
    code?: string;
    idToken?: string;
  }) {
    const authState = await prisma.oidcAuthState.findUnique({
      where: { state: params.state },
    });

    if (!authState || authState.workspaceId !== params.workspaceId) {
      throw new AuthenticationError('Invalid OIDC state parameter', 'INVALID_OIDC_STATE');
    }
    if (authState.consumed) {
      throw new AuthenticationError('OIDC state has already been consumed', 'OIDC_STATE_REPLAYED');
    }
    if (authState.expiresAt.getTime() < Date.now()) {
      throw new AuthenticationError('OIDC state has expired', 'OIDC_STATE_EXPIRED');
    }

    // Mark state consumed atomically to prevent replay attacks.
    const consumedUpdate = await prisma.oidcAuthState.updateMany({
      where: { id: authState.id, consumed: false },
      data: { consumed: true, consumedAt: new Date() },
    });
    if (consumedUpdate.count === 0) {
      throw new AuthenticationError('OIDC state has already been consumed', 'OIDC_STATE_REPLAYED');
    }

    const config = await prisma.workspaceSsoConfig.findUnique({
      where: { workspaceId: params.workspaceId },
    });
    if (!config || !config.isEnabled) {
      throw new NotFoundError('SSO is not enabled for this workspace');
    }

    let rawIdToken = params.idToken;
    if (!rawIdToken) {
      if (!params.code) {
        throw new ValidationError('Authorization code is required');
      }
      if (!config.tokenEndpoint) {
        throw new ValidationError('OIDC token_endpoint is not configured');
      }

      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: params.code,
        redirect_uri: authState.redirectUri,
        client_id: config.clientId,
        code_verifier: authState.codeVerifier,
      });

      if (config.encryptedClientSecret) {
        body.set('client_secret', cryptoVault.decrypt(config.encryptedClientSecret));
      }

      const tokenResponse = await fetch(config.tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(10_000),
      });

      if (!tokenResponse.ok) {
        throw new ProviderError(`OIDC token exchange failed: HTTP ${tokenResponse.status}`, 'OIDC_TOKEN_EXCHANGE_FAILED');
      }

      const tokenJson = (await tokenResponse.json()) as { id_token?: string };
      if (!tokenJson.id_token) {
        throw new AuthenticationError('OIDC token response did not include an id_token', 'MISSING_ID_TOKEN');
      }
      rawIdToken = tokenJson.id_token;
    }

    let jwks = await this.getJwks(config.workspaceId, false);
    let claims: VerifiedIdTokenClaims;
    try {
      claims = verifyIdTokenWithJwks({
        idToken: rawIdToken,
        jwks,
        expectedIssuer: config.issuerUrl,
        expectedAudience: config.clientId,
        expectedNonce: authState.nonce,
      });
    } catch (err) {
      if (err instanceof AuthenticationError && err.code === 'JWKS_KEY_NOT_FOUND') {
        jwks = await this.getJwks(config.workspaceId, true);
        claims = verifyIdTokenWithJwks({
          idToken: rawIdToken,
          jwks,
          expectedIssuer: config.issuerUrl,
          expectedAudience: config.clientId,
          expectedNonce: authState.nonce,
        });
      } else {
        throw err;
      }
    }

    const email = (claims.email ?? '').trim().toLowerCase();
    if (!email) {
      throw new AuthenticationError('ID token is missing email claim', 'MISSING_EMAIL_CLAIM');
    }
    if (!isEmailDomainAllowed(email, config.verifiedDomains)) {
      throw new AuthorizationError(
        `Email domain for ${email} is not permitted for this workspace`,
        'DOMAIN_MISMATCH'
      );
    }

    const groupsRaw = claims[config.groupsClaimName];
    const idpGroups = Array.isArray(groupsRaw) ? groupsRaw.map((g) => String(g)) : [];
    const mapping = (config.groupRoleMapping ?? {}) as Record<string, WorkspaceRole>;
    const resolvedRole = resolveRoleFromGroups(idpGroups, mapping, config.defaultRole);

    // Just-in-Time (JIT) provision user and workspace membership.
    const user = await prisma.user.upsert({
      where: { email },
      create: { email },
      update: {},
    });

    const existingMembership = await prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: config.workspaceId, userId: user.id } },
    });

    // Never downgrade an existing workspace OWNER automatically via group sync.
    const effectiveRole =
      existingMembership?.role === WorkspaceRole.OWNER ? WorkspaceRole.OWNER : resolvedRole;

    const membership = await prisma.workspaceMember.upsert({
      where: { workspaceId_userId: { workspaceId: config.workspaceId, userId: user.id } },
      create: {
        workspaceId: config.workspaceId,
        userId: user.id,
        role: effectiveRole,
        provisionedBy: 'sso_jit',
        idpGroups,
        externalSub: claims.sub,
      },
      update: {
        role: effectiveRole,
        idpGroups,
        externalSub: claims.sub,
      },
    });

    if (!existingMembership) {
      await dataGovernanceService.appendAuditLog({
        workspaceId: config.workspaceId,
        actorUserId: user.id,
        action: 'sso_jit_provisioned',
        subjectType: 'workspace_member',
        subjectId: membership.id,
        metadata: { email, role: effectiveRole, idpGroups, sub: claims.sub },
      });
    }

    const accessToken = generateAccessToken({ id: user.id, email: user.email });

    return {
      accessToken,
      user: { id: user.id, email: user.email },
      membership: {
        id: membership.id,
        workspaceId: membership.workspaceId,
        role: membership.role,
        provisionedBy: membership.provisionedBy,
        idpGroups: membership.idpGroups,
      },
      jitProvisioned: !existingMembership,
    };
  }
}

export const oidcSsoService = new OidcSsoService();
