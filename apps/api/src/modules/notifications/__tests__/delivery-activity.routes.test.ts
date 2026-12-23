import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../../lib/errors';

const mockPrisma = vi.hoisted(() => ({
  notificationDelivery: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
  },
  deadLetter: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
  },
  deadLetterAudit: {
    create: vi.fn(),
  },
  notificationDeliveryAttempt: {
    findFirst: vi.fn(),
  },
  workspaceMember: {
    findFirst: vi.fn(),
  },
  user: {
    findUnique: vi.fn(),
  },
}));

const mockRedis = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  del: vi.fn(),
  eval: vi.fn(),
}));

const mockProcessAlertDispatch = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockAlreadyDelivered = vi.hoisted(() => vi.fn().mockResolvedValue(false));
const mockReplayInWorkspace = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    success: true,
    message: 'Replayed; provider acknowledged the delivery',
  }),
);
const mockVerifyToken = vi.hoisted(() => vi.fn());

vi.mock('../../../lib/prisma', () => ({ prisma: mockPrisma }));
vi.mock('../../../lib/redis', () => ({ redis: mockRedis }));
vi.mock('../../../lib/tokenBlocklist', () => ({ isTokenRevoked: vi.fn().mockResolvedValue(false) }));
vi.mock('../../../lib/session-manager', () => ({ isFamilyRevoked: vi.fn().mockResolvedValue(false) }));
vi.mock('../../../utils/jwt', () => ({ verifyToken: mockVerifyToken }));
vi.mock('../../../lib/queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/queue')>();
  return {
    ...actual,
    processAlertDispatch: mockProcessAlertDispatch,
  };
});
vi.mock('../../../lib/delivery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/delivery')>();
  return {
    ...actual,
    alreadyDelivered: mockAlreadyDelivered,
  };
});
vi.mock('../../dead-letters/dead-letters.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../dead-letters/dead-letters.service')>();
  return {
    ...actual,
    deadLettersService: {
      ...actual.deadLettersService,
      replayInWorkspace: mockReplayInWorkspace,
    },
  };
});

import { notificationsRoutes } from '../notifications.routes';

const WS_A = 'ws_alpha';
const WS_B = 'ws_beta';
const USER_OWNER = 'user_owner';
const USER_VIEWER = 'user_viewer';

interface FixtureDelivery {
  id: string;
  deliveryKey: string;
  paymentId: string;
  channel: string;
  destination: string;
  userId: string;
  status: string;
  currentAttempt: number;
  maxAttempts: number;
  lastError: string | null;
  deliveredAt: Date | null;
  terminalAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  payment: {
    id: string;
    walletId: string;
    txHash: string;
    fromAddress: string;
    amount: string;
    asset: string;
    assetIssuer: string | null;
    receivedAt: Date;
    wallet: {
      id: string;
      publicKey: string;
      label: string | null;
      workspaceId: string;
    };
  };
  attempts: Array<{
    id: string;
    attempt: number;
    status: string;
    error: string | null;
    providerRequestId: string | null;
    createdAt: Date;
    updatedAt: Date;
  }>;
}

function makeDelivery(overrides: Partial<FixtureDelivery> & { workspaceId?: string } = {}): FixtureDelivery {
  const workspaceId = overrides.workspaceId ?? WS_A;
  const createdAt = overrides.createdAt ?? new Date('2026-12-20T12:00:00.000Z');
  const id = overrides.id ?? 'del_001';
  const walletId = overrides.payment?.walletId ?? 'wal_a1';
  return {
    id,
    deliveryKey: overrides.deliveryKey ?? `key_${id}`,
    paymentId: overrides.paymentId ?? `pay_${id}`,
    channel: overrides.channel ?? 'webhook',
    destination: overrides.destination ?? 'https://hooks.acme.io/alerts/secret-token?api_key=abc',
    userId: overrides.userId ?? USER_OWNER,
    status: overrides.status ?? 'delivered',
    currentAttempt: overrides.currentAttempt ?? 1,
    maxAttempts: overrides.maxAttempts ?? 5,
    lastError: overrides.lastError ?? null,
    deliveredAt: overrides.deliveredAt ?? createdAt,
    terminalAt: overrides.terminalAt ?? createdAt,
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
    payment: overrides.payment ?? {
      id: overrides.paymentId ?? `pay_${id}`,
      walletId,
      txHash: `tx_${id}`,
      fromAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      amount: '125.5',
      asset: 'USDC',
      assetIssuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
      receivedAt: createdAt,
      wallet: {
        id: walletId,
        publicKey: 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB222',
        label: 'Treasury Wallet',
        workspaceId,
      },
    },
    attempts: overrides.attempts ?? [
      {
        id: `att_${id}_1`,
        attempt: 1,
        status: 'delivered',
        error: null,
        providerRequestId: 'req_123',
        createdAt,
        updatedAt: createdAt,
      },
    ],
  };
}

