import crypto from 'crypto';
import {
  MacaroonCaveat,
  parseCaveat,
  serializeCaveat,
} from '../../../../../packages/shared/src/schemas/macaroon-caveats';
import { AuthorizationError, AuthenticationError } from '../../lib/errors';

export interface WorkspaceMacaroonPayload {
  id: string;
  caveats: string[];
  sig: string;
}

export interface WorkspaceContext {
  workspaceId: string;
  allowedExperiences?: string[];
  allowedWalletIds?: string[];
  ops: 'read' | 'write';
  expiresAt?: number;
}

function hmacSha256(key: string | Buffer, data: string): string {
  return crypto.createHmac('sha256', key).update(data).digest('hex');
}

/**
 * Mint a root workspace macaroon token (`MCR1.<base64url>`).
 */
export function mintWorkspaceMacaroon(params: {
  rootSecret: string;
  identifier: string;
  initialCaveats?: MacaroonCaveat[];
}): string {
  let sig = hmacSha256(params.rootSecret, params.identifier);
  const caveats: string[] = [];

  for (const caveat of params.initialCaveats ?? []) {
    const serialized = serializeCaveat(caveat);
    sig = hmacSha256(sig, serialized);
    caveats.push(serialized);
  }

  const payload: WorkspaceMacaroonPayload = {
    id: params.identifier,
    caveats,
    sig,
  };

  return `MCR1.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
}

/**
 * Attenuate an existing `MCR1.*` token offline by appending a first-party caveat.
 */
export function attenuateMacaroon(token: string, caveat: MacaroonCaveat): string {
  if (!token.startsWith('MCR1.')) {
    throw new AuthenticationError('Invalid macaroon token prefix.', 'INVALID_MACAROON');
  }

  const decoded = JSON.parse(
    Buffer.from(token.slice(5), 'base64url').toString('utf8')
  ) as WorkspaceMacaroonPayload;

  const serialized = serializeCaveat(caveat);
  const nextSig = hmacSha256(decoded.sig, serialized);

  const nextPayload: WorkspaceMacaroonPayload = {
    id: decoded.id,
    caveats: [...decoded.caveats, serialized],
    sig: nextSig,
  };

  return `MCR1.${Buffer.from(JSON.stringify(nextPayload), 'utf8').toString('base64url')}`;
}

export class WorkspaceMacaroonVerifier {
  constructor(private readonly rootSecret: string) {}

  verify(
    token: string,
    requestContext: {
      method: string;
      workspaceId?: string;
      walletId?: string;
      experience?: string;
      nowSeconds?: number;
    }
  ): WorkspaceContext {
    if (!token.startsWith('MCR1.')) {
      throw new AuthenticationError('Invalid macaroon token format.', 'INVALID_MACAROON');
    }

    let payload: WorkspaceMacaroonPayload;
    try {
      payload = JSON.parse(
        Buffer.from(token.slice(5), 'base64url').toString('utf8')
      ) as WorkspaceMacaroonPayload;
    } catch {
      throw new AuthenticationError('Malformed macaroon payload.', 'INVALID_MACAROON');
    }

    let expectedSig = hmacSha256(this.rootSecret, payload.id);
    for (const rawCaveat of payload.caveats) {
      expectedSig = hmacSha256(expectedSig, rawCaveat);
    }

    const sigBuf = Buffer.from(payload.sig, 'utf8');
    const expBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      throw new AuthenticationError('Macaroon signature verification failed.', 'TAMPERED_MACAROON');
    }

    const now = requestContext.nowSeconds ?? Math.floor(Date.now() / 1000);
    let resolvedWorkspaceId: string | undefined;
    let ops: 'read' | 'write' = 'write';
    let allowedWalletIds: string[] | undefined;
    let allowedExperiences: string[] | undefined;
    let expiresAt: number | undefined;

    for (const rawCaveat of payload.caveats) {
      const caveat = parseCaveat(rawCaveat);
      switch (caveat.type) {
        case 'workspace_id':
          if (resolvedWorkspaceId && resolvedWorkspaceId !== caveat.value) {
            throw new AuthorizationError('Conflicting workspace_id caveats.', 'CAVEAT_MISMATCH');
          }
          resolvedWorkspaceId = caveat.value;
          break;
        case 'expires':
          if (now >= caveat.value) {
            throw new AuthenticationError('Macaroon token has expired.', 'MACAROON_EXPIRED');
          }
          expiresAt = expiresAt === undefined ? caveat.value : Math.min(expiresAt, caveat.value);
          break;
        case 'ops':
          if (caveat.value === 'read') {
            ops = 'read';
          }
          break;
        case 'wallet_id':
          allowedWalletIds = allowedWalletIds
            ? allowedWalletIds.filter((id) => caveat.value.includes(id))
            : caveat.value;
          break;
        case 'experiences':
          allowedExperiences = allowedExperiences
            ? allowedExperiences.filter((exp) => caveat.value.includes(exp))
            : caveat.value;
          break;
      }
    }

    if (!resolvedWorkspaceId) {
      throw new AuthorizationError('Macaroon must bind a workspace_id caveat.', 'WORKSPACE_REQUIRED');
    }

    if (requestContext.workspaceId && requestContext.workspaceId !== resolvedWorkspaceId) {
      throw new AuthorizationError('Macaroon workspace_id mismatch.', 'WORKSPACE_FORBIDDEN');
    }

    const upperMethod = requestContext.method.toUpperCase();
    if (ops === 'read' && !['GET', 'HEAD', 'OPTIONS'].includes(upperMethod)) {
      throw new AuthorizationError('Read-only macaroon cannot perform write operations.', 'READ_ONLY_MACAROON');
    }

    if (
      requestContext.walletId &&
      allowedWalletIds &&
      !allowedWalletIds.includes(requestContext.walletId)
    ) {
      throw new AuthorizationError('Wallet not permitted by macaroon caveat.', 'WALLET_FORBIDDEN');
    }

    if (
      requestContext.experience &&
      allowedExperiences &&
      !allowedExperiences.includes(requestContext.experience)
    ) {
      throw new AuthorizationError('Experience not permitted by macaroon caveat.', 'EXPERIENCE_FORBIDDEN');
    }

    return {
      workspaceId: resolvedWorkspaceId,
      allowedExperiences,
      allowedWalletIds,
      ops,
      expiresAt,
    };
  }
}

export function resolveWorkspaceContext(
  verifier: WorkspaceMacaroonVerifier,
  token: string,
  request: {
    method: string;
    workspaceId?: string;
    walletId?: string;
    experience?: string;
    workspaceContext?: WorkspaceContext;
  }
): WorkspaceContext {
  const ctx = verifier.verify(token, request);
  request.workspaceContext = ctx;
  return ctx;
}
