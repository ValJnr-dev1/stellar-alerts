import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import type { Prisma, PrismaClient } from '../../../generated/prisma/client';
import { prisma as defaultPrisma } from '../../lib/prisma';
import { env } from '../../config/env';
import { createLogger } from '../../lib/logger';
import {
  AppError,
  AuthenticationError,
  AuthorizationError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from '../../lib/errors';
import { resolveEffectivePlatformRole } from '../../middleware/workspace-auth.middleware';
import type { PlatformRole } from '../workspaces/workspace-permissions';

/**
 * Break-glass forensic access (#1160).
 *
 * Platform staff have no standing access to customer workspaces. To inspect a
 * tenant during an incident a staff member (the requester) files a grant with
 * a ticket reference, the target workspace and a justification. A different
 * platform-role peer (the approver) signs it off. The requester then
 * activates the approval exactly once and receives a signed, read-only token
 * scoped to that workspace, valid for the approved TTL (15-60 minutes, never
 * more than 60). Tokens cannot be renewed: more time means a new grant and a
 * new approval.
 *
 * Every forensic query made under a token is written to PlatformAuditLog
 * before the query runs; if the audit write fails, the query is refused.
 */

const log = createLogger({ module: 'BreakGlassService' });

export const BREAK_GLASS_MIN_TTL_MINUTES = 15;
export const BREAK_GLASS_MAX_TTL_MINUTES = 60;
export const BREAK_GLASS_TOKEN_HEADER = 'x-break-glass-token';
export const BREAK_GLASS_TOKEN_AUDIENCE = 'stellar-alerts:break-glass';
export const BREAK_GLASS_TOKEN_ISSUER = 'stellar-alerts';
export const BREAK_GLASS_TOKEN_SCOPE = 'forensic:read';
const BREAK_GLASS_TOKEN_TYPE = 'break_glass';
const APPROVAL_SIGNATURE_VERSION = 'bg-approval-v1';
const READ_ONLY_METHODS = new Set(['GET', 'HEAD']);
const STAFF_ROLES: readonly PlatformRole[] = ['secops', 'platform_admin'];

export type BreakGlassStatus = 'pending' | 'approved' | 'active' | 'denied' | 'expired' | 'revoked';
const OPEN_STATUSES: readonly BreakGlassStatus[] = ['pending', 'approved', 'active'];

export const createBreakGlassGrantSchema = z.object({
  ticketReference: z
    .string()
    .trim()
    .min(3)
    .max(128)
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9._:#/-]*$/,
      'Ticket reference may only contain letters, digits and . _ : # / -',
    ),
  workspaceId: z.string().trim().min(1).max(64),
  justification: z.string().trim().min(20).max(2000),
  ttlMinutes: z.coerce
    .number()
    .int()
    .min(BREAK_GLASS_MIN_TTL_MINUTES)
    .max(BREAK_GLASS_MAX_TTL_MINUTES),
  notifyOwner: z.boolean().optional(),
});
export type CreateBreakGlassGrantInput = z.input<typeof createBreakGlassGrantSchema>;

export const breakGlassReasonSchema = z.object({
  reason: z.string().trim().min(3).max(1000),
});

export interface BreakGlassActor {
  id: string;
  email?: string | null;
  /** The actor's effective platform role, when already resolved by a route guard. */
  platformRole?: PlatformRole;
}

