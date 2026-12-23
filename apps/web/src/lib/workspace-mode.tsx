'use client';

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useSession } from 'next-auth/react';

export type WorkspaceType = 'personal' | 'business' | 'project';
export type ExperienceId = 'freelancer' | 'merchant' | 'developer' | 'soroban';
export type MembershipRole = 'owner' | 'administrator' | 'member' | 'viewer';
export type PlatformRole = 'user' | 'secops' | 'platform_admin';

export interface WorkspaceSummary {
  id: string;
  name: string;
  type: WorkspaceType;
  status: string;
  memberId: string;
  membershipRole: MembershipRole;
  grantedExperiences: ExperienceId[];
  permissions: string[];
}

export interface WorkspaceTypeMeta {
  id: WorkspaceType;
  defaultExperience: ExperienceId;
  label: string;
  shortLabel: string;
  audienceHint: string;
  tagline: string;
  badgeClass: string;
  borderActiveClass: string;
  primaryAuthMethod: 'email' | 'wallet';
  authTitle: string;
  authSubtitle: string;
  includedAccess: string[];
  ctaLabel: string;
  postAuthRoute: string;
}

export interface ExperienceMeta {
  id: ExperienceId;
  label: string;
  shortLabel: string;
  tagline: string;
  badgeClass: string;
}

export interface NavItemConfig {
  id: string;
  href: string;
  label: string;
  match: string;
  requiredExperience?: ExperienceId;
  requiredPermission?: string;
  internalOnly?: boolean;
  keywords?: string[];
}

export const ACTIVE_WORKSPACE_STORAGE_KEY = 'stellar-alerts:active-workspace-id';
export const PENDING_WORKSPACE_TYPE_KEY = 'stellar-alerts:pending-workspace-type';
export const SIDEBAR_COLLAPSED_STORAGE_KEY = 'stellar-alerts:sidebar-collapsed';

export const PUBLIC_WORKSPACE_TYPES: readonly WorkspaceType[] = [
  'personal',
  'business',
  'project',
];

export const WORKSPACE_TYPES: Record<WorkspaceType, WorkspaceTypeMeta> = {
  personal: {
    id: 'personal',
    defaultExperience: 'freelancer',
    label: 'Personal / Freelancer',
    shortLabel: 'Personal',
    audienceHint: 'Freelancers · Creators · Individuals',
    tagline: 'Track incoming Stellar payments, get instant Telegram & email receipts, and export CSV history.',
    badgeClass: 'bg-cyan-500/15 text-cyan-200 border-cyan-500/35',
    borderActiveClass: 'border-cyan-500/60 bg-cyan-500/10',
    primaryAuthMethod: 'email',
    authTitle: 'Sign in to your Personal Workspace',
    authSubtitle:
      'Use a passwordless email link to receive payment alerts and receipts, or sign in with Freighter.',
    includedAccess: [
      'Clean payment overview & watch-only wallet tracking',
      '1-click Telegram alerts & branded email receipts',
      'Plain-language payment history with CSV export',
    ],
    ctaLabel: 'Start Personal Workspace',
    postAuthRoute: '/dashboard',
  },
  business: {
    id: 'business',
    defaultExperience: 'merchant',
    label: 'Business / Merchant',
    shortLabel: 'Business',
    audienceHint: 'Merchants · Finance & Treasury Teams',
    tagline: 'Monitor business wallets, tag accounts, reconcile incoming payments, and invite team members.',
    badgeClass: 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35',
    borderActiveClass: 'border-emerald-500/60 bg-emerald-500/10',
    primaryAuthMethod: 'email',
    authTitle: 'Sign in to your Business Workspace',
    authSubtitle:
      'Set up multi-wallet payment monitoring, Anchor settlement visibility, and role-based team access.',
    includedAccess: [
      'Multi-wallet monitoring, tags & business receipts',
      'Portfolio analytics, cashflow & Anchor visibility',
      'Owner & Admin team access controls (no KYB required)',
    ],
    ctaLabel: 'Start Business Workspace',
    postAuthRoute: '/dashboard',
  },
  project: {
    id: 'project',
    defaultExperience: 'developer',
    label: 'Project / Developer & Soroban',
    shortLabel: 'Project',
    audienceHint: 'Developers · Soroban & Protocol Teams',
    tagline: 'Manage scoped API keys, webhooks, DLQ replay, alert rules, and Soroban contract inspection.',
    badgeClass: 'bg-violet-500/15 text-violet-200 border-violet-500/35',
    borderActiveClass: 'border-violet-500/60 bg-violet-500/10',
    primaryAuthMethod: 'wallet',
    authTitle: 'Sign in to your Project Workspace',
    authSubtitle:
      'Connect with Freighter DID for instant builder access, or sign in with your developer email.',
    includedAccess: [
      'Scoped API keys, signed webhooks & DLQ inspection',
      'Visual alert rules & interactive API Explorer',
      'Soroban contract event inspector & simulation sandbox',
    ],
    ctaLabel: 'Start Project Workspace',
    postAuthRoute: '/dashboard',
  },
};

