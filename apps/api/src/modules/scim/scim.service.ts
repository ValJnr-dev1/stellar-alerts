import crypto from 'crypto';
import { prisma } from '../../lib/prisma';
import { redisCache } from '../../lib/redis';
import { revokeFamily } from '../../lib/session-manager';

export const SCIM_CONTENT_TYPE = 'application/scim+json; charset=utf-8';
export const SCIM_SCHEMA_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
export const SCIM_SCHEMA_GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
export const SCIM_SCHEMA_LIST_RESPONSE = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
export const SCIM_SCHEMA_PATCH_OP = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
export const SCIM_SCHEMA_ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';

export type WorkspaceRole = 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER';

const VALID_ROLES = new Set<WorkspaceRole>(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER']);
const ROLE_PRIORITY: Record<WorkspaceRole, number> = {
  VIEWER: 1,
  MEMBER: 2,
  ADMIN: 3,
  OWNER: 4,
};

const USER_REVOCATION_TTL_SECONDS = 30 * 24 * 60 * 60;

export class ScimError extends Error {
  readonly status: number;
  readonly scimType?: string;

  constructor(status: number, detail: string, scimType?: string) {
    super(detail);
    this.name = 'ScimError';
    this.status = status;
    this.scimType = scimType;
  }

  toResponse() {
    return {
      schemas: [SCIM_SCHEMA_ERROR],
      status: String(this.status),
      ...(this.scimType ? { scimType: this.scimType } : {}),
      detail: this.message,
    };
  }
}

export interface ScimUserPayload {
  schemas?: string[];
  externalId?: string;
  userName?: string;
  displayName?: string;
  name?: { formatted?: string; givenName?: string; familyName?: string };
  emails?: Array<{ value: string; primary?: boolean; type?: string }>;
  active?: boolean;
  roles?: Array<{ value: string; primary?: boolean }>;
}

export interface ScimGroupPayload {
  schemas?: string[];
  externalId?: string;
  displayName?: string;
  members?: Array<{ value: string; display?: string }>;
  mappedRole?: WorkspaceRole;
}

export interface ScimPatchOpPayload {
  schemas?: string[];
  Operations: Array<{
    op: 'add' | 'replace' | 'remove' | string;
    path?: string;
    value?: unknown;
  }>;
}

export interface ScimFilterClause {
  attribute: string;
  operator: 'eq' | 'co' | 'sw' | 'pr';
  value?: string | boolean;
}

function hashScimToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function userRevokedCacheKey(userId: string): string {
  return `auth:user_revoked:${userId}`;
}

/**
 * Safely parses RFC 7644 SCIM filter expressions such as:
 *   userName eq "alice@example.com"
 *   externalId eq "okta-123" and active eq true
 */
export function parseScimFilter(rawFilter?: string): ScimFilterClause[] {
  if (!rawFilter || !rawFilter.trim()) return [];
  const clauses: ScimFilterClause[] = [];
  const segments = rawFilter.trim().split(/\s+and\s+/i);

  for (const seg of segments) {
    const trimmed = seg.trim();
    const presenceMatch = /^([a-zA-Z0-9_.:-]+)\s+pr$/i.exec(trimmed);
    if (presenceMatch) {
      clauses.push({ attribute: presenceMatch[1].toLowerCase(), operator: 'pr' });
      continue;
    }

    const exprMatch = /^([a-zA-Z0-9_.:-]+)\s+(eq|co|sw)\s+(?:"([^"]*)"|'([^']*)'|(true|false)|([^\s]+))$/i.exec(trimmed);
    if (!exprMatch) {
      throw new ScimError(400, `Unsupported SCIM filter expression: "${trimmed}"`, 'invalidFilter');
    }

    const attribute = exprMatch[1].toLowerCase();
    const operator = exprMatch[2].toLowerCase() as 'eq' | 'co' | 'sw';
    const rawValue = exprMatch[3] ?? exprMatch[4] ?? exprMatch[5] ?? exprMatch[6] ?? '';
    const value =
      rawValue.toLowerCase() === 'true'
        ? true
        : rawValue.toLowerCase() === 'false'
          ? false
          : rawValue;

    clauses.push({ attribute, operator, value });
  }

  return clauses;
}