export interface BreakGlassGrantRecord {
  id: string;
  requesterId: string;
  approverId: string | null;
  workspaceId: string;
  ticketReference: string;
  justification: string;
  ttlMinutes: number;
  status: string;
  notifyOwner: boolean;
  approvalSignature: string | null;
  tokenId: string | null;
  tokenHash: string | null;
  requestExpiresAt: Date;
  approvedAt: Date | null;
  activatedAt: Date | null;
  expiresAt: Date | null;
  deniedAt: Date | null;
  denialReason: string | null;
  revokedAt: Date | null;
  revokedById: string | null;
  revocationReason: string | null;
  queryCount: number;
  lastQueryAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Client-facing view of a grant. Never includes the token hash or signature. */
export interface BreakGlassGrantDTO {
  id: string;
  requesterId: string;
  approverId: string | null;
  workspaceId: string;
  ticketReference: string;
  justification: string;
  ttlMinutes: number;
  status: BreakGlassStatus;
  notifyOwner: boolean;
  requestExpiresAt: string;
  approvedAt: string | null;
  activatedAt: string | null;
  expiresAt: string | null;
  deniedAt: string | null;
  denialReason: string | null;
  revokedAt: string | null;
  revokedById: string | null;
  revocationReason: string | null;
  queryCount: number;
  lastQueryAt: string | null;
  createdAt: string;
}

export interface BreakGlassTokenClaims {
  typ: typeof BREAK_GLASS_TOKEN_TYPE;
  gid: string;
  ws: string;
  scope: typeof BREAK_GLASS_TOKEN_SCOPE;
  ro: true;
  tkt: string;
  apr: string;
  sub: string;
  jti: string;
  iat: number;
  exp: number;
  aud: string;
  iss: string;
}

/** Verified break-glass session attached to a forensic request. */
export interface BreakGlassContext {
  grantId: string;
  tokenId: string;
  workspaceId: string;
  requesterId: string;
  approverId: string;
  ticketReference: string;
  expiresAt: Date;
}

export interface BreakGlassQueryRecord {
  method: string;
  route: string;
  url: string;
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  requestId?: string;
  ip?: string;
  userAgent?: string;
}

export interface BreakGlassOwnerNotification {
  grant: BreakGlassGrantDTO;
  workspaceId: string;
}

export type BreakGlassOwnerNotifier = (notification: BreakGlassOwnerNotification) => Promise<void>;

export interface BreakGlassServiceOptions {
  prisma?: PrismaClient;
  /** Returns the HMAC key; read lazily so tests and rotations see the current value. */
  secret?: () => string | undefined;
  /** Session JWT key; the break-glass secret must never equal it. */
  sessionSecret?: () => string | undefined;
  now?: () => Date;
  requestTtlMinutes?: number;
  notifyOwnerDefault?: boolean;
  notifier?: BreakGlassOwnerNotifier;
  roleResolver?: (userId: string, email?: string | null) => Promise<PlatformRole>;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

function toIso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function isBreakGlassStatus(value: string): value is BreakGlassStatus {
  return ['pending', 'approved', 'active', 'denied', 'expired', 'revoked'].includes(value);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Default owner notifier: emails every active Owner of the workspace through
 * the existing email service. Best-effort: failures are logged, never thrown.
 */
export function createEmailOwnerNotifier(client: PrismaClient = defaultPrisma): BreakGlassOwnerNotifier {
  return async ({ grant, workspaceId }) => {
    const owners = await client.workspaceMember.findMany({
      where: { workspaceId, membershipRole: 'owner', status: 'active' },
      select: { user: { select: { email: true } } },
    });
    if (owners.length === 0) return;

    const { emailService } = await import('../../services/email.service');
    const subject = `Stellar Alerts: temporary read-only support access to your workspace (${grant.ticketReference})`;
    const text = [
      'A Stellar Alerts platform engineer has been granted temporary, read-only access to your workspace',
      'to investigate a support or security incident. The access was approved by a second engineer,',
      'expires automatically, and every query made with it is recorded in our audit log.',
      '',
      `Ticket reference: ${grant.ticketReference}`,
      `Workspace: ${workspaceId}`,
      `Access starts: ${grant.activatedAt ?? 'now'}`,
      `Access expires: ${grant.expiresAt ?? 'unknown'}`,
      '',
      'If you did not expect this, reply to your support ticket or contact security.',
    ].join('\n');
    const html = `<pre>${escapeHtml(text)}</pre>`;

    for (const owner of owners) {
      const to = owner.user?.email;
      if (!to) continue;
      try {
        await emailService.sendRawEmail({ to, subject, html, text });
      } catch (err: unknown) {
        log.warn(
          { grantId: grant.id, err: err instanceof Error ? err.message : String(err) },
          'Failed to notify workspace owner of break-glass access',
        );
      }
    }
  };
}

export class BreakGlassService {
  private readonly prisma: PrismaClient;
  private readonly getSecret: () => string | undefined;
  private readonly getSessionSecret: () => string | undefined;
  private readonly now: () => Date;
  private readonly requestTtlMinutes: number;
  private readonly notifyOwnerDefault: boolean;
  private readonly notifier: BreakGlassOwnerNotifier;
  private readonly roleResolver: (userId: string, email?: string | null) => Promise<PlatformRole>;

  constructor(options: BreakGlassServiceOptions = {}) {
    this.prisma = options.prisma ?? defaultPrisma;
    this.getSecret = options.secret ?? (() => env.BREAK_GLASS_TOKEN_SECRET);
    this.getSessionSecret = options.sessionSecret ?? (() => env.JWT_SECRET);
    this.now = options.now ?? (() => new Date());
    this.requestTtlMinutes = options.requestTtlMinutes ?? env.BREAK_GLASS_REQUEST_TTL_MINUTES;
    this.notifyOwnerDefault = options.notifyOwnerDefault ?? env.BREAK_GLASS_NOTIFY_OWNER_DEFAULT === 'true';
    this.notifier = options.notifier ?? createEmailOwnerNotifier(this.prisma);
    this.roleResolver = options.roleResolver ?? resolveEffectivePlatformRole;
  }

  /** True when a usable dedicated signing secret is configured. */
  isConfigured(): boolean {
    const secret = this.getSecret();
    return Boolean(secret && secret.length >= 32 && secret !== this.getSessionSecret());
  }

  private requireSecret(): string {
    const secret = this.getSecret();
    if (!secret || secret.length < 32 || secret === this.getSessionSecret()) {
      throw new AppError(
        503,
        'BREAK_GLASS_NOT_CONFIGURED',
        'Break-glass access is not configured on this deployment.',
      );
    }
    return secret;
  }

  // ── Grant lifecycle ────────────────────────────────────────────────────

  async requestGrant(actor: BreakGlassActor, rawInput: unknown): Promise<BreakGlassGrantDTO> {
    this.requireSecret();
    const parsed = createBreakGlassGrantSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new ValidationError('Invalid break-glass request', parsed.error.flatten());
    }
    const input = parsed.data;
    await this.assertStaff(actor, 'requester');

    const workspace = await this.prisma.workspace.findUnique({
      where: { id: input.workspaceId },
      select: { id: true },
    });
    if (!workspace) {
      throw new NotFoundError('Target workspace not found.', 'WORKSPACE_NOT_FOUND');
    }

    await this.expireStaleGrants();
    const open = await this.prisma.breakGlassGrant.findFirst({
      where: {
        requesterId: actor.id,
        workspaceId: input.workspaceId,
        status: { in: [...OPEN_STATUSES] },
      },
      select: { id: true },
    });
    if (open) {
      throw new ConflictError(
        `An open break-glass grant (${open.id}) already exists for this workspace.`,
        'BREAK_GLASS_GRANT_ALREADY_OPEN',
      );
    }

    const now = this.now();
    const grant = await this.prisma.breakGlassGrant.create({
      data: {
        requesterId: actor.id,
        workspaceId: input.workspaceId,
        ticketReference: input.ticketReference,
        justification: input.justification,
        ttlMinutes: input.ttlMinutes,
        notifyOwner: input.notifyOwner ?? this.notifyOwnerDefault,
        status: 'pending',
        requestExpiresAt: new Date(now.getTime() + this.requestTtlMinutes * 60_000),
      },
    });

    await this.audit(actor.id, 'break_glass.requested', grant, {
      ttlMinutes: grant.ttlMinutes,
      notifyOwner: grant.notifyOwner,
    });
    return this.toDTO(grant);
  }

  async approveGrant(actor: BreakGlassActor, grantId: string): Promise<BreakGlassGrantDTO> {
    const secret = this.requireSecret();
    await this.assertStaff(actor, 'approver');
    const grant = await this.loadGrant(grantId);

    if (grant.requesterId === actor.id) {
      await this.audit(actor.id, 'break_glass.approval_rejected', grant, { reason: 'self_approval' });
      throw new AuthorizationError(
        'Break-glass grants must be approved by a different platform engineer.',
        'BREAK_GLASS_SELF_APPROVAL',
      );
    }
    this.assertStatus(grant, 'pending');

    // The requester must still hold a platform role at approval time.
    const requester = await this.prisma.user.findUnique({
      where: { id: grant.requesterId },
      select: { email: true },
    });
    const requesterRole = await this.roleResolver(grant.requesterId, requester?.email);
    if (!STAFF_ROLES.includes(requesterRole)) {
      throw new AuthorizationError(
        'The requester no longer holds a platform role.',
        'BREAK_GLASS_REQUESTER_NOT_STAFF',
      );
    }

    const approvedAt = this.now();
    const approvalSignature = this.signApproval(secret, {
      grantId: grant.id,
      requesterId: grant.requesterId,
      approverId: actor.id,
      workspaceId: grant.workspaceId,
      ticketReference: grant.ticketReference,
      ttlMinutes: grant.ttlMinutes,
      approvedAt,
    });

    const result = await this.prisma.breakGlassGrant.updateMany({
      where: { id: grant.id, status: 'pending', requesterId: { not: actor.id } },
      data: { status: 'approved', approverId: actor.id, approvedAt, approvalSignature },
    });
    if (result.count !== 1) {
      throw new ConflictError('The grant was changed concurrently; reload and retry.', 'BREAK_GLASS_STATE_CONFLICT');
    }

    const updated = await this.loadGrant(grant.id);
    await this.audit(actor.id, 'break_glass.approved', updated, {});
    return this.toDTO(updated);
  }

  async denyGrant(actor: BreakGlassActor, grantId: string, rawReason: unknown): Promise<BreakGlassGrantDTO> {
    await this.assertStaff(actor, 'approver');
    const { reason } = this.parseReason(rawReason);
    const grant = await this.loadGrant(grantId);

    if (grant.requesterId === actor.id) {
      throw new AuthorizationError(
        'Requesters cannot deny their own grant; revoke it instead.',
        'BREAK_GLASS_SELF_DECISION',
      );
    }
    this.assertStatus(grant, 'pending');

    const result = await this.prisma.breakGlassGrant.updateMany({
      where: { id: grant.id, status: 'pending' },
      data: { status: 'denied', approverId: actor.id, deniedAt: this.now(), denialReason: reason },
    });
    if (result.count !== 1) {
      throw new ConflictError('The grant was changed concurrently; reload and retry.', 'BREAK_GLASS_STATE_CONFLICT');
    }

    const updated = await this.loadGrant(grant.id);
    await this.audit(actor.id, 'break_glass.denied', updated, { reason });
    return this.toDTO(updated);
  }

  /**
   * Consumes the approval (one-time) and issues the read-only token. Only the
   * requester may activate; the token is returned exactly once.
   */
  async activateGrant(
    actor: BreakGlassActor,
    grantId: string,
  ): Promise<{ token: string; tokenType: 'BreakGlass'; header: string; expiresAt: string; grant: BreakGlassGrantDTO }> {
    const secret = this.requireSecret();
    await this.assertStaff(actor, 'requester');
    const grant = await this.loadGrant(grantId);

    if (grant.requesterId !== actor.id) {
      throw new AuthorizationError('Only the requester can activate this grant.', 'BREAK_GLASS_NOT_REQUESTER');
    }
    if (grant.status === 'active' || grant.tokenId) {
      throw new ConflictError(
        'This approval has already been used. Request a new grant for more access.',
        'BREAK_GLASS_APPROVAL_CONSUMED',
      );
    }
    this.assertStatus(grant, 'approved');
    if (!grant.approverId || !grant.approvedAt || !this.verifyApprovalSignature(secret, grant)) {
      throw new AuthorizationError('Approval signature is invalid.', 'BREAK_GLASS_APPROVAL_INVALID');
    }

    const now = this.now();
    const ttlMinutes = Math.min(Math.max(grant.ttlMinutes, BREAK_GLASS_MIN_TTL_MINUTES), BREAK_GLASS_MAX_TTL_MINUTES);
    const iat = Math.floor(now.getTime() / 1000);
    const exp = iat + ttlMinutes * 60;
    const expiresAt = new Date(exp * 1000);
    const tokenId = crypto.randomUUID();

    const claims: Omit<BreakGlassTokenClaims, 'aud' | 'iss'> = {
      typ: BREAK_GLASS_TOKEN_TYPE,
      gid: grant.id,
      ws: grant.workspaceId,
      scope: BREAK_GLASS_TOKEN_SCOPE,
      ro: true,
      tkt: grant.ticketReference,
      apr: grant.approverId,
      sub: grant.requesterId,
      jti: tokenId,
      iat,
      exp,
    };
    const token = jwt.sign(claims, secret, {
      algorithm: 'HS256',
      audience: BREAK_GLASS_TOKEN_AUDIENCE,
      issuer: BREAK_GLASS_TOKEN_ISSUER,
    });

    const result = await this.prisma.breakGlassGrant.updateMany({
      where: { id: grant.id, status: 'approved', tokenId: null },
      data: {
        status: 'active',
        activatedAt: now,
        expiresAt,
        tokenId,
        tokenHash: sha256Hex(token),
      },
    });
    if (result.count !== 1) {
      throw new ConflictError(
        'This approval has already been used. Request a new grant for more access.',
        'BREAK_GLASS_APPROVAL_CONSUMED',
      );
    }

    const updated = await this.loadGrant(grant.id);
    const dto = this.toDTO(updated);
    await this.audit(actor.id, 'break_glass.activated', updated, { tokenId, expiresAt: expiresAt.toISOString() });
    await this.recordWorkspaceAudit(updated, actor.id);

    if (updated.notifyOwner) {
      this.notifier({ grant: dto, workspaceId: updated.workspaceId }).catch((err: unknown) => {
        log.warn(
          { grantId: updated.id, err: err instanceof Error ? err.message : String(err) },
          'Break-glass owner notification failed',
        );
      });
    }

    return {
      token,
      tokenType: 'BreakGlass',
      header: BREAK_GLASS_TOKEN_HEADER,
      expiresAt: expiresAt.toISOString(),
      grant: dto,
    };
  }

  async revokeGrant(actor: BreakGlassActor, grantId: string, rawReason: unknown): Promise<BreakGlassGrantDTO> {
    const role = await this.assertStaff(actor, 'revoker');
    const { reason } = this.parseReason(rawReason);
    const grant = await this.loadGrant(grantId);

    const isParty = grant.requesterId === actor.id || grant.approverId === actor.id;
    if (!isParty && role !== 'platform_admin') {
      throw new AuthorizationError(
        'Only the requester, the approver or a platform admin can revoke this grant.',
        'BREAK_GLASS_REVOKE_FORBIDDEN',
      );
    }
    const status = this.effectiveStatus(grant);
    if (!OPEN_STATUSES.includes(status)) {
      throw new ConflictError(`Grant is already ${status}.`, 'BREAK_GLASS_INVALID_STATE');
    }

    const result = await this.prisma.breakGlassGrant.updateMany({
      where: { id: grant.id, status: { in: [...OPEN_STATUSES] } },
      data: { status: 'revoked', revokedAt: this.now(), revokedById: actor.id, revocationReason: reason },
    });
    if (result.count !== 1) {
      throw new ConflictError('The grant was changed concurrently; reload and retry.', 'BREAK_GLASS_STATE_CONFLICT');
    }

    const updated = await this.loadGrant(grant.id);
    await this.audit(actor.id, 'break_glass.revoked', updated, { reason });
    return this.toDTO(updated);
  }

  async getGrant(grantId: string): Promise<BreakGlassGrantDTO> {
    return this.toDTO(await this.loadGrant(grantId));
  }

  async listGrants(filter: { status?: string; workspaceId?: string; limit?: number } = {}): Promise<BreakGlassGrantDTO[]> {
    await this.expireStaleGrants();
    const take = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const grants = await this.prisma.breakGlassGrant.findMany({
      where: {
        ...(filter.status ? { status: filter.status } : {}),
        ...(filter.workspaceId ? { workspaceId: filter.workspaceId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take,
    });
    return grants.map((grant) => this.toDTO(grant));
  }

  /** Audit trail (lifecycle + every query) for one grant, newest first. */
  async getGrantAuditTrail(grantId: string, limit = 200) {
    await this.loadGrant(grantId);
    return this.prisma.platformAuditLog.findMany({
      where: { metadata: { path: ['grantId'], equals: grantId } },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 1000),
    });
  }

  /** Marks lapsed pending/approved grants and past-TTL active grants as expired. */
  async expireStaleGrants(): Promise<number> {
    const now = this.now();
    const [requests, sessions] = await Promise.all([
      this.prisma.breakGlassGrant.updateMany({
        where: { status: { in: ['pending', 'approved'] }, requestExpiresAt: { lte: now } },
        data: { status: 'expired' },
      }),
      this.prisma.breakGlassGrant.updateMany({
        where: { status: 'active', expiresAt: { lte: now } },
        data: { status: 'expired' },
      }),
    ]);
    return requests.count + sessions.count;
  }

  // ── Token verification & query auditing ────────────────────────────────

  /**
   * Validates a break-glass token for one forensic request. Enforces the
   * signature, audience, read-only scope, 60 minute hard cap, binding to the
   * authenticated requester and target workspace, and the live grant state
   * (so revocation takes effect immediately).
   */
  async verifyToken(
    rawToken: string | undefined,
    request: { userId: string; workspaceId: string; method: string },
  ): Promise<BreakGlassContext> {
    const secret = this.requireSecret();

    if (!READ_ONLY_METHODS.has(request.method.toUpperCase())) {
      throw new AuthorizationError('Break-glass tokens are read-only.', 'BREAK_GLASS_READ_ONLY');
    }
    if (!rawToken) {
      throw new AuthenticationError('A break-glass token is required.', 'BREAK_GLASS_TOKEN_REQUIRED');
    }

    let claims: BreakGlassTokenClaims;
    try {
      const decoded = jwt.verify(rawToken, secret, {
        algorithms: ['HS256'],
        audience: BREAK_GLASS_TOKEN_AUDIENCE,
        issuer: BREAK_GLASS_TOKEN_ISSUER,
        clockTimestamp: Math.floor(this.now().getTime() / 1000),
      });
      if (typeof decoded === 'string') throw new Error('unexpected string payload');
      claims = decoded as BreakGlassTokenClaims;
    } catch (err: unknown) {
      const expired = err instanceof jwt.TokenExpiredError;
      throw new AuthenticationError(
        expired ? 'Break-glass token has expired. Request a new grant.' : 'Invalid break-glass token.',
        expired ? 'BREAK_GLASS_TOKEN_EXPIRED' : 'BREAK_GLASS_TOKEN_INVALID',
      );
    }

    if (
      claims.typ !== BREAK_GLASS_TOKEN_TYPE ||
      claims.scope !== BREAK_GLASS_TOKEN_SCOPE ||
      claims.ro !== true ||
      typeof claims.gid !== 'string' ||
      typeof claims.jti !== 'string' ||
      typeof claims.iat !== 'number' ||
      typeof claims.exp !== 'number'
    ) {
      throw new AuthenticationError('Invalid break-glass token.', 'BREAK_GLASS_TOKEN_INVALID');
    }
    if (claims.exp - claims.iat > BREAK_GLASS_MAX_TTL_MINUTES * 60) {
      throw new AuthenticationError('Break-glass token exceeds the maximum lifetime.', 'BREAK_GLASS_TOKEN_INVALID');
    }
    if (claims.sub !== request.userId) {
      throw new AuthorizationError('Break-glass token was issued to another user.', 'BREAK_GLASS_TOKEN_SUBJECT_MISMATCH');
    }
    if (claims.ws !== request.workspaceId) {
      throw new AuthorizationError(
        'Break-glass token is not scoped to this workspace.',
        'BREAK_GLASS_WORKSPACE_MISMATCH',
      );
    }

    const grant = await this.prisma.breakGlassGrant.findUnique({ where: { id: claims.gid } });
    if (!grant || !grant.tokenId || !grant.tokenHash) {
      throw new AuthenticationError('Invalid break-glass token.', 'BREAK_GLASS_TOKEN_INVALID');
    }
    if (grant.tokenId !== claims.jti || !safeEqualHex(grant.tokenHash, sha256Hex(rawToken))) {
      throw new AuthenticationError('Invalid break-glass token.', 'BREAK_GLASS_TOKEN_INVALID');
    }
    if (
      grant.workspaceId !== claims.ws ||
      grant.requesterId !== claims.sub ||
      !grant.approverId ||
      grant.approverId === grant.requesterId ||
      grant.approverId !== claims.apr ||
      !this.verifyApprovalSignature(secret, grant)
    ) {
      throw new AuthenticationError('Break-glass grant integrity check failed.', 'BREAK_GLASS_TOKEN_INVALID');
    }

    const now = this.now();
    if (grant.status === 'active' && grant.expiresAt && grant.expiresAt.getTime() <= now.getTime()) {
      await this.prisma.breakGlassGrant.updateMany({
        where: { id: grant.id, status: 'active' },
        data: { status: 'expired' },
      });
      throw new AuthenticationError('Break-glass token has expired. Request a new grant.', 'BREAK_GLASS_TOKEN_EXPIRED');
    }
    if (grant.status !== 'active') {
      throw new AuthenticationError(`Break-glass grant is ${grant.status}.`, 'BREAK_GLASS_GRANT_INACTIVE');
    }

    return {
      grantId: grant.id,
      tokenId: grant.tokenId,
      workspaceId: grant.workspaceId,
      requesterId: grant.requesterId,
      approverId: grant.approverId,
      ticketReference: grant.ticketReference,
      expiresAt: grant.expiresAt ?? new Date(claims.exp * 1000),
    };
  }

  /**
   * Writes the PlatformAuditLog row for a forensic query. Called BEFORE the
   * query runs; callers must refuse the query if this throws.
   */
  async recordQuery(context: BreakGlassContext, query: BreakGlassQueryRecord): Promise<void> {
    const now = this.now();
    await this.prisma.$transaction([
      this.prisma.platformAuditLog.create({
        data: {
          actorUserId: context.requesterId,
          action: 'break_glass.query',
          targetType: 'workspace',
          targetId: context.workspaceId,
          metadata: {
            grantId: context.grantId,
            tokenId: context.tokenId,
            approverId: context.approverId,
            ticketReference: context.ticketReference,
            method: query.method,
            route: query.route,
            url: query.url,
            params: (query.params ?? {}) as Prisma.InputJsonObject,
            query: (query.query ?? {}) as Prisma.InputJsonObject,
            requestId: query.requestId ?? null,
            ip: query.ip ?? null,
            userAgent: query.userAgent ?? null,
            executedAt: now.toISOString(),
          },
        },
      }),
      this.prisma.breakGlassGrant.update({
        where: { id: context.grantId },
        data: { queryCount: { increment: 1 }, lastQueryAt: now },
      }),
    ]);
  }

  /** Best-effort audit of a rejected forensic request by an authenticated user. */
  async recordRejectedQuery(
    actorUserId: string,
    workspaceId: string,
    query: BreakGlassQueryRecord,
    code: string,
  ): Promise<void> {
    try {
      await this.prisma.platformAuditLog.create({
        data: {
          actorUserId,
          action: 'break_glass.query_rejected',
          targetType: 'workspace',
          targetId: workspaceId,
          metadata: {
            code,
            method: query.method,
            route: query.route,
            url: query.url,
            requestId: query.requestId ?? null,
            ip: query.ip ?? null,
          },
        },
      });
    } catch (err: unknown) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err), code },
        'Failed to audit rejected break-glass query',
      );
    }
  }