export const EXPERIENCES: Record<ExperienceId, ExperienceMeta> = {
  freelancer: {
    id: 'freelancer',
    label: 'Personal Payments',
    shortLabel: 'Personal',
    tagline: 'Simple incoming payment tracking, receipts, and CSV exports.',
    badgeClass: 'bg-cyan-500/15 text-cyan-200 border-cyan-500/35',
  },
  merchant: {
    id: 'merchant',
    label: 'Merchant & Treasury',
    shortLabel: 'Merchant',
    tagline: 'Business wallet monitoring, analytics, reconciliation, and team access.',
    badgeClass: 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35',
  },
  developer: {
    id: 'developer',
    label: 'Developer Console',
    shortLabel: 'Developer',
    tagline: 'API keys, webhooks, DLQ inspection, alert rules, and API docs.',
    badgeClass: 'bg-violet-500/15 text-violet-200 border-violet-500/35',
  },
  soroban: {
    id: 'soroban',
    label: 'Soroban & Protocol',
    shortLabel: 'Soroban',
    tagline: 'Contract subscriptions, ScVal/XDR event inspection, and simulation.',
    badgeClass: 'bg-indigo-500/15 text-indigo-200 border-indigo-500/35',
  },
};

export function parseWorkspaceTypeParam(value: string | null | undefined): WorkspaceType | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'personal' || normalized === 'freelancer' || normalized === 'payments') {
    return 'personal';
  }
  if (normalized === 'business' || normalized === 'merchant' || normalized === 'treasury') {
    return 'business';
  }
  if (
    normalized === 'project' ||
    normalized === 'developer' ||
    normalized === 'protocols' ||
    normalized === 'soroban'
  ) {
    return 'project';
  }
  return null;
}

