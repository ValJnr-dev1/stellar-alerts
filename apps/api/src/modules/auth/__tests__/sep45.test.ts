import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Keypair, StrKey } from 'stellar-sdk';
import { Sep45Service, Sep45NonceStore, Sep45RpcVerifier } from '../sep45.service';
import { AuthenticationError, ValidationError } from '../../../lib/errors';

const mockUsers = new Map<string, any>();
const mockWorkspaces = new Map<string, any>();

vi.mock('../../../lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async ({ where }: any) => mockUsers.get(where.email) ?? null),
      create: vi.fn(async ({ data }: any) => {
        const user = { id: `u-${mockUsers.size + 1}`, email: data.email };
        mockUsers.set(data.email, user);
        const ws = { id: `ws-${mockWorkspaces.size + 1}`, ownerId: user.id, ...data.workspaces.create };
        mockWorkspaces.set(user.id, ws);
        return user;
      }),
    },
    workspace: {
      findFirst: vi.fn(async ({ where }: any) => mockWorkspaces.get(where.ownerId) ?? null),
    },
  },
}));

describe('SEP-0045 Soroban Contract Auth (#1104)', () => {
  const contractId = StrKey.encodeContract(Buffer.alloc(32, 9));
  let storeMap: Map<string, string>;
  let nonceStore: Sep45NonceStore;
  let rpcVerifier: Sep45RpcVerifier;
  let service: Sep45Service;
  let latestLedger = 1000;

  beforeEach(() => {
    mockUsers.clear();
    mockWorkspaces.clear();
    storeMap = new Map();
    latestLedger = 1000;

    nonceStore = {
      async set(key, value) {
        storeMap.set(key, value);
      },
      async consume(key) {
        const v = storeMap.get(key) ?? null;
        storeMap.delete(key);
        return v;
      },
    };

    rpcVerifier = {
      getLatestLedgerSequence: vi.fn(async () => latestLedger),
      simulateCheckAuth: vi.fn(async () => ({ ok: true })),
    };

    service = new Sep45Service(
      nonceStore,
      rpcVerifier,
      'alerts.example.org',
      'auth.alerts.example.org'
    );
  });

  it('rejects non-contract G... addresses with ValidationError', async () => {
    const gAddr = Keypair.random().publicKey();
    await expect(service.createChallenge(gAddr)).rejects.toThrowError(ValidationError);
  });

  it('issues domain-bound challenge, verifies via __check_auth, provisions Personal workspace, and blocks replay', async () => {
    const challenge = await service.createChallenge(contractId);

    expect(challenge.contractAccount).toBe(contractId);
    expect(challenge.homeDomain).toBe('alerts.example.org');
    expect(challenge.webAuthDomain).toBe('auth.alerts.example.org');
    expect(challenge.expirationLedger).toBe(1060);

    const tokenRes = await service.verifyAndIssueToken({
      contractAccount: contractId,
      nonce: challenge.nonce,
      signedAuthorizationEntryXdr: 'AAAAAgAAAAA-signed-entry',
    });

    expect(tokenRes.accessToken).toBeTruthy();
    expect(tokenRes.user.contractAccount).toBe(contractId);
    expect(tokenRes.user.workspaceId).toBeTruthy();

    // Replay with the same nonce must be rejected atomically
    await expect(
      service.verifyAndIssueToken({
        contractAccount: contractId,
        nonce: challenge.nonce,
        signedAuthorizationEntryXdr: 'AAAAAgAAAAA-signed-entry',
      })
    ).rejects.toThrowError(AuthenticationError);
  });

  it('rejects when __check_auth simulation fails', async () => {
    const challenge = await service.createChallenge(contractId);
    vi.mocked(rpcVerifier.simulateCheckAuth).mockResolvedValueOnce({
      ok: false,
      error: 'HostError: Invalid signer',
    });

    await expect(
      service.verifyAndIssueToken({
        contractAccount: contractId,
        nonce: challenge.nonce,
        signedAuthorizationEntryXdr: 'AAAAAgAAAAA-bad-sig',
      })
    ).rejects.toThrowError(/Invalid signer/);
  });
});