  // ── Internals ──────────────────────────────────────────────────────────

  private async assertStaff(actor: BreakGlassActor, as: string): Promise<PlatformRole> {
    const role = actor.platformRole ?? (await this.roleResolver(actor.id, actor.email));
    if (!STAFF_ROLES.includes(role)) {
      throw new AuthorizationError(
        `A platform role (secops or platform_admin) is required to act as ${as}.`,
        'PLATFORM_ROLE_REQUIRED',
      );
    }
    return role;
  }

  private parseReason(raw: unknown): { reason: string } {
    const parsed = breakGlassReasonSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      throw new ValidationError('A reason (3-1000 characters) is required.', parsed.error.flatten());
    }
    return parsed.data;
  }

  private async loadGrant(grantId: string): Promise<BreakGlassGrantRecord> {
    const grant = await this.prisma.breakGlassGrant.findUnique({ where: { id: grantId } });
    if (!grant) {
      throw new NotFoundError('Break-glass grant not found.', 'BREAK_GLASS_GRANT_NOT_FOUND');
    }
    const effective = this.effectiveStatus(grant);
    if (effective !== grant.status) {
      await this.prisma.breakGlassGrant.updateMany({
        where: { id: grant.id, status: grant.status },
        data: { status: effective },
      });
      return { ...grant, status: effective };
    }
    return grant;
  }

  /** Status with time-based expiry applied (the stored row may lag). */
  private effectiveStatus(grant: BreakGlassGrantRecord): BreakGlassStatus {
    const status: BreakGlassStatus = isBreakGlassStatus(grant.status) ? grant.status : 'expired';
    const now = this.now().getTime();
    if ((status === 'pending' || status === 'approved') && grant.requestExpiresAt.getTime() <= now) {
      return 'expired';
    }
    if (status === 'active' && grant.expiresAt && grant.expiresAt.getTime() <= now) {
      return 'expired';
    }
    return status;
  }

  private assertStatus(grant: BreakGlassGrantRecord, expected: BreakGlassStatus): void {
    const status = this.effectiveStatus(grant);
    if (status !== expected) {
      throw new ConflictError(
        `Grant is ${status}; expected ${expected}.`,
        status === 'expired' ? 'BREAK_GLASS_GRANT_EXPIRED' : 'BREAK_GLASS_INVALID_STATE',
      );
    }
  }

  private signApproval(
    secret: string,
    fields: {
      grantId: string;
      requesterId: string;
      approverId: string;
      workspaceId: string;
      ticketReference: string;
      ttlMinutes: number;
      approvedAt: Date;
    },
  ): string {
    const canonical = JSON.stringify([
      APPROVAL_SIGNATURE_VERSION,
      fields.grantId,
      fields.requesterId,
      fields.approverId,
      fields.workspaceId,
      fields.ticketReference,
      fields.ttlMinutes,
      fields.approvedAt.toISOString(),
    ]);
    return crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  }

  private verifyApprovalSignature(secret: string, grant: BreakGlassGrantRecord): boolean {
    if (!grant.approvalSignature || !grant.approverId || !grant.approvedAt) return false;
    if (grant.approverId === grant.requesterId) return false;
    const expected = this.signApproval(secret, {
      grantId: grant.id,
      requesterId: grant.requesterId,
      approverId: grant.approverId,
      workspaceId: grant.workspaceId,
      ticketReference: grant.ticketReference,
      ttlMinutes: grant.ttlMinutes,
      approvedAt: grant.approvedAt,
    });
    return safeEqualHex(expected, grant.approvalSignature);
  }

  private async audit(
    actorUserId: string,
    action: string,
    grant: BreakGlassGrantRecord,
    extra: Record<string, string | number | boolean | null>,
  ): Promise<void> {
    await this.prisma.platformAuditLog.create({
      data: {
        actorUserId,
        action,
        targetType: 'break_glass_grant',
        targetId: grant.id,
        metadata: {
          grantId: grant.id,
          workspaceId: grant.workspaceId,
          requesterId: grant.requesterId,
          approverId: grant.approverId,
          ticketReference: grant.ticketReference,
          status: grant.status,
          ...extra,
        },
      },
    });
  }

  /** Customer-visible trail: the workspace's own audit log records the access window. */
  private async recordWorkspaceAudit(grant: BreakGlassGrantRecord, actorUserId: string): Promise<void> {
    try {
      await this.prisma.workspaceAuditLog.create({
        data: {
          workspaceId: grant.workspaceId,
          actorUserId,
          action: 'platform.break_glass.activated',
          targetType: 'break_glass_grant',
          targetId: grant.id,
          metadata: {
            ticketReference: grant.ticketReference,
            readOnly: true,
            expiresAt: toIso(grant.expiresAt),
          },
        },
      });
    } catch (err: unknown) {
      log.warn(
        { grantId: grant.id, err: err instanceof Error ? err.message : String(err) },
        'Failed to write workspace audit entry for break-glass activation',
      );
    }
  }

  toDTO(grant: BreakGlassGrantRecord): BreakGlassGrantDTO {
    return {
      id: grant.id,
      requesterId: grant.requesterId,
      approverId: grant.approverId,
      workspaceId: grant.workspaceId,
      ticketReference: grant.ticketReference,
      justification: grant.justification,
      ttlMinutes: grant.ttlMinutes,
      status: this.effectiveStatus(grant),
      notifyOwner: grant.notifyOwner,
      requestExpiresAt: grant.requestExpiresAt.toISOString(),
      approvedAt: toIso(grant.approvedAt),
      activatedAt: toIso(grant.activatedAt),
      expiresAt: toIso(grant.expiresAt),
      deniedAt: toIso(grant.deniedAt),
      denialReason: grant.denialReason,
      revokedAt: toIso(grant.revokedAt),
      revokedById: grant.revokedById,
      revocationReason: grant.revocationReason,
      queryCount: grant.queryCount,
      lastQueryAt: toIso(grant.lastQueryAt),
      createdAt: grant.createdAt.toISOString(),
    };
  }
}

export const breakGlassService = new BreakGlassService();