export function getNavItemsForExperience(
  experience: ExperienceId,
  platformRole: PlatformRole,
  onboardingCompleted: boolean,
): NavItemConfig[] {
  const items: NavItemConfig[] = [
    {
      id: 'dashboard',
      href: '/dashboard',
      label: 'Dashboard',
      match: '/dashboard',
      keywords: ['home', 'overview', 'payments', 'wallets'],
    },
  ];

  if (!onboardingCompleted) {
    items.push({
      id: 'onboarding',
      href: '/onboarding',
      label: 'Quick Setup',
      match: '/onboarding',
      keywords: ['setup', 'start', 'wallet', 'telegram'],
    });
  }

  if (experience === 'freelancer') {
    items.push({
      id: 'invoices', href: '/invoices', label: 'Invoices', match: '/invoices',
      requiredExperience: 'freelancer', requiredPermission: 'payments:read',
    });
  }

  if (experience === 'merchant') {
    items.push({
      id: 'checkouts', href: '/merchant/checkouts', label: 'Checkouts', match: '/merchant/checkouts',
      requiredExperience: 'merchant', requiredPermission: 'payments:read',
    });
    items.push({
      id: 'analytics',
      href: '/dashboard/analytics',
      label: 'Analytics & Flows',
      match: '/dashboard/analytics',
      requiredExperience: 'merchant',
      keywords: ['portfolio', 'cashflow', 'analytics', 'treasury'],
    });
    items.push({
      id: 'rules',
      href: '/dashboard/rules/new',
      label: 'Alert Rules',
      match: '/dashboard/rules',
      requiredExperience: 'merchant',
      keywords: ['rules', 'thresholds', 'alerts'],
    });
  }

  if (experience === 'developer') {
    items.push({
      id: 'inspectors',
      href: '/inspectors',
      label: 'Webhooks & DLQ',
      match: '/inspectors',
      requiredExperience: 'developer',
      keywords: ['webhooks', 'dlq', 'dead letter', 'sandbox', 'inspectors'],
    });
    items.push({
      id: 'rules',
      href: '/dashboard/rules/new',
      label: 'Alert Rules',
      match: '/dashboard/rules',
      requiredExperience: 'developer',
      keywords: ['rules', 'alerts', 'conditions'],
    });
    items.push({
      id: 'api-hub',
      href: '/api-hub',
      label: 'API Explorer',
      match: '/api-hub',
      requiredExperience: 'developer',
      keywords: ['api', 'rest', 'endpoints', 'openapi'],
    });
    items.push({
      id: 'docs',
      href: '/docs',
      label: 'Docs',
      match: '/docs',
      requiredExperience: 'developer',
      keywords: ['documentation', 'cli', 'guides'],
    });
  }

  if (experience === 'soroban') {
    items.push({
      id: 'soroban',
      href: '/soroban',
      label: 'Soroban Inspector',
      match: '/soroban',
      requiredExperience: 'soroban',
      keywords: ['soroban', 'contracts', 'scval', 'xdr', 'simulation'],
    });
    items.push({
      id: 'rules',
      href: '/dashboard/rules/new',
      label: 'Alert Rules',
      match: '/dashboard/rules',
      requiredExperience: 'soroban',
      keywords: ['rules', 'contracts', 'thresholds'],
    });
  }

  // Internal SecOps navigation is ONLY surfaced for authorized internal platform staff
  if (platformRole === 'secops' || platformRole === 'platform_admin') {
    items.push({
      id: 'incidents',
      href: '/incidents',
      label: 'Internal SecOps',
      match: '/incidents',
      internalOnly: true,
      keywords: ['secops', 'incidents', 'triage', 'audit'],
    });
  }

  items.push({
    id: 'settings',
    href: '/settings',
    label: experience === 'freelancer' ? 'Receipts & Settings' : 'Settings',
    match: '/settings',
    keywords: ['settings', 'profile', 'telegram', 'receipts', 'mfa', 'security'],
  });

  return items;
}

const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_BASE_URL ||
  process.env.NEXT_PUBLIC_API_URL ||
  'http://localhost:3001';

const FALLBACK_WORKSPACE: WorkspaceSummary = {
  id: 'personal-default',
  name: 'Personal Workspace',
  type: 'personal',
  status: 'active',
  memberId: 'member-default',
  membershipRole: 'owner',
  grantedExperiences: ['freelancer'],
  permissions: ['wallets:read', 'wallets:manage', 'payments:read', 'receipts:manage', 'workspace:manage', 'experiences:grant'],
};

export interface WorkspaceContextValue {
  workspaces: WorkspaceSummary[];
  activeWorkspace: WorkspaceSummary;
  activeExperience: ExperienceId;
  experienceMeta: ExperienceMeta;
  grantedExperiences: ExperienceId[];
  displayName: string | null;
  platformRole: PlatformRole;
  onboardingCompletedAt: string | null;
  isLoadingWorkspaces: boolean;
  isSidebarCollapsed: boolean;
  selectWorkspace: (workspaceId: string) => void;
  selectExperience: (experience: ExperienceId) => void;
  can: (permission: string) => boolean;
  hasExperience: (experience: ExperienceId) => boolean;
  setPendingWorkspaceType: (type: WorkspaceType) => void;
  refreshWorkspaces: () => Promise<void>;
  updateProfile: (input: { displayName?: string | null; completeOnboarding?: boolean }) => Promise<boolean>;
  toggleSidebarCollapsed: () => void;
}