function matchesFilter(target: Record<string, unknown>, clauses: ScimFilterClause[]): boolean {
  for (const clause of clauses) {
    const attrKey = clause.attribute.split('.').pop() ?? clause.attribute;
    const candidate = target[clause.attribute] ?? target[attrKey];

    if (clause.operator === 'pr') {
      if (candidate === undefined || candidate === null || candidate === '') return false;
      continue;
    }

    if (typeof clause.value === 'boolean') {
      if (Boolean(candidate) !== clause.value) return false;
      continue;
    }

    const candidateStr = String(candidate ?? '').toLowerCase();
    const expectedStr = String(clause.value ?? '').toLowerCase();
    if (clause.operator === 'eq' && candidateStr !== expectedStr) return false;
    if (clause.operator === 'co' && !candidateStr.includes(expectedStr)) return false;
    if (clause.operator === 'sw' && !candidateStr.startsWith(expectedStr)) return false;
  }
  return true;
}

function extractEmail(payload: ScimUserPayload): string {
  const emailFromList =
    payload.emails?.find((e) => e.primary)?.value ?? payload.emails?.[0]?.value;
  const email = (emailFromList || payload.userName || '').trim().toLowerCase();
  if (!email || !email.includes('@')) {
    throw new ScimError(400, 'A valid email address (userName or emails[0].value) is required.', 'invalidValue');
  }
  return email;
}

function extractDisplayName(payload: ScimUserPayload, fallbackEmail: string): string {
  if (payload.displayName?.trim()) return payload.displayName.trim();
  if (payload.name?.formatted?.trim()) return payload.name.formatted.trim();
  const combined = [payload.name?.givenName, payload.name?.familyName]
    .filter(Boolean)
    .join(' ')
    .trim();
  return combined || fallbackEmail.split('@')[0];
}

function inferRoleFromGroupName(displayName: string): WorkspaceRole {
  const lower = displayName.toLowerCase();
  if (lower.includes('owner')) return 'OWNER';
  if (lower.includes('admin')) return 'ADMIN';
  if (lower.includes('viewer') || lower.includes('readonly') || lower.includes('read-only')) return 'VIEWER';
  return 'MEMBER';
}

function normalizeRole(role?: string | null): WorkspaceRole {
  const upper = (role || 'MEMBER').toUpperCase() as WorkspaceRole;
  return VALID_ROLES.has(upper) ? upper : 'MEMBER';
}

export class ScimService {
  private readonly prismaClient = prisma as any;

  /**
   * Generates a new workspace-scoped SCIM bearer token, persisting only its SHA-256 hash.
   */
  async createScimToken(workspaceId: string, name: string, expiresAt?: Date) {
    const rawToken = `scim_${crypto.randomBytes(24).toString('hex')}`;
    const tokenHash = hashScimToken(rawToken);
    const tokenPrefix = `${rawToken.slice(0, 12)}...`;

    const record = await this.prismaClient.scimToken.create({
      data: {
        workspaceId,
        name: name.trim(),
        tokenHash,
        tokenPrefix,
        isActive: true,
        expiresAt: expiresAt ?? null,
      },
    });

    await this.writeAuditLog(workspaceId, 'scim.token.created', 'scim_token', record.id, {
      name: record.name,
      tokenPrefix,
    });

    return {
      id: record.id,
      workspaceId: record.workspaceId,
      name: record.name,
      tokenPrefix,
      token: rawToken, // returned once
      expiresAt: record.expiresAt,
      createdAt: record.createdAt,
    };
  }

