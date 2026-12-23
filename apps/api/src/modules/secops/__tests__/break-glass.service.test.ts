import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));

import {
  BREAK_GLASS_TOKEN_AUDIENCE,
  BREAK_GLASS_TOKEN_ISSUER,
  BreakGlassService,
  type BreakGlassActor,
} from '../break-glass.service';
import type { PlatformRole } from '../../workspaces/workspace-permissions';
import {
  asPrisma,
  createFakePrisma,
  emptyStore,
  TEST_BREAK_GLASS_SECRET,
  type FakeStore,
} from './break-glass.fixtures';

const A: BreakGlassActor = { id: 'secops-a' };
const B: BreakGlassActor = { id: 'secops-b' };
const ADMIN: BreakGlassActor = { id: 'admin-c' };
const CUSTOMER: BreakGlassActor = { id: 'customer' };

const validRequest = {
  ticketReference: 'INC-4821',
  workspaceId: 'ws-1',
  justification: 'Customer reports webhook deliveries failing since 09:00 UTC.',
  ttlMinutes: 30,
};

describe('BreakGlassService (#1160)', () => {
  let store: FakeStore;
  let now: Date;
  let fake: ReturnType<typeof createFakePrisma>;
  let notifier: ReturnType<typeof vi.fn>;
  let secret: string | undefined;
  let service: BreakGlassService;

  const roleResolver = async (userId: string): Promise<PlatformRole> => {
    const role = store.users.find((u) => u.id === userId)?.platformRole;
    return role === 'secops' || role === 'platform_admin' ? role : 'user';
  };

  beforeEach(() => {
    store = emptyStore();
    now = new Date('2026-12-19T10:00:00.000Z');
    fake = createFakePrisma(store, () => now);
    notifier = vi.fn(async () => undefined);
    secret = TEST_BREAK_GLASS_SECRET;
    service = new BreakGlassService({
      prisma: asPrisma(fake),
      secret: () => secret,
      sessionSecret: () => 'session-jwt-secret',
      now: () => now,
      requestTtlMinutes: 60,
      notifyOwnerDefault: true,
      notifier,
      roleResolver,
    });
  });

  const advance = (minutes: number) => {
    now = new Date(now.getTime() + minutes * 60_000);
  };

  async function activeGrant(overrides: Partial<typeof validRequest> & { notifyOwner?: boolean } = {}) {
    const grant = await service.requestGrant(A, { ...validRequest, ...overrides });
    await service.approveGrant(B, grant.id);
    const issued = await service.activateGrant(A, grant.id);
    return { grant, issued };
  }

  describe('configuration', () => {
    it.each([
      ['missing', undefined],
      ['too short', 'short-secret'],
      ['equal to the session JWT secret', 'session-jwt-secret'],
    ])('fails closed with 503 when the secret is %s', async (_label, value) => {
      secret = value;
      expect(service.isConfigured()).toBe(false);
      await expect(service.requestGrant(A, validRequest)).rejects.toMatchObject({
        statusCode: 503,
        code: 'BREAK_GLASS_NOT_CONFIGURED',
      });
    });
  });

  describe('requestGrant', () => {
    it('creates a pending grant with the ticket, workspace, justification and TTL', async () => {
      const grant = await service.requestGrant(A, validRequest);

      expect(grant).toMatchObject({
        status: 'pending',
        requesterId: 'secops-a',
        approverId: null,
        workspaceId: 'ws-1',
        ticketReference: 'INC-4821',
        ttlMinutes: 30,
        notifyOwner: true,
        requestExpiresAt: '2026-12-19T11:00:00.000Z',
      });
      expect(store.platformAudit.at(-1)).toMatchObject({
        action: 'break_glass.requested',
        actorUserId: 'secops-a',
        targetType: 'break_glass_grant',
      });
    });

    it.each([
      ['ticket reference', { ticketReference: undefined }],
      ['ticket reference with unsafe characters', { ticketReference: 'INC 1; DROP' }],
      ['workspace id', { workspaceId: undefined }],
      ['scope justification', { justification: 'because' }],
      ['TTL below 15 minutes', { ttlMinutes: 10 }],
      ['TTL above the 60 minute hard cap', { ttlMinutes: 61 }],
    ])('rejects a request with an invalid %s', async (_label, patch) => {
      await expect(service.requestGrant(A, { ...validRequest, ...patch })).rejects.toMatchObject({
        statusCode: 400,
      });
      expect(store.grants).toHaveLength(0);
    });

    it('refuses requesters without a platform role', async () => {
      await expect(service.requestGrant(CUSTOMER, validRequest)).rejects.toMatchObject({
        statusCode: 403,
        code: 'PLATFORM_ROLE_REQUIRED',
      });
    });

    it('404s for an unknown workspace', async () => {
      await expect(
        service.requestGrant(A, { ...validRequest, workspaceId: 'ws-missing' }),
      ).rejects.toMatchObject({ statusCode: 404, code: 'WORKSPACE_NOT_FOUND' });
    });

    it('allows only one open grant per requester and workspace', async () => {
      await service.requestGrant(A, validRequest);
      await expect(service.requestGrant(A, validRequest)).rejects.toMatchObject({
        statusCode: 409,
        code: 'BREAK_GLASS_GRANT_ALREADY_OPEN',
      });
    });

    it('honours an explicit notifyOwner=false', async () => {
      const grant = await service.requestGrant(A, { ...validRequest, notifyOwner: false });
      expect(grant.notifyOwner).toBe(false);
    });
  });

  describe('approveGrant (dual approval)', () => {
    it('rejects self-approval (approverId === requesterId) and audits the attempt', async () => {
      const grant = await service.requestGrant(A, validRequest);

      await expect(service.approveGrant(A, grant.id)).rejects.toMatchObject({
        statusCode: 403,
        code: 'BREAK_GLASS_SELF_APPROVAL',
      });
      expect(store.grants[0].status).toBe('pending');
      expect(store.platformAudit.map((r) => r.action)).toContain('break_glass.approval_rejected');
    });

    it('rejects approvers without a platform role', async () => {
      const grant = await service.requestGrant(A, validRequest);
      await expect(service.approveGrant(CUSTOMER, grant.id)).rejects.toMatchObject({
        statusCode: 403,
        code: 'PLATFORM_ROLE_REQUIRED',
      });
    });

    it('lets a distinct platform peer approve and stores an HMAC sign-off', async () => {
      const grant = await service.requestGrant(A, validRequest);
      const approved = await service.approveGrant(B, grant.id);

      expect(approved).toMatchObject({ status: 'approved', approverId: 'secops-b' });
      expect(store.grants[0].approvalSignature).toMatch(/^[0-9a-f]{64}$/);
      expect(approved).not.toHaveProperty('approvalSignature');
      expect(store.platformAudit.at(-1)).toMatchObject({ action: 'break_glass.approved', actorUserId: 'secops-b' });
    });

    it('refuses approval when the requester has since lost their platform role', async () => {
      const grant = await service.requestGrant(A, validRequest);
      store.users[0].platformRole = 'user';
      await expect(service.approveGrant(B, grant.id)).rejects.toMatchObject({
        code: 'BREAK_GLASS_REQUESTER_NOT_STAFF',
      });
    });

    it('refuses approval after the request window lapses', async () => {
      const grant = await service.requestGrant(A, validRequest);
      advance(61);
      await expect(service.approveGrant(B, grant.id)).rejects.toMatchObject({
        statusCode: 409,
        code: 'BREAK_GLASS_GRANT_EXPIRED',
      });
      expect(store.grants[0].status).toBe('expired');
    });

    it('cannot approve a grant twice', async () => {
      const grant = await service.requestGrant(A, validRequest);
      await service.approveGrant(B, grant.id);
      await expect(service.approveGrant(ADMIN, grant.id)).rejects.toMatchObject({ statusCode: 409 });
    });
  });

  describe('denyGrant', () => {
    it('lets a peer deny with a reason; denied grants cannot be activated', async () => {
      const grant = await service.requestGrant(A, validRequest);
      const denied = await service.denyGrant(B, grant.id, { reason: 'Use the customer-shared HAR file instead.' });

      expect(denied).toMatchObject({ status: 'denied', approverId: 'secops-b' });
      await expect(service.activateGrant(A, grant.id)).rejects.toMatchObject({ statusCode: 409 });
    });

    it('does not let the requester deny their own grant', async () => {
      const grant = await service.requestGrant(A, validRequest);
      await expect(service.denyGrant(A, grant.id, { reason: 'nevermind' })).rejects.toMatchObject({
        code: 'BREAK_GLASS_SELF_DECISION',
      });
    });

    it('requires a reason', async () => {
      const grant = await service.requestGrant(A, validRequest);
      await expect(service.denyGrant(B, grant.id, {})).rejects.toMatchObject({ statusCode: 400 });
    });
  });

  describe('activateGrant', () => {
    it('issues a signed, read-only, workspace-scoped token with exp = activation + TTL', async () => {
      const { issued } = await activeGrant();
      const claims = jwt.verify(issued.token, TEST_BREAK_GLASS_SECRET, {
        audience: BREAK_GLASS_TOKEN_AUDIENCE,
        issuer: BREAK_GLASS_TOKEN_ISSUER,
        clockTimestamp: Math.floor(now.getTime() / 1000),
      }) as Record<string, unknown>;

      expect(claims).toMatchObject({
        typ: 'break_glass',
        scope: 'forensic:read',
        ro: true,
        ws: 'ws-1',
        sub: 'secops-a',
        apr: 'secops-b',
        tkt: 'INC-4821',
      });
      expect(Number(claims.exp) - Number(claims.iat)).toBe(30 * 60);
      expect(issued.expiresAt).toBe('2026-12-19T10:30:00.000Z');
      expect(issued.header).toBe('x-break-glass-token');

      const row = store.grants[0];
      expect(row.status).toBe('active');
      expect(row.tokenHash).toBe(crypto.createHash('sha256').update(issued.token).digest('hex'));
      expect(JSON.stringify(store.platformAudit)).not.toContain(issued.token);
    });

    it('is one-time: a consumed approval cannot mint a second token (no renewal)', async () => {
      const { grant } = await activeGrant();
      await expect(service.activateGrant(A, grant.id)).rejects.toMatchObject({
        statusCode: 409,
        code: 'BREAK_GLASS_APPROVAL_CONSUMED',
      });
    });

    it('can only be activated by the requester', async () => {
      const grant = await service.requestGrant(A, validRequest);
      await service.approveGrant(B, grant.id);
      await expect(service.activateGrant(B, grant.id)).rejects.toMatchObject({
        code: 'BREAK_GLASS_NOT_REQUESTER',
      });
    });

    it('rejects activation when the approved fields were tampered with after sign-off', async () => {
      const grant = await service.requestGrant(A, validRequest);
      await service.approveGrant(B, grant.id);
      store.grants[0].workspaceId = 'ws-2';

      await expect(service.activateGrant(A, grant.id)).rejects.toMatchObject({
        code: 'BREAK_GLASS_APPROVAL_INVALID',
      });
    });

    it('rejects activation once the approval window lapses', async () => {
      const grant = await service.requestGrant(A, validRequest);
      await service.approveGrant(B, grant.id);
      advance(61);
      await expect(service.activateGrant(A, grant.id)).rejects.toMatchObject({
        code: 'BREAK_GLASS_GRANT_EXPIRED',
      });
    });

    it('notifies the workspace owner and writes a customer-visible workspace audit entry', async () => {
      await activeGrant();
      expect(notifier).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: 'ws-1', grant: expect.objectContaining({ status: 'active' }) }),
      );
      expect(store.workspaceAudit[0]).toMatchObject({
        workspaceId: 'ws-1',
        action: 'platform.break_glass.activated',
      });
    });

    it('skips owner notification when the grant opted out', async () => {
      await activeGrant({ notifyOwner: false });
      expect(notifier).not.toHaveBeenCalled();
    });

    it('does not fail activation when the notifier throws', async () => {
      notifier.mockRejectedValueOnce(new Error('smtp down'));
      await expect(activeGrant()).resolves.toBeDefined();
    });
  });

  describe('verifyToken', () => {
    const req = { userId: 'secops-a', workspaceId: 'ws-1', method: 'GET' };

    it('accepts the token for GET on the granted workspace', async () => {
      const { issued, grant } = await activeGrant();
      const ctx = await service.verifyToken(issued.token, req);
      expect(ctx).toMatchObject({
        grantId: grant.id,
        workspaceId: 'ws-1',
        requesterId: 'secops-a',
        approverId: 'secops-b',
        ticketReference: 'INC-4821',
      });
    });

    it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('rejects %s (read-only)', async (method) => {
      const { issued } = await activeGrant();
      await expect(service.verifyToken(issued.token, { ...req, method })).rejects.toMatchObject({
        statusCode: 403,
        code: 'BREAK_GLASS_READ_ONLY',
      });
    });

    it('rejects use against another workspace', async () => {
      const { issued } = await activeGrant();
      await expect(service.verifyToken(issued.token, { ...req, workspaceId: 'ws-2' })).rejects.toMatchObject({
        code: 'BREAK_GLASS_WORKSPACE_MISMATCH',
      });
    });

    it('rejects use by anyone other than the requester (including the approver)', async () => {
      const { issued } = await activeGrant();
      await expect(service.verifyToken(issued.token, { ...req, userId: 'secops-b' })).rejects.toMatchObject({
        code: 'BREAK_GLASS_TOKEN_SUBJECT_MISMATCH',
      });
    });

    it('requires a token', async () => {
      await expect(service.verifyToken(undefined, req)).rejects.toMatchObject({
        statusCode: 401,
        code: 'BREAK_GLASS_TOKEN_REQUIRED',
      });
    });

    it('expires at the approved TTL and marks the grant expired', async () => {
      const { issued } = await activeGrant({ ttlMinutes: 15 });
      advance(14);
      await expect(service.verifyToken(issued.token, req)).resolves.toBeDefined();
      advance(1);
      await expect(service.verifyToken(issued.token, req)).rejects.toMatchObject({
        code: 'BREAK_GLASS_TOKEN_EXPIRED',
      });
      await service.expireStaleGrants();
      expect(store.grants[0].status).toBe('expired');
    });

    it('stops working immediately after revocation', async () => {
      const { issued, grant } = await activeGrant();
      await service.revokeGrant(A, grant.id, { reason: 'Incident resolved' });
      await expect(service.verifyToken(issued.token, req)).rejects.toMatchObject({
        code: 'BREAK_GLASS_GRANT_INACTIVE',
      });
    });

    it('rejects a token signed with a different key', async () => {
      const { issued } = await activeGrant();
      const decoded = jwt.decode(issued.token) as Record<string, unknown>;
      const forged = jwt.sign(decoded, 'some-other-secret-that-is-long-enough!!');
      await expect(service.verifyToken(forged, req)).rejects.toMatchObject({ code: 'BREAK_GLASS_TOKEN_INVALID' });
    });

    it('rejects a correctly signed token that exceeds the 60 minute hard cap', async () => {
      const { issued } = await activeGrant();
      const decoded = jwt.decode(issued.token) as Record<string, number>;
      const stretched = jwt.sign({ ...decoded, exp: decoded.iat + 61 * 60 }, TEST_BREAK_GLASS_SECRET);
      await expect(service.verifyToken(stretched, req)).rejects.toMatchObject({ code: 'BREAK_GLASS_TOKEN_INVALID' });
    });

    it('rejects a re-minted token whose hash does not match the one issued', async () => {
      const { issued } = await activeGrant();
      const decoded = jwt.decode(issued.token) as Record<string, number>;
      const reminted = jwt.sign({ ...decoded, exp: decoded.exp - 60 }, TEST_BREAK_GLASS_SECRET);
      await expect(service.verifyToken(reminted, req)).rejects.toMatchObject({ code: 'BREAK_GLASS_TOKEN_INVALID' });
    });

    it('rejects the token when the grant row was tampered with after issue', async () => {
      const { issued } = await activeGrant();
      store.grants[0].ticketReference = 'INC-9999';
      await expect(service.verifyToken(issued.token, req)).rejects.toMatchObject({ code: 'BREAK_GLASS_TOKEN_INVALID' });
    });
  });

  describe('recordQuery', () => {
    it('writes a PlatformAuditLog row per query and bumps the grant counters', async () => {
      const { issued } = await activeGrant();
      const ctx = await service.verifyToken(issued.token, { userId: 'secops-a', workspaceId: 'ws-1', method: 'GET' });

      await service.recordQuery(ctx, {
        method: 'GET',
        route: '/secops/forensics/workspaces/:workspaceId/config',
        url: '/secops/forensics/workspaces/ws-1/config',
        params: { workspaceId: 'ws-1' },
        requestId: 'req-1',
      });

      const entry = store.platformAudit.find((r) => r.action === 'break_glass.query');
      expect(entry).toMatchObject({
        actorUserId: 'secops-a',
        targetType: 'workspace',
        targetId: 'ws-1',
        metadata: expect.objectContaining({
          grantId: ctx.grantId,
          ticketReference: 'INC-4821',
          approverId: 'secops-b',
          route: '/secops/forensics/workspaces/:workspaceId/config',
          requestId: 'req-1',
        }),
      });
      expect(store.grants[0].queryCount).toBe(1);

      const trail = await service.getGrantAuditTrail(ctx.grantId);
      expect(trail.map((r) => r.action)).toEqual(
        expect.arrayContaining(['break_glass.requested', 'break_glass.approved', 'break_glass.activated', 'break_glass.query']),
      );
    });

    it('records rejected queries without throwing when the audit write fails', async () => {
      fake.platformAuditLog.create.mockRejectedValueOnce(new Error('db down'));
      await expect(
        service.recordRejectedQuery('secops-a', 'ws-1', { method: 'GET', route: '/x', url: '/x' }, 'BREAK_GLASS_TOKEN_INVALID'),
      ).resolves.toBeUndefined();
    });
  });

  describe('revokeGrant', () => {
    it('lets the approver revoke', async () => {
      const { grant } = await activeGrant();
      const revoked = await service.revokeGrant(B, grant.id, { reason: 'Scope creep' });
      expect(revoked).toMatchObject({ status: 'revoked', revokedById: 'secops-b' });
    });

    it('forbids uninvolved secops engineers but allows platform admins', async () => {
      store.users.push({ id: 'secops-d', email: 'd@platform.test', platformRole: 'secops' });
      const { grant } = await activeGrant();
      await expect(service.revokeGrant({ id: 'secops-d' }, grant.id, { reason: 'why not' })).rejects.toMatchObject({
        code: 'BREAK_GLASS_REVOKE_FORBIDDEN',
      });
      await expect(service.revokeGrant(ADMIN, grant.id, { reason: 'Policy review' })).resolves.toMatchObject({
        status: 'revoked',
      });
    });

    it('cannot revoke a closed grant', async () => {
      const grant = await service.requestGrant(A, validRequest);
      await service.denyGrant(B, grant.id, { reason: 'Not needed' });
      await expect(service.revokeGrant(A, grant.id, { reason: 'cleanup' })).rejects.toMatchObject({
        code: 'BREAK_GLASS_INVALID_STATE',
      });
    });
  });

  describe('listGrants / expireStaleGrants', () => {
    it('expires lapsed requests before listing', async () => {
      await service.requestGrant(A, validRequest);
      advance(120);
      const grants = await service.listGrants({});
      expect(grants[0].status).toBe('expired');
      expect(store.grants[0].status).toBe('expired');
    });
  });
});