const DEFAULT_CONTEXT: WorkspaceContextValue = {
  workspaces: [FALLBACK_WORKSPACE],
  activeWorkspace: FALLBACK_WORKSPACE,
  activeExperience: 'freelancer',
  experienceMeta: EXPERIENCES.freelancer,
  grantedExperiences: ['freelancer'],
  displayName: null,
  platformRole: 'user',
  onboardingCompletedAt: null,
  isLoadingWorkspaces: false,
  isSidebarCollapsed: false,
  selectWorkspace: () => {},
  selectExperience: () => {},
  can: (perm) => FALLBACK_WORKSPACE.permissions.includes(perm),
  hasExperience: (exp) => FALLBACK_WORKSPACE.grantedExperiences.includes(exp),
  setPendingWorkspaceType: () => {},
  refreshWorkspaces: async () => {},
  updateProfile: async () => false,
  toggleSidebarCollapsed: () => {},
};

const WorkspaceModeContext = createContext<WorkspaceContextValue>(DEFAULT_CONTEXT);

export function WorkspaceModeProvider({
  children,
  initialWorkspaces,
  initialPlatformRole = 'user',
  initialOnboardingCompletedAt = null,
}: {
  children: React.ReactNode;
  initialWorkspaces?: WorkspaceSummary[];
  initialPlatformRole?: PlatformRole;
  initialOnboardingCompletedAt?: string | null;
}) {
  const { data: session } = useSession();
  const accessToken = session?.accessToken;

  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>(
    initialWorkspaces && initialWorkspaces.length > 0 ? initialWorkspaces : [FALLBACK_WORKSPACE],
  );
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>(
    initialWorkspaces?.[0]?.id ?? FALLBACK_WORKSPACE.id,
  );
  const [selectedExperience, setSelectedExperience] = useState<ExperienceId>(
    initialWorkspaces?.[0]?.grantedExperiences[0] ?? 'freelancer',
  );
  const [displayName, setDisplayName] = useState<string | null>(null);
  const [platformRole, setPlatformRole] = useState<PlatformRole>(initialPlatformRole);
  const [onboardingCompletedAt, setOnboardingCompletedAt] = useState<string | null>(
    initialOnboardingCompletedAt,
  );
  const [isLoadingWorkspaces, setIsLoadingWorkspaces] = useState(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);

  // Hydrate sidebar collapse preference
  useEffect(() => {
    try {
      if (window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === 'true') {
        setIsSidebarCollapsed(true);
      }
      const savedWs = window.localStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY);
      if (savedWs) {
        setActiveWorkspaceId(savedWs);
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  const refreshWorkspaces = useCallback(async () => {
    if (!accessToken) return;
    setIsLoadingWorkspaces(true);
    try {
      const res = await fetch(`${API_BASE_URL}/auth/me`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) return;
      const data = await res.json();
      const user = data?.user;
      if (!user) return;

      setDisplayName(user.displayName ?? null);
      if (user.platformRole === 'secops' || user.platformRole === 'platform_admin') {
        setPlatformRole(user.platformRole);
      } else {
        setPlatformRole('user');
      }
      setOnboardingCompletedAt(user.onboardingCompletedAt ?? null);

      if (Array.isArray(user.workspaces) && user.workspaces.length > 0) {
        const list = user.workspaces as WorkspaceSummary[];
        setWorkspaces(list);
        setActiveWorkspaceId((current) => {
          if (list.some((w) => w.id === current)) return current;
          if (user.defaultWorkspaceId && list.some((w) => w.id === user.defaultWorkspaceId)) {
            return user.defaultWorkspaceId;
          }
          return list[0].id;
        });
      }
    } catch {
      // Keep fallback workspace if API is unreachable during local dev
    } finally {
      setIsLoadingWorkspaces(false);
    }
  }, [accessToken]);

  useEffect(() => {
    if (accessToken && !initialWorkspaces) {
      void refreshWorkspaces();
    }
  }, [accessToken, initialWorkspaces, refreshWorkspaces]);

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0] ?? FALLBACK_WORKSPACE,
    [workspaces, activeWorkspaceId],
  );

  // Strictly constrain activeExperience to what the active workspace has granted
  const activeExperience: ExperienceId = useMemo(() => {
    if (activeWorkspace.grantedExperiences.includes(selectedExperience)) {
      return selectedExperience;
    }
    return activeWorkspace.grantedExperiences[0] ?? 'freelancer';
  }, [activeWorkspace.grantedExperiences, selectedExperience]);

  const selectWorkspace = useCallback(
    (workspaceId: string) => {
      const target = workspaces.find((w) => w.id === workspaceId);
      if (!target) return;
      setActiveWorkspaceId(target.id);
      setSelectedExperience(target.grantedExperiences[0] ?? 'freelancer');
      try {
        window.localStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, target.id);
      } catch {
        // ignore
      }

      // Persist the choice server-side (#1077) so it survives across
      // devices/sessions, not just this browser's localStorage. Local state
      // has already switched above, so a slow or failed request never
      // blocks or reverts the UI -- it only affects which workspace a
      // *future* session without this localStorage entry defaults to.
      if (accessToken) {
        fetch(`${API_BASE_URL}/users/me/profile`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ defaultWorkspaceId: target.id }),
        }).catch(() => {
          // Best-effort: localStorage already has the active workspace for
          // this browser, so a failed sync here is not user-visible now.
        });
      }
    },
    [workspaces, accessToken],
  );

  const selectExperience = useCallback(
    (experience: ExperienceId) => {
      // Never allow switching to an experience not granted by the active workspace
      if (!activeWorkspace.grantedExperiences.includes(experience)) return;
      setSelectedExperience(experience);
    },
    [activeWorkspace.grantedExperiences],
  );

  const can = useCallback(
    (permission: string) => activeWorkspace.permissions.includes(permission),
    [activeWorkspace.permissions],
  );

  const hasExperience = useCallback(
    (experience: ExperienceId) => activeWorkspace.grantedExperiences.includes(experience),
    [activeWorkspace.grantedExperiences],
  );

  const setPendingWorkspaceType = useCallback((type: WorkspaceType) => {
    try {
      window.localStorage.setItem(PENDING_WORKSPACE_TYPE_KEY, type);
    } catch {
      // ignore
    }
  }, []);

  const updateProfile = useCallback(
    async (input: { displayName?: string | null; completeOnboarding?: boolean }) => {
      if (!accessToken) {
        if (input.displayName !== undefined) setDisplayName(input.displayName);
        if (input.completeOnboarding) setOnboardingCompletedAt(new Date().toISOString());
        return true;
      }
      try {
        const res = await fetch(`${API_BASE_URL}/users/me/profile`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify(input),
        });
        if (!res.ok) return false;
        const data = await res.json();
        if (data?.user) {
          setDisplayName(data.user.displayName ?? null);
          setOnboardingCompletedAt(data.user.onboardingCompletedAt ?? null);
        }
        return true;
      } catch {
        return false;
      }
    },
    [accessToken],
  );

  const toggleSidebarCollapsed = useCallback(() => {
    setIsSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      workspaces,
      activeWorkspace,
      activeExperience,
      experienceMeta: EXPERIENCES[activeExperience],
      grantedExperiences: activeWorkspace.grantedExperiences,
      displayName,
      platformRole,
      onboardingCompletedAt,
      isLoadingWorkspaces,
      isSidebarCollapsed,
      selectWorkspace,
      selectExperience,
      can,
      hasExperience,
      setPendingWorkspaceType,
      refreshWorkspaces,
      updateProfile,
      toggleSidebarCollapsed,
    }),
    [
      workspaces,
      activeWorkspace,
      activeExperience,
      displayName,
      platformRole,
      onboardingCompletedAt,
      isLoadingWorkspaces,
      isSidebarCollapsed,
      selectWorkspace,
      selectExperience,
      can,
      hasExperience,
      setPendingWorkspaceType,
      refreshWorkspaces,
      updateProfile,
      toggleSidebarCollapsed,
    ],
  );

  return <WorkspaceModeContext.Provider value={value}>{children}</WorkspaceModeContext.Provider>;
}

export function useWorkspaceMode(): WorkspaceContextValue {
  return useContext(WorkspaceModeContext);
}
