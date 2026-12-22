import { describe, it, expect } from 'vitest';
import {
  mintWorkspaceMacaroon,
  attenuateMacaroon,
  WorkspaceMacaroonVerifier,
  resolveWorkspaceContext,
} from '../workspace-macaroon.service';
import { AuthenticationError, AuthorizationError } from '../../../lib/errors';

describe('WorkspaceMacaroonVerifier & offline attenuation (#1103)', () => {
  const rootSecret = 'super-secret-macaroon-root-key-32bytes';
  const verifier = new WorkspaceMacaroonVerifier(rootSecret);

  it('supports offline caveat attenuation and populates request.workspaceContext', () => {
    const rootToken = mintWorkspaceMacaroon({
      rootSecret,
      identifier: 'tok-1',
      initialCaveats: [{ type: 'workspace_id', value: 'ws-123' }],
    });

    const attenuated = attenuateMacaroon(
      attenuateMacaroon(rootToken, { type: 'ops', value: 'read' }),
      { type: 'wallet_id', value: ['wal-1'] }
    );
    const bounded = attenuateMacaroon(attenuated, {
      type: 'expires',
      value: 2_000_000_000,
    });

    const req: { method: string; workspaceId: string; walletId: string; workspaceContext?: any } = {
      method: 'GET',
      workspaceId: 'ws-123',
      walletId: 'wal-1',
    };

    const ctx = resolveWorkspaceContext(verifier, bounded, req);
    expect(ctx.workspaceId).toBe('ws-123');
    expect(ctx.ops).toBe('read');
    expect(ctx.allowedWalletIds).toEqual(['wal-1']);
    expect(req.workspaceContext).toEqual(ctx);
  });

  it('rejects tampered caveat chains or removed caveats', () => {
    const token = mintWorkspaceMacaroon({
      rootSecret,
      identifier: 'tok-2',
      initialCaveats: [
        { type: 'workspace_id', value: 'ws-123' },
        { type: 'ops', value: 'read' },
      ],
    });

    const decoded = JSON.parse(Buffer.from(token.slice(5), 'base64url').toString('utf8'));
    // Attempt to drop the ops = read caveat while keeping the signature
    const tampered = `MCR1.${Buffer.from(
      JSON.stringify({ ...decoded, caveats: [decoded.caveats[0]] }),
      'utf8'
    ).toString('base64url')}`;

    expect(() => verifier.verify(tampered, { method: 'POST' })).toThrowError(AuthenticationError);
  });

  it('enforces ops = read, wallet_id subset, and expires caveats', () => {
    const readToken = mintWorkspaceMacaroon({
      rootSecret,
      identifier: 'tok-3',
      initialCaveats: [
        { type: 'workspace_id', value: 'ws-123' },
        { type: 'ops', value: 'read' },
        { type: 'wallet_id', value: ['wal-allowed'] },
        { type: 'expires', value: 1_700_000_000 },
      ],
    });

    expect(() =>
      verifier.verify(readToken, {
        method: 'POST',
        walletId: 'wal-allowed',
        nowSeconds: 1_600_000_000,
      })
    ).toThrowError(AuthorizationError);

    expect(() =>
      verifier.verify(readToken, {
        method: 'GET',
        walletId: 'wal-other',
        nowSeconds: 1_600_000_000,
      })
    ).toThrowError(AuthorizationError);

    expect(() =>
      verifier.verify(readToken, {
        method: 'GET',
        walletId: 'wal-allowed',
        nowSeconds: 1_700_000_001,
      })
    ).toThrowError(AuthenticationError);
  });
});
