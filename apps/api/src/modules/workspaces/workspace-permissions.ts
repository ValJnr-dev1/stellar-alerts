/**
 * Four-layer Workspace & Role-Based Authorization matrix.
 *
 * Composition rule:
 *   - Experience Grant ('freelancer' | 'merchant' | 'developer' | 'soroban')
 *     determines the DOMAIN scope a member can operate in.
 *   - Membership Role ('viewer' | 'member' | 'administrator' | 'owner')
 *     determines the ACCESS LEVEL within those granted domains:
 *       * viewer        -> read-only within granted experiences
 *       * member        -> read + operational write within granted experiences
 *       * administrator -> member + invite/manage members + workspace settings
 *       * owner         -> administrator + grant experiences + transfer ownership
 *
 * Internal SecOps / Platform Admin privileges are strictly separate
 * (`PlatformRole`) and can never be granted by customer workspace roles.
 */

export type WorkspaceType = 'personal' | 'business' | 'project';
export type MembershipRole = 'owner' | 'administrator' | 'member' | 'viewer';
export type ExperienceId = 'freelancer' | 'merchant' | 'developer' | 'soroban';
export type PlatformRole = 'user' | 'secops' | 'platform_admin';

export type WorkspacePermission =
  | 'wallets:read'
  | 'wallets:manage'
  | 'payments:read'
  | 'exports:read'
  | 'receipts:manage'
  | 'analytics:read'
  | 'rules:read'
  | 'rules:manage'
  | 'api_keys:read'
  | 'api_keys:manage'
  | 'webhooks:read'
  | 'webhooks:manage'
  | 'contracts:read'
  | 'contracts:manage'
  | 'members:read'
  | 'members:invite'
  | 'members:manage'
  | 'experiences:grant'
  | 'workspace:manage';

export const VALID_WORKSPACE_TYPES: readonly WorkspaceType[] = [
  'personal',
  'business',
  'project',
];

export const VALID_MEMBERSHIP_ROLES: readonly MembershipRole[] = [
  'owner',
  'administrator',
  'member',
  'viewer',
];

export const VALID_EXPERIENCES: readonly ExperienceId[] = [
  'freelancer',
  'merchant',
  'developer',
  'soroban',
];

export const VALID_PLATFORM_ROLES: readonly PlatformRole[] = [
  'user',
  'secops',
  'platform_admin',
];

const EXPERIENCE_PERMISSIONS: Record<
  ExperienceId,
  { read: WorkspacePermission[]; write: WorkspacePermission[] }
> = {
  freelancer: {
    read: ['wallets:read', 'payments:read', 'exports:read'],
    write: ['wallets:manage', 'receipts:manage'],
  },
  merchant: {
    read: ['wallets:read', 'payments:read', 'exports:read', 'analytics:read', 'rules:read'],
    write: ['wallets:manage', 'receipts:manage', 'rules:manage'],
  },
  developer: {
    read: ['wallets:read', 'payments:read', 'exports:read', 'api_keys:read', 'webhooks:read', 'rules:read'],
    write: ['wallets:manage', 'api_keys:manage', 'webhooks:manage', 'rules:manage'],
  },
  soroban: {
    read: ['wallets:read', 'payments:read', 'exports:read', 'contracts:read', 'rules:read'],
    write: ['wallets:manage', 'contracts:manage', 'rules:manage'],
  },
};

export function defaultExperienceForWorkspaceType(type: WorkspaceType): ExperienceId {
  switch (type) {
    case 'business':
      return 'merchant';
    case 'project':
      return 'developer';
    case 'personal':
    default:
      return 'freelancer';
  }
}

export function resolveWorkspacePermissions(
  role: MembershipRole,
  grantedExperiences: readonly ExperienceId[],
): WorkspacePermission[] {
  const granted = new Set<WorkspacePermission>();
  const canWriteInDomain = role === 'owner' || role === 'administrator' || role === 'member';

  for (const exp of grantedExperiences) {
    const domainPerms = EXPERIENCE_PERMISSIONS[exp];
    if (!domainPerms) continue;
    for (const perm of domainPerms.read) {
      granted.add(perm);
    }
    if (canWriteInDomain) {
      for (const perm of domainPerms.write) {
        granted.add(perm);
      }
    }
  }

  if (role === 'administrator' || role === 'owner') {
    granted.add('members:read');
    granted.add('members:invite');
    granted.add('members:manage');
    granted.add('workspace:manage');
  }

  if (role === 'owner') {
    granted.add('experiences:grant');
  }

  return Array.from(granted);
}

export function hasAllWorkspacePermissions(
  granted: readonly WorkspacePermission[],
  required: readonly WorkspacePermission[],
): boolean {
  const set = new Set(granted);
  return required.every((perm) => set.has(perm));
}

export function isWorkspaceType(value: unknown): value is WorkspaceType {
  return typeof value === 'string' && (VALID_WORKSPACE_TYPES as readonly string[]).includes(value);
}

export function isExperienceId(value: unknown): value is ExperienceId {
  return typeof value === 'string' && (VALID_EXPERIENCES as readonly string[]).includes(value);
}

export function isMembershipRole(value: unknown): value is MembershipRole {
  return typeof value === 'string' && (VALID_MEMBERSHIP_ROLES as readonly string[]).includes(value);
}