function makeMembership(userId: string, workspaceId: string, membershipRole: string) {
  return {
    id: `mem_${userId}_${workspaceId}`,
    userId,
    workspaceId,
    membershipRole,
    status: 'active',
    workspace: {
      id: workspaceId,
      name: workspaceId === WS_A ? 'Alpha Workspace' : 'Beta Workspace',
      type: 'business',
      status: 'active',
    },
    experiences: [{ experience: 'merchant' }, { experience: 'developer' }],
  };
}

async function buildTestApp() {
  const app = Fastify({ logger: false });
  app.setErrorHandler((err, request, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
          requestId: request.id,
        },
      });
    }
    return reply.status(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
        requestId: request.id,
      },
    });
  });
  await app.register(notificationsRoutes);
  await app.ready();
  return app;
}

describe('Notification Delivery Activity Center API boundary (#1212)', () => {
  let app: Awaited<ReturnType<typeof buildTestApp>>;
  let redisStore: Map<string, string>;

  beforeEach(async () => {
    vi.clearAllMocks();
    redisStore = new Map<string, string>();
    mockRedis.get.mockImplementation(async (key: string) => redisStore.get(key) ?? null);
    mockRedis.set.mockImplementation(async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && redisStore.has(key)) {
        return null;
      }
      redisStore.set(key, value);
      return 'OK';
    });
    mockRedis.del.mockImplementation(async (key: string) => {
      redisStore.delete(key);
      return 1;
    });
    mockVerifyToken.mockImplementation((token: string) => {
      if (token === 'token-owner') return { id: USER_OWNER, email: 'owner@acme.io' };
      if (token === 'token-viewer') return { id: USER_VIEWER, email: 'viewer@acme.io' };
      throw new Error('bad token');
    });
    mockPrisma.workspaceMember.findFirst.mockImplementation(async ({ where }: any) => {
      if (where.userId === USER_OWNER && where.workspaceId === WS_A) {
        return makeMembership(USER_OWNER, WS_A, 'owner');
      }
      if (where.userId === USER_VIEWER && where.workspaceId === WS_A) {
        return makeMembership(USER_VIEWER, WS_A, 'viewer');
      }
      return null;
    });
    mockPrisma.notificationDelivery.findMany.mockResolvedValue([]);
    mockPrisma.notificationDelivery.findFirst.mockResolvedValue(null);
    mockPrisma.deadLetter.findMany.mockResolvedValue([]);
    mockAlreadyDelivered.mockResolvedValue(false);
    mockProcessAlertDispatch.mockResolvedValue(undefined);
    mockReplayInWorkspace.mockResolvedValue({
      success: true,
      message: 'Replayed; provider acknowledged the delivery',
    });

    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('Tenant isolation & workspace RBAC', () => {
    it('rejects unauthenticated requests with 401', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/notifications/deliveries',
      });
      expect(res.statusCode).toBe(401);
    });

    it('rejects requests targeting a workspace the caller does not belong to with 403', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/notifications/deliveries',
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_B,
        },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('WORKSPACE_ACCESS_DENIED');
      expect(mockPrisma.notificationDelivery.findMany).not.toHaveBeenCalled();
    });

    it('always scopes list queries to the caller active workspace and non-deleted wallets', async () => {
      const delivery = makeDelivery({ id: 'del_a1', workspaceId: WS_A });
      mockPrisma.notificationDelivery.findMany.mockResolvedValue([delivery]);

      const res = await app.inject({
        method: 'GET',
        url: '/notifications/deliveries?walletId=wal_a1&channel=webhook&status=delivered&q=Treasury',
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_A,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.success).toBe(true);
      expect(body.workspaceId).toBe(WS_A);
      expect(body.deliveries).toHaveLength(1);
      expect(mockPrisma.notificationDelivery.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            payment: {
              walletId: 'wal_a1',
              wallet: { workspaceId: WS_A, deletedAt: null },
            },
            AND: expect.arrayContaining([
              { OR: [{ channel: 'webhook' }, { channel: { startsWith: 'webhook:' } }] },
              { status: 'delivered' },
            ]),
          }),
        }),
      );
    });

    it('returns 404 when reading or retrying a delivery belonging to another workspace', async () => {
      mockPrisma.notificationDelivery.findFirst.mockResolvedValue(null);

      const getRes = await app.inject({
        method: 'GET',
        url: '/notifications/deliveries/del_beta_only',
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_A,
        },
      });
      expect(getRes.statusCode).toBe(404);
      expect(mockPrisma.notificationDelivery.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'del_beta_only',
            payment: { wallet: { workspaceId: WS_A, deletedAt: null } },
          },
        }),
      );

      const retryRes = await app.inject({
        method: 'POST',
        url: '/notifications/deliveries/del_beta_only/retry',
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_A,
        },
      });
      expect(retryRes.statusCode).toBe(404);
    });

    it('allows viewers to read delivery history but blocks them from retrying', async () => {
      const readRes = await app.inject({
        method: 'GET',
        url: '/notifications/deliveries',
        headers: {
          authorization: 'Bearer token-viewer',
          'x-workspace-id': WS_A,
        },
      });
      expect(readRes.statusCode).toBe(200);

      const retryRes = await app.inject({
        method: 'POST',
        url: '/notifications/deliveries/del_001/retry',
        headers: {
          authorization: 'Bearer token-viewer',
          'x-workspace-id': WS_A,
        },
      });
      expect(retryRes.statusCode).toBe(403);
      expect(retryRes.json().error.code).toBe('INSUFFICIENT_WORKSPACE_PERMISSION');
    });
  });

  describe('Stable cursor pagination under concurrent inserts', () => {
    it('does not skip or duplicate items when new delivery events arrive between pages', async () => {
      const store: FixtureDelivery[] = [
        makeDelivery({ id: 'del_05', createdAt: new Date('2026-12-20T12:05:00.000Z') }),
        makeDelivery({ id: 'del_04', createdAt: new Date('2026-12-20T12:04:00.000Z') }),
        makeDelivery({ id: 'del_03', createdAt: new Date('2026-12-20T12:03:00.000Z') }),
        makeDelivery({ id: 'del_02', createdAt: new Date('2026-12-20T12:02:00.000Z') }),
        makeDelivery({ id: 'del_01', createdAt: new Date('2026-12-20T12:01:00.000Z') }),
      ];

      // Simulate Postgres keyset execution on (createdAt DESC, id DESC) + time range
      mockPrisma.notificationDelivery.findMany.mockImplementation(async ({ where, take }: any) => {
        let items = [...store].sort((a, b) => {
          const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
          return timeDiff !== 0 ? timeDiff : b.id.localeCompare(a.id);
        });

        const andList: any[] = where?.AND ?? [];
        for (const cond of andList) {
          if (cond.createdAt?.gte) {
            items = items.filter((r) => r.createdAt >= cond.createdAt.gte);
          }
          if (cond.createdAt?.lte) {
            items = items.filter((r) => r.createdAt <= cond.createdAt.lte);
          }
          if (Array.isArray(cond.OR) && cond.OR[0]?.createdAt?.lt) {
            const cursorDate: Date = cond.OR[0].createdAt.lt;
            const cursorId: string = cond.OR[1].id.lt;
            items = items.filter(
              (r) =>
                r.createdAt < cursorDate ||
                (r.createdAt.getTime() === cursorDate.getTime() && r.id < cursorId),
            );
          }
        }
        return items.slice(0, take);
      });

      // Page 1: limit=2 -> [del_05, del_04]
      const page1Res = await app.inject({
        method: 'GET',
        url: '/notifications/deliveries?limit=2&from=2026-12-20T12:00:00.000Z',
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_A,
        },
      });
      expect(page1Res.statusCode).toBe(200);
      const page1 = page1Res.json();
      expect(page1.deliveries.map((d: any) => d.id)).toEqual(['del_05', 'del_04']);
      expect(page1.pagination.hasNextPage).toBe(true);
      expect(page1.pagination.nextCursor).toBeTruthy();

      // New delivery events arrive while the user is reading page 1!
      store.unshift(
        makeDelivery({ id: 'del_07', createdAt: new Date('2026-12-20T12:07:00.000Z') }),
        makeDelivery({ id: 'del_06', createdAt: new Date('2026-12-20T12:06:00.000Z') }),
      );

      // Page 2 using page 1's cursor -> must return [del_03, del_02], no duplicates or skips
      const page2Res = await app.inject({
        method: 'GET',
        url: `/notifications/deliveries?limit=2&from=2026-12-20T12:00:00.000Z&cursor=${encodeURIComponent(page1.pagination.nextCursor)}`,
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_A,
        },
      });
      expect(page2Res.statusCode).toBe(200);
      const page2 = page2Res.json();
      expect(page2.deliveries.map((d: any) => d.id)).toEqual(['del_03', 'del_02']);
      expect(page2.pagination.hasNextPage).toBe(true);

      // Page 3 -> [del_01], hasNextPage: false
      const page3Res = await app.inject({
        method: 'GET',
        url: `/notifications/deliveries?limit=2&from=2026-12-20T12:00:00.000Z&cursor=${encodeURIComponent(page2.pagination.nextCursor)}`,
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_A,
        },
      });
      expect(page3Res.statusCode).toBe(200);
      const page3 = page3Res.json();
      expect(page3.deliveries.map((d: any) => d.id)).toEqual(['del_01']);
      expect(page3.pagination.hasNextPage).toBe(false);
    });

    it('rejects malformed cursors and inverted time ranges with 400', async () => {
      const badCursor = await app.inject({
        method: 'GET',
        url: '/notifications/deliveries?cursor=not-valid-base64!!!',
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_A,
        },
      });
      expect(badCursor.statusCode).toBe(400);

      const badRange = await app.inject({
        method: 'GET',
        url: '/notifications/deliveries?from=2026-12-21T00:00:00.000Z&to=2026-12-20T00:00:00.000Z',
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_A,
        },
      });
      expect(badRange.statusCode).toBe(400);
    });
  });

  describe('Redaction at the API boundary', () => {
    it('scrubs secrets, PII, and stack traces from failure reasons and destinations', async () => {
      const stellarSecret = `S${'B'.repeat(55)}`;
      const failedDelivery = makeDelivery({
        id: 'del_secret_err',
        channel: 'telegram',
        destination: '9876543210',
        status: 'failed',
        currentAttempt: 2,
        maxAttempts: 5,
        deliveredAt: null,
        terminalAt: null,
        lastError: `HTTP 401 Unauthorized calling https://api.telegram.org/bot99999:SECRET_BOT_TOKEN_XYZ123/sendMessage Bearer my-jwt-secret ${stellarSecret} for alice@corp.io\n    at sendTelegram (/app/src/worker.ts:88:9)`,
        attempts: [
          {
            id: 'att_2',
            attempt: 2,
            status: 'failed',
            error: `Authorization: Bearer super_secret_token_2 for +14155559999`,
            providerRequestId: null,
            createdAt: new Date('2026-12-20T12:02:00.000Z'),
            updatedAt: new Date('2026-12-20T12:02:00.000Z'),
          },
        ],
      });
      mockPrisma.notificationDelivery.findMany.mockResolvedValue([failedDelivery]);

      const res = await app.inject({
        method: 'GET',
        url: '/notifications/deliveries',
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_A,
        },
      });

      expect(res.statusCode).toBe(200);
      const rawBody = res.body;
      expect(rawBody).not.toContain('9876543210');
      expect(rawBody).not.toContain('SECRET_BOT_TOKEN_XYZ123');
      expect(rawBody).not.toContain('my-jwt-secret');
      expect(rawBody).not.toContain(stellarSecret);
      expect(rawBody).not.toContain('alice@corp.io');
      expect(rawBody).not.toContain('super_secret_token_2');
      expect(rawBody).not.toContain('+14155559999');
      expect(rawBody).not.toContain('/app/src/worker.ts');

      const [item] = res.json().deliveries;
      expect(item.destination).toBe('tg:***3210');
      expect(item.failureCategory).toBe('auth_error');
      expect(item.actionableHint).toContain('Verify channel configuration');
      expect(item.attempts[0].failureReason).toContain('[REDACTED_TOKEN]');
    });
  });

  describe('Retry eligibility & existing idempotent workflow', () => {
    it('marks queued, delivered, suppressed, and exhausted-without-DLQ deliveries ineligible and rejects retry with 409', async () => {
      const queued = makeDelivery({
        id: 'del_queued',
        status: 'pending',
        currentAttempt: 0,
        deliveredAt: null,
        terminalAt: null,
        attempts: [],
      });
      const delivered = makeDelivery({
        id: 'del_delivered',
        status: 'delivered',
        currentAttempt: 1,
      });
      const suppressed = makeDelivery({
        id: 'del_suppressed',
        status: 'suppressed',
        currentAttempt: 2,
        deliveredAt: null,
        attempts: [],
      });
      const exhaustedNoDlq = makeDelivery({
        id: 'del_exhausted',
        status: 'exhausted',
        currentAttempt: 5,
        maxAttempts: 5,
        deliveredAt: null,
        lastError: '503 Service Unavailable',
        attempts: [],
      });

      mockPrisma.notificationDelivery.findMany.mockResolvedValue([
        queued,
        delivered,
        suppressed,
        exhaustedNoDlq,
      ]);

      const listRes = await app.inject({
        method: 'GET',
        url: '/notifications/deliveries',
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_A,
        },
      });
      expect(listRes.statusCode).toBe(200);
      const byId = Object.fromEntries(listRes.json().deliveries.map((d: any) => [d.id, d]));
      expect(byId.del_queued.state).toBe('queued');
      expect(byId.del_queued.retry.eligible).toBe(false);
      expect(byId.del_delivered.state).toBe('delivered');
      expect(byId.del_delivered.isTerminal).toBe(true);
      expect(byId.del_delivered.retry.eligible).toBe(false);
      expect(byId.del_suppressed.state).toBe('suppressed');
      expect(byId.del_suppressed.retry.eligible).toBe(false);
      expect(byId.del_exhausted.state).toBe('terminal_failure');
      expect(byId.del_exhausted.retry.eligible).toBe(false);

      for (const candidate of [queued, delivered, suppressed, exhaustedNoDlq]) {
        mockPrisma.notificationDelivery.findFirst.mockResolvedValueOnce(candidate);
        const retryRes = await app.inject({
          method: 'POST',
          url: `/notifications/deliveries/${candidate.id}/retry`,
          headers: {
            authorization: 'Bearer token-owner',
            'x-workspace-id': WS_A,
          },
        });
        expect(retryRes.statusCode).toBe(409);
        expect(retryRes.json().error.code).toBe('DELIVERY_NOT_RETRY_ELIGIBLE');
      }
      expect(mockProcessAlertDispatch).not.toHaveBeenCalled();
      expect(mockReplayInWorkspace).not.toHaveBeenCalled();
    });

    it('retries an eligible quarantined delivery through the existing dead-letter replay workflow and honors Idempotency-Key', async () => {
      const quarantined = makeDelivery({
        id: 'del_quarantined',
        deliveryKey: 'key_quarantined',
        status: 'exhausted',
        currentAttempt: 5,
        maxAttempts: 5,
        deliveredAt: null,
        lastError: 'HTTP 503 Service Unavailable',
        attempts: [
          {
            id: 'att_5',
            attempt: 5,
            status: 'failed',
            error: 'HTTP 503 Service Unavailable',
            providerRequestId: null,
            createdAt: new Date('2026-12-20T12:05:00.000Z'),
            updatedAt: new Date('2026-12-20T12:05:00.000Z'),
          },
        ],
      });
      const pendingDlq = {
        id: 'cldeadletter00000000000001',
        deliveryKey: 'key_quarantined',
        status: 'pending',
        failureClass: 'retryable',
        failureReason: 'HTTP 503 Service Unavailable',
        error: 'HTTP 503 Service Unavailable',
        payload: {
          event: 'payment.received',
          data: {
            paymentId: 'pay_del_quarantined',
            txHash: 'tx_del_quarantined',
            walletId: 'wal_a1',
            amount: '125.5',
            asset: 'USDC',
            fromAddress: 'GABC',
            receivedAt: '2026-12-20T12:00:00.000Z',
          },
        },
        attemptsMade: 5,
        retryCount: 0,
        quarantinedAt: new Date('2026-12-20T12:05:00.000Z'),
        failedAt: new Date('2026-12-20T12:05:00.000Z'),
      };

      mockPrisma.notificationDelivery.findMany.mockResolvedValue([quarantined]);
      mockPrisma.notificationDelivery.findFirst.mockResolvedValue(quarantined);
      mockPrisma.deadLetter.findMany.mockResolvedValue([pendingDlq]);

      const listRes = await app.inject({
        method: 'GET',
        url: '/notifications/deliveries',
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_A,
        },
      });
      const [item] = listRes.json().deliveries;
      expect(item.state).toBe('quarantined');
      expect(item.terminalState).toBe('quarantined');
      expect(item.retry).toEqual({
        eligible: true,
        workflow: 'dead_letter_replay',
        deadLetterId: pendingDlq.id,
        endpoint: '/notifications/deliveries/del_quarantined/retry',
        reason: null,
      });

      const firstRetry = await app.inject({
        method: 'POST',
        url: '/notifications/deliveries/del_quarantined/retry',
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_A,
          'idempotency-key': 'retry-del-quarantined-1',
        },
      });
      expect(firstRetry.statusCode).toBe(200);
      expect(firstRetry.json()).toEqual({
        success: true,
        message: 'Replayed; provider acknowledged the delivery',
        workflow: 'dead_letter_replay',
        deliveryId: 'del_quarantined',
        deadLetterId: pendingDlq.id,
      });
      expect(mockReplayInWorkspace).toHaveBeenCalledTimes(1);
      expect(mockReplayInWorkspace).toHaveBeenCalledWith(pendingDlq.id, USER_OWNER, WS_A);

      // Same Idempotency-Key returns cached response without re-running replay
      const duplicateRetry = await app.inject({
        method: 'POST',
        url: '/notifications/deliveries/del_quarantined/retry',
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_A,
          'idempotency-key': 'retry-del-quarantined-1',
        },
      });
      expect(duplicateRetry.statusCode).toBe(200);
      expect(duplicateRetry.headers['idempotency-replayed']).toBe('true');
      expect(mockReplayInWorkspace).toHaveBeenCalledTimes(1);
    });

    it('retries an eligible non-terminal failed delivery via the idempotent dispatch pipeline', async () => {
      const retryingDelivery = makeDelivery({
        id: 'del_retrying',
        deliveryKey: 'key_retrying',
        status: 'failed',
        currentAttempt: 2,
        maxAttempts: 5,
        deliveredAt: null,
        terminalAt: null,
        lastError: 'ETIMEDOUT',
        attempts: [
          {
            id: 'att_2',
            attempt: 2,
            status: 'failed',
            error: 'ETIMEDOUT',
            providerRequestId: null,
            createdAt: new Date('2026-12-20T12:02:00.000Z'),
            updatedAt: new Date('2026-12-20T12:02:00.000Z'),
          },
        ],
      });

      mockPrisma.notificationDelivery.findFirst.mockResolvedValue(retryingDelivery);
      mockPrisma.deadLetter.findMany.mockResolvedValue([]);
      mockAlreadyDelivered.mockResolvedValue(true);

      const res = await app.inject({
        method: 'POST',
        url: '/notifications/deliveries/del_retrying/retry',
        headers: {
          authorization: 'Bearer token-owner',
          'x-workspace-id': WS_A,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        success: true,
        message: 'Delivery retried; provider acknowledged the delivery.',
        workflow: 'delivery_retry',
        deliveryId: 'del_retrying',
        deadLetterId: null,
      });
      expect(mockProcessAlertDispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentId: retryingDelivery.payment.id,
          walletId: retryingDelivery.payment.walletId,
          txHash: retryingDelivery.payment.txHash,
        }),
      );
    });
  });
});
