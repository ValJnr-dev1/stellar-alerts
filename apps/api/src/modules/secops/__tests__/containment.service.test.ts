import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ContainmentService,
  getContainmentFlags,
  isSessionRevokedByContainment,
  REDIS_CONTAINMENT_PREFIX,
  REDIS_PUBSUB_CHANNEL,
  CONTAINMENT_ACTIONS,
} from '../containment.service';

// ── Redis mock ─────────────────────────────────────────────────────────────

const redisStore = new Map<string, string>();
const publishedEvents: Array<{ channel: string; payload: any }> = [];

vi.mock('../../../lib/redis', () => ({
  redis: {
    get: vi.fn((k: string) => Promise.resolve(redisStore.get(k) ?? null)),
    set: vi.fn((k: string, v: string) => { redisStore.set(k, v); return Promise.resolve('OK'); }),
    del: vi.fn((k: string) => { redisStore.delete(k); return Promise.resolve(1); }),
    publish: vi.fn((channel: string, msg: string) => {
      publishedEvents.push({ channel, payload: JSON.parse(msg) });
      return Promise.resolve(1);
    }),
  },
}));

// ── Prisma mock ────────────────────────────────────────────────────────────

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));

vi.mock('../../../lib/tokenBlocklist', () => ({
  revokeToken: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../utils/jwt', () => ({
  verifyToken: vi.fn(),
}));

function setupPrismaMocks(overrides: Record<string, any> = {}) {
  const { prisma: p } = require('../../../lib/prisma');
  (p as any).workspaceContainment = {
    create: vi.fn().mockResolvedValue({ id: 'cont-1', userId: 'usr-1', isActive: true }),
    findUnique: vi.fn().mockResolvedValue({ id: 'cont-1', userId: 'usr-1', isActive: true }),
    update: vi.fn().mockResolvedValue({}),
    count: vi.fn().mockResolvedValue(0),
    findFirst: vi.fn().mockResolvedValue(null),
    ...overrides.workspaceContainment,
  };
  (p as any).platformAuditLog = {
    create: vi.fn().mockResolvedValue({}),
    findMany: vi.fn().mockResolvedValue([]),
    ...overrides.platformAuditLog,
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('ContainmentService.activate()', () => {
  beforeEach(() => {
    redisStore.clear();
    publishedEvents.length = 0;
    vi.clearAllMocks();
    setupPrismaMocks();
  });

  it('throws when incidentId is empty', async () => {
    const svc = new ContainmentService();
    await expect(svc.activate('usr-1', ['SUSPEND_WEBHOOK_EGRESS'], '', 'reason', 'admin-1')).rejects.toThrow('incidentId is required');
  });

  it('throws when justification is empty', async () => {
    const svc = new ContainmentService();
    await expect(svc.activate('usr-1', ['SUSPEND_WEBHOOK_EGRESS'], 'INC-001', '', 'admin-1')).rejects.toThrow('justification is required');
  });

  it('throws when no actions provided', async () => {
    const svc = new ContainmentService();
    await expect(svc.activate('usr-1', [], 'INC-001', 'reason', 'admin-1')).rejects.toThrow('At least one containment action');
  });

  it('writes Redis flags for SUSPEND_WEBHOOK_EGRESS', async () => {
    const svc = new ContainmentService();
    await svc.activate('usr-1', ['SUSPEND_WEBHOOK_EGRESS'], 'INC-001', 'Potential SSRF', 'admin-1');
    const flags = await getContainmentFlags('usr-1');
    expect(flags.SUSPEND_WEBHOOK_EGRESS).toBe(true);
    expect(flags.PAUSE_WATCHERS).toBe(false);
  });

  it('FULL_QUARANTINE expands all actions in Redis', async () => {
    const svc = new ContainmentService();
    await svc.activate('usr-2', ['FULL_QUARANTINE'], 'INC-002', 'Compromised account', 'admin-1');
    const flags = await getContainmentFlags('usr-2');
    expect(flags.SUSPEND_WEBHOOK_EGRESS).toBe(true);
    expect(flags.PAUSE_WATCHERS).toBe(true);
    expect(flags.REVOKE_ALL_SESSIONS).toBe(true);
    expect(flags.FULL_QUARANTINE).toBe(true);
  });

  it('publishes containment:events on activation', async () => {
    const svc = new ContainmentService();
    await svc.activate('usr-3', ['PAUSE_WATCHERS'], 'INC-003', 'Test', 'admin-1');
    const event = publishedEvents.find((e) => e.channel === REDIS_PUBSUB_CHANNEL);
    expect(event).toBeDefined();
    expect(event!.payload.event).toBe('activated');
    expect(event!.payload.userId).toBe('usr-3');
  });

  it('writes an immutable PlatformAuditLog entry', async () => {
    const { prisma: p } = require('../../../lib/prisma');
    const svc = new ContainmentService();
    await svc.activate('usr-4', ['SUSPEND_WEBHOOK_EGRESS'], 'INC-004', 'DDoS suspected', 'admin-2');
    expect(p.platformAuditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ eventType: 'CONTAINMENT_ACTIVATED', actorId: 'admin-2', targetId: 'usr-4' }),
      }),
    );
  });

  it('sets session_revoke_all key when REVOKE_ALL_SESSIONS is in actions', async () => {
    const svc = new ContainmentService();
    await svc.activate('usr-5', ['REVOKE_ALL_SESSIONS'], 'INC-005', 'Session compromise', 'admin-1');
    const revokeKey = redisStore.get(`session_revoke_all:usr-5`);
    expect(revokeKey).toBeDefined();
  });
});