  /**
   * Authenticates a SCIM bearer token and returns its scoped workspaceId.
   */
  async authenticateToken(rawToken: string): Promise<{ tokenId: string; workspaceId: string }> {
    const tokenHash = hashScimToken(rawToken.trim());
    const record = await this.prismaClient.scimToken.findUnique({
      where: { tokenHash },
    });

    if (!record || !record.isActive) {
      throw new ScimError(401, 'Invalid or revoked SCIM bearer token.');
    }

    const expected = Buffer.from(record.tokenHash, 'hex');
    const provided = Buffer.from(tokenHash, 'hex');
    if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
      throw new ScimError(401, 'Invalid SCIM bearer token.');
    }

    if (record.expiresAt && new Date(record.expiresAt).getTime() <= Date.now()) {
      throw new ScimError(401, 'SCIM bearer token has expired.');
    }

    await this.prismaClient.scimToken
      .update({
        where: { id: record.id },
        data: { lastUsedAt: new Date() },
      })
      .catch(() => undefined);

    return { tokenId: record.id, workspaceId: record.workspaceId };
  }

  getServiceProviderConfig() {
    return {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 200 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        {
          type: 'oauthbearertoken',
          name: 'SCIM Bearer Token',
          description: 'Workspace-scoped SCIM 2.0 bearer token authentication.',
          primary: true,
        },
      ],
    };
  }

  getSchemas() {
    return {
      schemas: [SCIM_SCHEMA_LIST_RESPONSE],
      totalResults: 2,
      startIndex: 1,
      itemsPerPage: 2,
      Resources: [
        { id: SCIM_SCHEMA_USER, name: 'User', description: 'Workspace User Account' },
        { id: SCIM_SCHEMA_GROUP, name: 'Group', description: 'Workspace Role Group' },
      ],
    };
  }

  getResourceTypes() {
    return {
      schemas: [SCIM_SCHEMA_LIST_RESPONSE],
      totalResults: 2,
      startIndex: 1,
      itemsPerPage: 2,
      Resources: [
        {
          schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
          id: 'User',
          name: 'User',
          endpoint: '/scim/v2/Users',
          schema: SCIM_SCHEMA_USER,
        },
        {
          schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
          id: 'Group',
          name: 'Group',
          endpoint: '/scim/v2/Groups',
          schema: SCIM_SCHEMA_GROUP,
        },
      ],
    };
  }

  // ── /scim/v2/Users ─────────────────────────────────────────────────────────

  async listUsers(
    workspaceId: string,
    options?: { filter?: string; startIndex?: number; count?: number },
  ) {
    const clauses = parseScimFilter(options?.filter);
    const members = await this.prismaClient.workspaceMember.findMany({
      where: { workspaceId },
      include: { user: true },
      orderBy: { createdAt: 'asc' },
    });

    const filtered = members.filter((m: any) =>
      matchesFilter(
        {
          username: m.user?.email ?? '',
          'emails.value': m.user?.email ?? '',
          externalid: m.externalId ?? '',
          displayname: m.displayName ?? m.user?.email ?? '',
          active: m.status === 'active',
        },
        clauses,
      ),
    );

    const startIndex = Math.max(1, options?.startIndex ?? 1);
    const count = Math.min(200, Math.max(0, options?.count ?? 100));
    const slice = filtered.slice(startIndex - 1, startIndex - 1 + count);

    return {
      schemas: [SCIM_SCHEMA_LIST_RESPONSE],
      totalResults: filtered.length,
      startIndex,
      itemsPerPage: slice.length,
      Resources: slice.map((m: any) => this.toScimUser(m)),
    };
  }

  async getUser(workspaceId: string, memberId: string) {
    const member = await this.prismaClient.workspaceMember.findFirst({
      where: { id: memberId, workspaceId },
      include: { user: true },
    });
    if (!member) {
      throw new ScimError(404, `User ${memberId} not found.`);
    }
    return this.toScimUser(member);
  }

  async createUser(workspaceId: string, payload: ScimUserPayload, actorIp?: string) {
    const email = extractEmail(payload);
    const displayName = extractDisplayName(payload, email);
    const active = payload.active !== false;
    const requestedRole = payload.roles?.[0]?.value
      ? normalizeRole(payload.roles[0].value)
      : 'MEMBER';

    const user = await this.prismaClient.user.upsert({
      where: { email },
      update: {},
      create: { email },
    });

    const existingMember = await this.prismaClient.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId: user.id } },
      include: { user: true },
    });

    if (existingMember && existingMember.status === 'active') {
      throw new ScimError(409, `User with userName "${email}" already exists.`, 'uniqueness');
    }

    const member = existingMember
      ? await this.prismaClient.workspaceMember.update({
          where: { id: existingMember.id },
          data: {
            status: active ? 'active' : 'deprovisioned',
            role: requestedRole,
            externalId: payload.externalId ?? existingMember.externalId,
            displayName,
          },
          include: { user: true },
        })
      : await this.prismaClient.workspaceMember.create({
          data: {
            workspaceId,
            userId: user.id,
            role: requestedRole,
            status: active ? 'active' : 'deprovisioned',
            externalId: payload.externalId ?? null,
            displayName,
          },
          include: { user: true },
        });

    if (!active) {
      await this.revokeUserAccess(workspaceId, user.id, 'SCIM_CREATED_INACTIVE');
    } else {
      await redisCache.del(userRevokedCacheKey(user.id));
    }

    await this.writeAuditLog(
      workspaceId,
      'scim.user.created',
      'workspace_member',
      member.id,
      { email, role: member.role, active, externalId: member.externalId },
      actorIp,
    );

    return this.toScimUser(member);
  }

  async replaceUser(
    workspaceId: string,
    memberId: string,
    payload: ScimUserPayload,
    actorIp?: string,
  ) {
    const existing = await this.prismaClient.workspaceMember.findFirst({
      where: { id: memberId, workspaceId },
      include: { user: true },
    });
    if (!existing) {
      throw new ScimError(404, `User ${memberId} not found.`);
    }

    const active = payload.active !== false;
    const nextRole = payload.roles?.[0]?.value
      ? normalizeRole(payload.roles[0].value)
      : (existing.role as WorkspaceRole);

    if (
      existing.role === 'OWNER' &&
      existing.status === 'active' &&
      (!active || nextRole !== 'OWNER')
    ) {
      await this.assertNotLastOwner(workspaceId, existing.id);
    }

    const updated = await this.prismaClient.workspaceMember.update({
      where: { id: existing.id },
      data: {
        externalId: payload.externalId ?? existing.externalId,
        displayName: extractDisplayName(payload, existing.user.email),
        role: nextRole,
        status: active ? 'active' : 'deprovisioned',
      },
      include: { user: true },
    });

    if (!active) {
      await this.revokeUserAccess(workspaceId, existing.userId, 'SCIM_DEPROVISIONED');
    } else if (existing.status !== 'active') {
      await redisCache.del(userRevokedCacheKey(existing.userId));
    }

    await this.writeAuditLog(
      workspaceId,
      active ? 'scim.user.replaced' : 'scim.user.deprovisioned',
      'workspace_member',
      updated.id,
      { email: updated.user.email, role: updated.role, active },
      actorIp,
    );

    return this.toScimUser(updated);
  }

  async patchUser(
    workspaceId: string,
    memberId: string,
    payload: ScimPatchOpPayload,
    actorIp?: string,
  ) {
    const existing = await this.prismaClient.workspaceMember.findFirst({
      where: { id: memberId, workspaceId },
      include: { user: true },
    });
    if (!existing) {
      throw new ScimError(404, `User ${memberId} not found.`);
    }

    if (!Array.isArray(payload?.Operations)) {
      throw new ScimError(400, 'PATCH payload must include an Operations array.', 'invalidSyntax');
    }

    let active = existing.status === 'active';
    let externalId: string | null = existing.externalId;
    let displayName: string | null = existing.displayName;
    let role: WorkspaceRole = normalizeRole(existing.role);

    for (const op of payload.Operations) {
      const action = String(op.op || '').toLowerCase();
      const path = String(op.path || '').toLowerCase();

      if (action === 'remove') {
        if (path === 'externalid') externalId = null;
        if (path === 'displayname') displayName = null;
        continue;
      }

      if (path === 'active') {
        active = Boolean(op.value);
      } else if (path === 'externalid' && typeof op.value === 'string') {
        externalId = op.value;
      } else if (path === 'displayname' && typeof op.value === 'string') {
        displayName = op.value;
      } else if (path === 'roles' && Array.isArray(op.value) && op.value[0]?.value) {
        role = normalizeRole(String(op.value[0].value));
      } else if (!path && op.value && typeof op.value === 'object') {
        const obj = op.value as Record<string, unknown>;
        if ('active' in obj) active = Boolean(obj.active);
        if (typeof obj.externalId === 'string') externalId = obj.externalId;
        if (typeof obj.displayName === 'string') displayName = obj.displayName;
        if (Array.isArray(obj.roles) && (obj.roles[0] as any)?.value) {
          role = normalizeRole(String((obj.roles[0] as any).value));
        }
      }
    }

    if (
      existing.role === 'OWNER' &&
      existing.status === 'active' &&
      (!active || role !== 'OWNER')
    ) {
      await this.assertNotLastOwner(workspaceId, existing.id);
    }

    const updated = await this.prismaClient.workspaceMember.update({
      where: { id: existing.id },
      data: {
        status: active ? 'active' : 'deprovisioned',
        externalId,
        displayName,
        role,
      },
      include: { user: true },
    });

    if (!active) {
      await this.revokeUserAccess(workspaceId, existing.userId, 'SCIM_PATCH_DEACTIVATED');
    } else if (existing.status !== 'active') {
      await redisCache.del(userRevokedCacheKey(existing.userId));
    }

    await this.writeAuditLog(
      workspaceId,
      active ? 'scim.user.patched' : 'scim.user.deprovisioned',
      'workspace_member',
      updated.id,
      { email: updated.user.email, role: updated.role, active, operations: payload.Operations.length },
      actorIp,
    );

    return this.toScimUser(updated);
  }

  async deleteUser(workspaceId: string, memberId: string, actorIp?: string): Promise<void> {
    const existing = await this.prismaClient.workspaceMember.findFirst({
      where: { id: memberId, workspaceId },
      include: { user: true },
    });
    if (!existing) {
      throw new ScimError(404, `User ${memberId} not found.`);
    }

    if (existing.role === 'OWNER' && existing.status === 'active') {
      await this.assertNotLastOwner(workspaceId, existing.id);
    }

    await this.prismaClient.workspaceMember.update({
      where: { id: existing.id },
      data: { status: 'deprovisioned' },
    });

    await this.revokeUserAccess(workspaceId, existing.userId, 'SCIM_USER_DELETED');

    await this.writeAuditLog(
      workspaceId,
      'scim.user.deleted',
      'workspace_member',
      existing.id,
      { email: existing.user.email, userId: existing.userId },
      actorIp,
    );
  }

  // ── /scim/v2/Groups ────────────────────────────────────────────────────────

  async listGroups(
    workspaceId: string,
    options?: { filter?: string; startIndex?: number; count?: number },
  ) {
    const clauses = parseScimFilter(options?.filter);
    const groups = await this.prismaClient.scimGroup.findMany({
      where: { workspaceId },
      include: { members: { include: { member: { include: { user: true } } } } },
      orderBy: { displayName: 'asc' },
    });

    const filtered = groups.filter((g: any) =>
      matchesFilter(
        { displayname: g.displayName, externalid: g.externalId ?? '' },
        clauses,
      ),
    );

    const startIndex = Math.max(1, options?.startIndex ?? 1);
    const count = Math.min(200, Math.max(0, options?.count ?? 100));
    const slice = filtered.slice(startIndex - 1, startIndex - 1 + count);

    return {
      schemas: [SCIM_SCHEMA_LIST_RESPONSE],
      totalResults: filtered.length,
      startIndex,
      itemsPerPage: slice.length,
      Resources: slice.map((g: any) => this.toScimGroup(g)),
    };
  }

  async getGroup(workspaceId: string, groupId: string) {
    const group = await this.prismaClient.scimGroup.findFirst({
      where: { id: groupId, workspaceId },
      include: { members: { include: { member: { include: { user: true } } } } },
    });
    if (!group) {
      throw new ScimError(404, `Group ${groupId} not found.`);
    }
    return this.toScimGroup(group);
  }

  async createGroup(workspaceId: string, payload: ScimGroupPayload, actorIp?: string) {
    const displayName = payload.displayName?.trim();
    if (!displayName) {
      throw new ScimError(400, 'Group displayName is required.', 'invalidValue');
    }

    const mappedRole = payload.mappedRole
      ? normalizeRole(payload.mappedRole)
      : inferRoleFromGroupName(displayName);

    const existing = await this.prismaClient.scimGroup.findUnique({
      where: { workspaceId_displayName: { workspaceId, displayName } },
    });
    if (existing) {
      throw new ScimError(409, `Group "${displayName}" already exists.`, 'uniqueness');
    }

    const group = await this.prismaClient.scimGroup.create({
      data: {
        workspaceId,
        displayName,
        externalId: payload.externalId ?? null,
        mappedRole,
      },
    });

    if (payload.members?.length) {
      await this.syncGroupMembers(workspaceId, group.id, payload.members.map((m) => m.value));
    }

    await this.writeAuditLog(
      workspaceId,
      'scim.group.created',
      'scim_group',
      group.id,
      { displayName, mappedRole, memberCount: payload.members?.length ?? 0 },
      actorIp,
    );

    return this.getGroup(workspaceId, group.id);
  }

  async replaceGroup(
    workspaceId: string,
    groupId: string,
    payload: ScimGroupPayload,
    actorIp?: string,
  ) {
    const existing = await this.prismaClient.scimGroup.findFirst({
      where: { id: groupId, workspaceId },
    });
    if (!existing) {
      throw new ScimError(404, `Group ${groupId} not found.`);
    }

    const displayName = payload.displayName?.trim() || existing.displayName;
    const mappedRole = payload.mappedRole
      ? normalizeRole(payload.mappedRole)
      : (existing.mappedRole as WorkspaceRole);

    await this.prismaClient.scimGroup.update({
      where: { id: existing.id },
      data: {
        displayName,
        externalId: payload.externalId ?? existing.externalId,
        mappedRole,
      },
    });

    const memberIds = (payload.members ?? []).map((m) => m.value);
    await this.syncGroupMembers(workspaceId, existing.id, memberIds);

    await this.writeAuditLog(
      workspaceId,
      'scim.group.replaced',
      'scim_group',
      existing.id,
      { displayName, mappedRole, memberCount: memberIds.length },
      actorIp,
    );

    return this.getGroup(workspaceId, existing.id);
  }

  async patchGroup(
    workspaceId: string,
    groupId: string,
    payload: ScimPatchOpPayload,
    actorIp?: string,
  ) {
    const existing = await this.prismaClient.scimGroup.findFirst({
      where: { id: groupId, workspaceId },
      include: { members: true },
    });
    if (!existing) {
      throw new ScimError(404, `Group ${groupId} not found.`);
    }

    if (!Array.isArray(payload?.Operations)) {
      throw new ScimError(400, 'PATCH payload must include an Operations array.', 'invalidSyntax');
    }

    const currentMemberIds = new Set<string>(
      (existing.members ?? []).map((m: { memberId: string }) => m.memberId),
    );
    let displayName = existing.displayName;
    let mappedRole = existing.mappedRole as WorkspaceRole;

    for (const op of payload.Operations) {
      const action = String(op.op || '').toLowerCase();
      const path = String(op.path || '').toLowerCase();

      if (path === 'displayname' && typeof op.value === 'string') {
        displayName = op.value.trim();
        mappedRole = inferRoleFromGroupName(displayName);
      } else if (path === 'members' || path.startsWith('members[')) {
        if (action === 'add' && Array.isArray(op.value)) {
          for (const item of op.value) {
            if (item && typeof item === 'object' && 'value' in item) {
              currentMemberIds.add(String((item as any).value));
            }
          }
        } else if (action === 'replace' && Array.isArray(op.value)) {
          currentMemberIds.clear();
          for (const item of op.value) {
            if (item && typeof item === 'object' && 'value' in item) {
              currentMemberIds.add(String((item as any).value));
            }
          }
        } else if (action === 'remove') {
          const bracketMatch = /value\s+eq\s+"([^"]+)"/i.exec(op.path || '');
          if (bracketMatch) {
            currentMemberIds.delete(bracketMatch[1]);
          } else if (Array.isArray(op.value)) {
            for (const item of op.value) {
              if (item && typeof item === 'object' && 'value' in item) {
                currentMemberIds.delete(String((item as any).value));
              }
            }
          }
        }
      }
    }

    await this.prismaClient.scimGroup.update({
      where: { id: existing.id },
      data: { displayName, mappedRole },
    });

    await this.syncGroupMembers(workspaceId, existing.id, Array.from(currentMemberIds));

    await this.writeAuditLog(
      workspaceId,
      'scim.group.patched',
      'scim_group',
      existing.id,
      { displayName, mappedRole, memberCount: currentMemberIds.size },
      actorIp,
    );

    return this.getGroup(workspaceId, existing.id);
  }

  async deleteGroup(workspaceId: string, groupId: string, actorIp?: string): Promise<void> {
    const existing = await this.prismaClient.scimGroup.findFirst({
      where: { id: groupId, workspaceId },
    });
    if (!existing) {
      throw new ScimError(404, `Group ${groupId} not found.`);
    }

    await this.prismaClient.scimGroup.delete({ where: { id: existing.id } });
    await this.writeAuditLog(
      workspaceId,
      'scim.group.deleted',
      'scim_group',
      existing.id,
      { displayName: existing.displayName },
      actorIp,
    );
  }

  // ── Internal Security & Serialization Helpers ──────────────────────────────

  private async assertNotLastOwner(workspaceId: string, memberId: string): Promise<void> {
    const activeOwners = await this.prismaClient.workspaceMember.count({
      where: { workspaceId, role: 'OWNER', status: 'active' },
    });
    if (activeOwners <= 1) {
      throw new ScimError(
        409,
        'Cannot deactivate, remove, or demote the final remaining active workspace Owner.',
        'mutability',
      );
    }
    void memberId;
  }

  /**
   * Immediately revokes active JWT sessions, refresh token families, and
   * personal API keys for a deprovisioned user.
   */
  private async revokeUserAccess(
    workspaceId: string,
    userId: string,
    reason: string,
  ): Promise<void> {
    // 1. Set instant Redis revocation flag checked by authenticateHook
    await redisCache.set(
      userRevokedCacheKey(userId),
      JSON.stringify({ workspaceId, reason, revokedAt: Date.now() }),
      USER_REVOCATION_TTL_SECONDS,
    );

    // 2. Revoke every active refresh session family
    const sessions = await this.prismaClient.refreshSession.findMany({
      where: { userId, isRevoked: false },
      select: { familyId: true },
    });
    await Promise.all(
      sessions.map((s: { familyId: string }) => revokeFamily(s.familyId, reason)),
    );

    // 3. Disable all personal API keys immediately
    await this.prismaClient.apiKey.updateMany({
      where: { userId, isActive: true },
      data: { isActive: false },
    });
  }

  private async syncGroupMembers(
    workspaceId: string,
    groupId: string,
    memberIds: string[],
  ): Promise<void> {
    const validMembers = memberIds.length
      ? await this.prismaClient.workspaceMember.findMany({
          where: { workspaceId, id: { in: memberIds } },
          select: { id: true, role: true, status: true },
        })
      : [];
    const validIds = new Set<string>(validMembers.map((m: { id: string }) => m.id));

    const existingLinks = await this.prismaClient.scimGroupMember.findMany({
      where: { groupId },
      select: { memberId: true },
    });
    const affectedIds = new Set<string>([
      ...validIds,
      ...existingLinks.map((l: { memberId: string }) => l.memberId),
    ]);

    await this.prismaClient.scimGroupMember.deleteMany({ where: { groupId } });
    if (validIds.size > 0) {
      await this.prismaClient.scimGroupMember.createMany({
        data: Array.from(validIds).map((memberId) => ({ groupId, memberId })),
        skipDuplicates: true,
      });
    }

    // Recompute effective workspace role from highest-priority group membership
    for (const memberId of affectedIds) {
      const memberships = await this.prismaClient.scimGroupMember.findMany({
        where: { memberId },
        include: { group: true },
      });
      if (memberships.length === 0) continue;

      let bestRole: WorkspaceRole = 'MEMBER';
      for (const link of memberships) {
        const mapped = normalizeRole(link.group?.mappedRole);
        if (ROLE_PRIORITY[mapped] > ROLE_PRIORITY[bestRole]) {
          bestRole = mapped;
        }
      }

      const currentMember = await this.prismaClient.workspaceMember.findUnique({
        where: { id: memberId },
        select: { role: true, status: true },
      });
      if (
        currentMember?.role === 'OWNER' &&
        currentMember.status === 'active' &&
        bestRole !== 'OWNER'
      ) {
        const ownerCount = await this.prismaClient.workspaceMember.count({
          where: { workspaceId, role: 'OWNER', status: 'active' },
        });
        if (ownerCount <= 1) continue;
      }

      await this.prismaClient.workspaceMember.update({
        where: { id: memberId },
        data: { role: bestRole },
      });
    }
  }

  private async writeAuditLog(
    workspaceId: string,
    action: string,
    targetType: string,
    targetId: string,
    metadata: Record<string, unknown>,
    ipAddress?: string,
  ): Promise<void> {
    await this.prismaClient.workspaceAuditLog
      .create({
        data: {
          workspaceId,
          actorType: 'scim',
          action,
          targetType,
          targetId,
          metadata,
          ipAddress: ipAddress ?? null,
        },
      })
      .catch(() => undefined);
  }

  private toScimUser(member: any) {
    const email = member.user?.email ?? '';
    return {
      schemas: [SCIM_SCHEMA_USER],
      id: member.id,
      externalId: member.externalId ?? undefined,
      userName: email,
      displayName: member.displayName ?? email,
      active: member.status === 'active',
      emails: [{ value: email, primary: true, type: 'work' }],
      roles: [{ value: member.role, primary: true }],
      meta: {
        resourceType: 'User',
        created: member.createdAt,
        lastModified: member.updatedAt,
        location: `/scim/v2/Users/${member.id}`,
      },
    };
  }

  private toScimGroup(group: any) {
    return {
      schemas: [SCIM_SCHEMA_GROUP],
      id: group.id,
      externalId: group.externalId ?? undefined,
      displayName: group.displayName,
      members: (group.members ?? []).map((link: any) => ({
        value: link.memberId,
        display: link.member?.displayName ?? link.member?.user?.email ?? link.memberId,
        $ref: `/scim/v2/Users/${link.memberId}`,
      })),
      meta: {
        resourceType: 'Group',
        created: group.createdAt,
        lastModified: group.updatedAt,
        location: `/scim/v2/Groups/${group.id}`,
      },
    };
  }
}

export const scimService = new ScimService();