describe('ContainmentService.lift()', () => {
  beforeEach(() => {
    redisStore.clear();
    publishedEvents.length = 0;
    vi.clearAllMocks();
  });

  it('removes Redis flags when no other active containments remain', async () => {
    // Pre-populate Redis
    redisStore.set(`${REDIS_CONTAINMENT_PREFIX}usr-6`, JSON.stringify({ SUSPEND_WEBHOOK_EGRESS: true }));
    setupPrismaMocks({
      workspaceContainment: {
        findUnique: vi.fn().mockResolvedValue({ id: 'cont-2', userId: 'usr-6', isActive: true }),
        update: vi.fn().mockResolvedValue({}),
        count: vi.fn().mockResolvedValue(0), // no other active containments
      },
    });
    const { prisma: p } = require('../../../lib/prisma');
    (p as any).platformAuditLog = { create: vi.fn().mockResolvedValue({}) };

    const svc = new ContainmentService();
    await svc.lift('cont-2', 'admin-1', 'Incident resolved');
    expect(redisStore.has(`${REDIS_CONTAINMENT_PREFIX}usr-6`)).toBe(false);
  });

  it('publishes lift event to containment:events', async () => {
    setupPrismaMocks({
      workspaceContainment: {
        findUnique: vi.fn().mockResolvedValue({ id: 'cont-3', userId: 'usr-7', isActive: true }),
        update: vi.fn().mockResolvedValue({}),
        count: vi.fn().mockResolvedValue(0),
      },
    });
    const { prisma: p } = require('../../../lib/prisma');
    (p as any).platformAuditLog = { create: vi.fn().mockResolvedValue({}) };

    const svc = new ContainmentService();
    await svc.lift('cont-3', 'admin-1', 'All clear');
    const event = publishedEvents.find((e) => e.channel === REDIS_PUBSUB_CHANNEL && e.payload.event === 'lifted');
    expect(event).toBeDefined();
  });

  it('throws when containment is not found', async () => {
    setupPrismaMocks({
      workspaceContainment: { findUnique: vi.fn().mockResolvedValue(null) },
    });
    const { prisma: p } = require('../../../lib/prisma');
    (p as any).platformAuditLog = { create: vi.fn() };

    const svc = new ContainmentService();
    await expect(svc.lift('nonexistent', 'admin', 'reason')).rejects.toThrow('not found');
  });

  it('throws when containment is already lifted', async () => {
    setupPrismaMocks({
      workspaceContainment: { findUnique: vi.fn().mockResolvedValue({ id: 'cont-4', userId: 'usr-8', isActive: false }) },
    });
    const { prisma: p } = require('../../../lib/prisma');
    (p as any).platformAuditLog = { create: vi.fn() };

    const svc = new ContainmentService();
    await expect(svc.lift('cont-4', 'admin', 'reason')).rejects.toThrow('already lifted');
  });
});

describe('isSessionRevokedByContainment()', () => {
  beforeEach(() => {
    redisStore.clear();
    vi.clearAllMocks();
  });

  it('returns false when no revocation key exists', async () => {
    const result = await isSessionRevokedByContainment('usr-9', Math.floor(Date.now() / 1000) - 60);
    expect(result).toBe(false);
  });

  it('returns true when token was issued before revocation timestamp', async () => {
    const revokeMs = Date.now();
    redisStore.set('session_revoke_all:usr-10', String(revokeMs));

    const tokenIat = Math.floor((revokeMs - 10_000) / 1000); // 10s before revocation
    const result = await isSessionRevokedByContainment('usr-10', tokenIat);
    expect(result).toBe(true);
  });

  it('returns false when token was issued after revocation timestamp', async () => {
    const revokeMs = Date.now() - 60_000; // revocation was 60s ago
    redisStore.set('session_revoke_all:usr-11', String(revokeMs));

    const tokenIat = Math.floor(Date.now() / 1000); // issued now — after revocation
    const result = await isSessionRevokedByContainment('usr-11', tokenIat);
    expect(result).toBe(false);
  });
});

describe('getContainmentFlags()', () => {
  beforeEach(() => redisStore.clear());

  it('returns all-false flags when no Redis key exists', async () => {
    const flags = await getContainmentFlags('usr-99');
    expect(Object.values(flags).every((v) => v === false)).toBe(true);
  });

  it('returns persisted flags when key exists', async () => {
    redisStore.set(`${REDIS_CONTAINMENT_PREFIX}usr-100`, JSON.stringify({ PAUSE_WATCHERS: true, SUSPEND_WEBHOOK_EGRESS: false, REVOKE_ALL_SESSIONS: false, FULL_QUARANTINE: false }));
    const flags = await getContainmentFlags('usr-100');
    expect(flags.PAUSE_WATCHERS).toBe(true);
    expect(flags.SUSPEND_WEBHOOK_EGRESS).toBe(false);
  });
});
