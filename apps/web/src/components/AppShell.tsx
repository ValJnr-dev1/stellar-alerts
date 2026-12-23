'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { signOut, useSession } from 'next-auth/react';
import { CommandPalette } from '@/components/CommandPalette';
import { ShortcutsModal } from '@/components/common/ShortcutsModal';
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts';
import { NotificationModal } from '@/components/dashboard';
import { OnboardingWizard } from '@/components/onboarding';
import { WalletAdapter } from '@/lib/adapters/wallet.adapter';
import { NotificationsAdapter } from '@/lib/adapters/notifications.adapter';
import { useBatchReader } from '@/lib/hooks/useBatchReader';
import { WorkspaceSwitcher } from '@/components/workspace/WorkspaceSwitcher';
import { useNetwork } from '@/lib/network-context';
import {
  EXPERIENCES,
  getNavItemsForExperience,
  useWorkspaceMode,
  type NavItemConfig,
} from '@/lib/workspace-mode';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:3001';

function NavIcon({ id, className = 'w-4 h-4 shrink-0' }: { id: string; className?: string }) {
  switch (id) {
    case 'dashboard':
      return (
        <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" />
        </svg>
      );
    case 'onboarding':
      return (
        <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
        </svg>
      );
    case 'analytics':
      return (
        <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
        </svg>
      );
    case 'soroban':
      return (
        <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" />
        </svg>
      );
    case 'rules':
      return (
        <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 6V4m0 2a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4m6 6v10m6-2a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4" />
        </svg>
      );
    case 'incidents':
      return (
        <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
        </svg>
      );
    case 'inspectors':
      return (
        <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
        </svg>
      );
    case 'api-hub':
      return (
        <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M10 20l4-16m4 4l4 4-4 4M6 16l-4-4 4-4" />
        </svg>
      );
    case 'docs':
      return (
        <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" />
        </svg>
      );
    case 'settings':
    default:
      return (
        <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
          <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
        </svg>
      );
  }
}

function isNavItemActive(item: NavItemConfig, pathname: string | null): boolean {
  if (!pathname) return false;
  if (item.href === '/dashboard') {
    return pathname === '/dashboard';
  }
  return pathname === item.match || pathname.startsWith(`${item.match}/`);
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const { data: session } = useSession();
  const pathname = usePathname();
  const router = useRouter();
  const {
    workspaces,
    activeWorkspace,
    activeExperience,
    experienceMeta,
    grantedExperiences,
    displayName,
    platformRole,
    onboardingCompletedAt,
    isSidebarCollapsed,
    selectExperience,
    toggleSidebarCollapsed,
  } = useWorkspaceMode();
  const { isTestnet, isMainnet, setNetwork } = useNetwork();
  const isProjectWorkspace = activeWorkspace.type === 'project';

  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [isNotificationModalOpen, setIsNotificationModalOpen] = useState(false);
  const [isOnboardingOpen, setIsOnboardingOpen] = useState(false);
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);
  const [isExperienceMenuOpen, setIsExperienceMenuOpen] = useState(false);

  const experienceMenuRef = useRef<HTMLDivElement>(null);

  const { isOpen: isShortcutsOpen, setIsOpen: setIsShortcutsOpen } = useKeyboardShortcuts({
    onNavigate: (path) => router.push(path),
    onOpenSearch: () => setIsCommandPaletteOpen(true),
  });

  useEffect(() => {
    if (!isExperienceMenuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (experienceMenuRef.current && !experienceMenuRef.current.contains(event.target as Node)) {
        setIsExperienceMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsExperienceMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isExperienceMenuOpen]);

  useEffect(() => {
    if (!isMobileNavOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setIsMobileNavOpen(false);
    };
    const previousOverflow = document.body.style.overflow;
    document.addEventListener('keydown', handleKeyDown);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [isMobileNavOpen]);

  useEffect(() => {
    setIsMobileNavOpen(false);
  }, [pathname]);

  const getHeaders = useSessionHeaders(activeWorkspace.id);
  const batchReader = useBatchReader();

  const walletAdapter = useMemo(
    () => new WalletAdapter({ baseUrl: API_BASE_URL, getAuthHeaders: getHeaders }),
    [getHeaders],
  );
  const notificationsAdapter = useMemo(
    () => new NotificationsAdapter({ baseUrl: API_BASE_URL, getAuthHeaders: getHeaders }),
    [getHeaders],
  );

  const handleOnboardingConnectWallet = async (publicKey: string) => {
    await walletAdapter.createWallet({ publicKey, label: 'Watched Wallet' });
    batchReader.invalidateAll();
  };

  const handleOnboardingLinkTelegram = async (chatId: string) => {
    await notificationsAdapter.updatePreferences({ telegramChatId: chatId, telegramEnabled: true });
  };

  const handleOnboardingTestPing = async () => {
    return notificationsAdapter.sendTestPing('telegram');
  };

  const handleOnboardingSavePreferences = async (prefs: { emailEnabled: boolean; telegramEnabled: boolean }) => {
    await notificationsAdapter.updatePreferences(prefs);
  };

  const handleOnboardingActivate = () => {
    batchReader.invalidateAll();
  };

  const navItems = useMemo(
    () =>
      getNavItemsForExperience(activeExperience, platformRole, Boolean(onboardingCompletedAt)),
    [activeExperience, platformRole, onboardingCompletedAt],
  );

  const mainNavItems = useMemo(
    () => navItems.filter((item) => item.id !== 'settings'),
    [navItems],
  );
  const settingsItem = useMemo(
    () => navItems.find((item) => item.id === 'settings')!,
    [navItems],
  );

  const hasMultipleWorkspaces = workspaces.length > 1;
  const hasMultipleExperiences = grantedExperiences.length > 1;
  const rawEmail = session?.user?.email ?? '';
  const shortHandle =
    displayName ||
    (session?.user?.name && session.user.name !== rawEmail ? session.user.name : '') ||
    (rawEmail ? rawEmail.split('@')[0] : 'Account');
  const avatarInitial = shortHandle.charAt(0).toUpperCase();
  const cleanWorkspaceLabel =
    activeWorkspace.type === 'personal' && activeWorkspace.name.includes("'s Personal Workspace")
      ? 'Personal Workspace'
      : activeWorkspace.name;

  return (
    <div className="min-h-screen bg-[#050508] text-gray-100 font-sans selection:bg-cyan-500/30 overflow-x-hidden relative flex flex-col">
      {/* Ambient background glow */}
      <div className="fixed inset-0 z-0 pointer-events-none">
        <div className="absolute top-[-20%] left-[-10%] w-[50vw] h-[50vw] rounded-full bg-cyan-900/15 blur-[160px] mix-blend-screen" />
        <div className="absolute bottom-[-20%] right-[-10%] w-[60vw] h-[60vw] rounded-full bg-blue-900/15 blur-[160px] mix-blend-screen" />
      </div>

      {/* Lean Top Bar */}
      <header className="sticky top-0 z-50 h-16 bg-[#07070c]/85 backdrop-blur-xl border-b border-white/10 shadow-[0_4px_30px_rgba(0,0,0,0.3)]">
        <div className="h-full px-4 sm:px-5 flex items-center justify-between gap-3">
          {/* Left: Mobile trigger / Desktop collapse + Brand + Workspace Switcher + Experience Switcher (only if 2+ granted) */}
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            <button
              type="button"
              aria-label="Open navigation menu"
              aria-expanded={isMobileNavOpen}
              aria-controls="mobile-navigation-drawer"
              onClick={() => setIsMobileNavOpen(true)}
              className="lg:hidden inline-flex items-center justify-center w-9 h-9 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-gray-300 transition-colors cursor-pointer shrink-0"
            >
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16" />
              </svg>
            </button>

            <button
              type="button"
              onClick={toggleSidebarCollapsed}
              aria-label={isSidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              aria-pressed={isSidebarCollapsed}
              data-testid="sidebar-collapse-toggle"
              className="hidden lg:inline-flex items-center justify-center w-9 h-9 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-gray-300 transition-colors cursor-pointer shrink-0"
              title={isSidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                {isSidebarCollapsed ? (
                  <path strokeLinecap="round" strokeLinejoin="round" d="M13 5l7 7-7 7M5 5l7 7-7 7" />
                ) : (
                  <path strokeLinecap="round" strokeLinejoin="round" d="M11 19l-7-7 7-7m8 14l-7-7 7-7" />
                )}
              </svg>
            </button>

            <Link href="/dashboard" className="flex items-center gap-2.5 group shrink-0">
              <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-cyan-400 via-blue-500 to-indigo-600 flex items-center justify-center text-white font-bold shadow-[0_0_20px_rgba(6,182,212,0.35)] group-hover:scale-105 transition-transform duration-300 shrink-0">
                <svg className="w-4 h-4 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M13 10V3L4 14h7v7l9-11h-7z" />
                </svg>
              </div>
              <span className="hidden sm:inline text-lg font-extrabold tracking-tight bg-clip-text text-transparent bg-gradient-to-r from-white via-gray-100 to-gray-400 whitespace-nowrap">
                Stellar<span className="text-cyan-400">Alerts</span>
              </span>
            </Link>

            <span className="hidden md:inline-block h-5 w-px bg-white/10 mx-1" aria-hidden="true" />

            {/* Workspace Switcher (#1077): grouped-by-type dropdown with role
                badges and keyboard navigation, extracted to its own
                component. Renders nothing when the user has only one
                workspace -- the plain badge below covers that case. */}
            {hasMultipleWorkspaces ? (
              <WorkspaceSwitcher />
            ) : (
              <span
                data-testid="active-workspace-badge"
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs font-semibold whitespace-nowrap ${experienceMeta.badgeClass}`}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 shrink-0" aria-hidden="true" />
                <span className="truncate max-w-[160px]">{cleanWorkspaceLabel}</span>
              </span>
            )}

            {/* Experience Switcher — ONLY rendered when the active workspace grants 2+ experiences */}
            {hasMultipleExperiences && (
              <div className="relative" ref={experienceMenuRef}>
                <button
                  type="button"
                  onClick={() => setIsExperienceMenuOpen((open) => !open)}
                  aria-haspopup="menu"
                  aria-expanded={isExperienceMenuOpen}
                  data-testid="experience-switcher"
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${experienceMeta.badgeClass}`}
                >
                  <span>{experienceMeta.shortLabel}</span>
                  <svg
                    className={`w-3.5 h-3.5 transition-transform ${isExperienceMenuOpen ? 'rotate-180' : ''}`}
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                  </svg>
                </button>

                {isExperienceMenuOpen && (
                  <div
                    role="menu"
                    aria-label="Granted experiences"
                    data-testid="experience-switcher-menu"
                    className="absolute left-0 mt-2 w-60 rounded-2xl border border-white/10 bg-[#0b0b14]/95 backdrop-blur-xl shadow-2xl p-2 z-50"
                  >
                    <div className="px-3 py-1.5 text-[10px] font-bold uppercase tracking-widest text-gray-500">
                      Granted Experiences
                    </div>
                    {grantedExperiences.map((expId) => {
                      const opt = EXPERIENCES[expId];
                      const isSelected = expId === activeExperience;
                      return (
                        <button
                          key={expId}
                          type="button"
                          role="menuitemradio"
                          aria-checked={isSelected}
                          data-testid={`experience-option-${expId}`}
                          onClick={() => {
                            selectExperience(expId);
                            setIsExperienceMenuOpen(false);
                          }}
                          className={`w-full text-left px-3 py-2 rounded-xl transition-colors cursor-pointer flex items-center justify-between gap-2 ${
                            isSelected
                              ? 'bg-white/10 text-white'
                              : 'text-gray-300 hover:bg-white/5 hover:text-white'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold">{opt.label}</div>
                            <div className="text-[10px] text-gray-400 truncate">{opt.tagline}</div>
                          </div>
                          {isSelected && (
                            <svg className="w-4 h-4 text-cyan-400 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                            </svg>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Network Switcher (#1084) — Project workspaces scope testnet vs
                public mainnet. Hidden for personal/business workspaces. */}
            {isProjectWorkspace && (
              <div
                role="group"
                aria-label="Stellar network"
                data-testid="network-switcher"
                className="inline-flex items-center rounded-full border border-white/10 bg-white/5 p-0.5 shrink-0"
              >
                <button
                  type="button"
                  onClick={() => setNetwork('testnet')}
                  aria-pressed={isTestnet}
                  data-testid="network-switcher-testnet"
                  title="Scope this workspace to Stellar Testnet"
                  className={`px-2.5 py-1 rounded-full text-[11px] font-extrabold tracking-wide transition-colors cursor-pointer whitespace-nowrap ${
                    isTestnet
                      ? 'bg-amber-400 text-black shadow-[0_0_18px_rgba(251,191,36,0.6)]'
                      : 'text-amber-300/70 hover:text-amber-200'
                  }`}
                >
                  TESTNET
                </button>
                <button
                  type="button"
                  onClick={() => setNetwork('public')}
                  aria-pressed={isMainnet}
                  data-testid="network-switcher-mainnet"
                  title="Scope this workspace to Public Mainnet"
                  className={`px-2.5 py-1 rounded-full text-[11px] font-extrabold tracking-wide transition-colors cursor-pointer whitespace-nowrap ${
                    isMainnet
                      ? 'bg-emerald-400 text-black shadow-[0_0_18px_rgba(52,211,153,0.6)]'
                      : 'text-emerald-300/70 hover:text-emerald-200'
                  }`}
                >
                  MAINNET
                </button>
              </div>
            )}
          </div>

          {/* Right: Global utility actions */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setIsCommandPaletteOpen(true)}
              aria-label="Search commands"
              title="Search commands (⌘K)"
              className="px-2.5 sm:px-3 py-1.5 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-semibold text-gray-300 flex items-center gap-2 transition-colors cursor-pointer hover:border-cyan-500/40 whitespace-nowrap"
            >
              <svg className="w-3.5 h-3.5 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M17 11a6 6 0 11-12 0 6 6 0 0112 0z" />
              </svg>
              <span className="hidden sm:inline">Search</span>
              <kbd className="hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-[10px] font-mono text-gray-400">
                ⌘K
              </kbd>
            </button>

            <button
              type="button"
              onClick={() => setIsShortcutsOpen(true)}
              aria-label="Keyboard shortcuts"
              title="Keyboard shortcuts (?)"
              data-testid="shortcuts-modal-trigger"
              className="px-2.5 py-1.5 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-semibold text-gray-300 flex items-center gap-1.5 transition-colors cursor-pointer hover:border-cyan-500/40 whitespace-nowrap"
            >
              <svg className="w-3.5 h-3.5 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              <kbd className="hidden sm:inline-flex items-center px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-[10px] font-mono text-gray-400">
                ?
              </kbd>
            </button>

            <button
              type="button"
              onClick={() => setIsNotificationModalOpen(true)}
              className="hidden md:flex px-3 py-1.5 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-semibold text-gray-300 items-center gap-1.5 transition-colors cursor-pointer hover:border-cyan-500/40 whitespace-nowrap"
            >
              <span className="text-sm leading-none" aria-hidden="true">🔔</span> Alerts
            </button>

            {!onboardingCompletedAt && (
              <button
                type="button"
                onClick={() => setIsOnboardingOpen(true)}
                data-testid="get-started-trigger"
                className="hidden md:flex px-3 py-1.5 rounded-full bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/35 text-xs font-semibold text-cyan-200 items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
              >
                Quick Setup
              </button>
            )}

            <div className="hidden xl:flex items-center gap-2 pl-1">
              <div
                aria-hidden="true"
                className="w-7 h-7 rounded-full bg-gradient-to-br from-cyan-500/30 to-blue-600/30 border border-cyan-500/40 flex items-center justify-center text-xs font-bold text-cyan-200 shrink-0"
              >
                {avatarInitial}
              </div>
              <span className="font-medium text-xs text-gray-200 truncate max-w-[130px]" title={rawEmail || shortHandle}>
                {shortHandle}
              </span>
            </div>

            <button
              type="button"
              onClick={() => void signOut({ callbackUrl: '/' })}
              className="hidden sm:inline-flex px-3 py-1.5 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 hover:border-red-500/50 transition-colors cursor-pointer whitespace-nowrap"
            >
              <span className="text-xs font-medium text-gray-300 hover:text-red-400 transition-colors">Sign Out</span>
            </button>
          </div>
        </div>
      </header>

      {/* Body: Permission-Aware Left Sidebar + Main Content */}
      <div className="relative z-10 flex flex-1 min-h-0">
        <aside
          aria-label="Primary sidebar"
          data-testid="desktop-sidebar"
          className={`hidden lg:flex flex-col shrink-0 border-r border-white/10 bg-[#07070c]/75 backdrop-blur-md transition-[width] duration-200 sticky top-16 h-[calc(100vh-4rem)] ${
            isSidebarCollapsed ? 'w-[72px]' : 'w-60'
          }`}
        >
          <nav aria-label="Primary navigation" className="flex-1 overflow-y-auto px-3 py-4 space-y-1">
            {!isSidebarCollapsed && (
              <div className="px-3 pb-2 text-[10px] font-bold uppercase tracking-widest text-gray-500">
                {experienceMeta.label}
              </div>
            )}
            {mainNavItems.map((item) => {
              const active = isNavItemActive(item, pathname);
              return (
                <Link
                  key={item.id}
                  href={item.href}
                  title={isSidebarCollapsed ? item.label : undefined}
                  data-testid={`nav-${item.id}`}
                  className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors cursor-pointer ${
                    isSidebarCollapsed ? 'justify-center px-2' : ''
                  } ${
                    active
                      ? 'bg-cyan-500/15 text-cyan-200 border border-cyan-500/30'
                      : 'text-gray-400 hover:text-white hover:bg-white/5 border border-transparent'
                  }`}
                >
                  <NavIcon id={item.id} />
                  {!isSidebarCollapsed && <span className="truncate">{item.label}</span>}
                </Link>
              );
            })}
          </nav>

          {/* Bottom pinned Settings link */}
          <div className="p-3 border-t border-white/10">
            <Link
              href={settingsItem.href}
              title={isSidebarCollapsed ? settingsItem.label : undefined}
              data-testid="nav-settings"
              className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors cursor-pointer ${
                isSidebarCollapsed ? 'justify-center px-2' : ''
              } ${
                isNavItemActive(settingsItem, pathname)
                  ? 'bg-cyan-500/15 text-cyan-200 border border-cyan-500/30'
                  : 'text-gray-400 hover:text-white hover:bg-white/5 border border-transparent'
              }`}
            >
              <NavIcon id="settings" />
              {!isSidebarCollapsed && <span className="truncate">{settingsItem.label}</span>}
            </Link>
          </div>
        </aside>

        {/* Main Content Area */}
        <main className="flex-1 min-w-0 px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
          <div className="max-w-7xl mx-auto min-w-0 space-y-8">{children}</div>
        </main>
      </div>

      {/* Mobile Navigation Drawer */}
      {isMobileNavOpen && (
        <div className="lg:hidden fixed inset-0 z-[60]" id="mobile-navigation-drawer">
          <button
            type="button"
            aria-label="Close navigation menu"
            onClick={() => setIsMobileNavOpen(false)}
            className="absolute inset-0 bg-black/60 cursor-pointer"
          />
          <aside
            aria-label="Mobile navigation"
            className="relative h-full w-[min(20rem,calc(100vw-2rem))] max-w-full overflow-y-auto bg-[#0a0a12] border-r border-white/10 shadow-2xl p-5"
          >
            <div className="flex items-center justify-between mb-5">
              <div className="min-w-0">
                <div className="text-xs font-bold uppercase tracking-wider text-gray-500">
                  {activeWorkspace.name}
                </div>
                <div className="text-xs text-cyan-300 font-semibold mt-0.5">{experienceMeta.label}</div>
              </div>
              <button
                type="button"
                aria-label="Close navigation menu"
                onClick={() => setIsMobileNavOpen(false)}
                className="inline-flex items-center justify-center w-9 h-9 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-gray-300 cursor-pointer shrink-0"
              >
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>

            <nav className="flex flex-col gap-1.5" aria-label="Mobile navigation links">
              {navItems.map((item) => (
                <Link
                  key={item.id}
                  href={item.href}
                  onClick={() => setIsMobileNavOpen(false)}
                  className={`flex items-center gap-3 px-3 py-3 rounded-xl text-sm font-medium transition-colors cursor-pointer ${
                    isNavItemActive(item, pathname)
                      ? 'bg-white/10 text-white'
                      : 'text-gray-400 hover:text-white hover:bg-white/5'
                  }`}
                >
                  <NavIcon id={item.id} />
                  <span>{item.label}</span>
                </Link>
              ))}
            </nav>

            <div className="mt-8 pt-6 border-t border-white/10 flex flex-col gap-3">
              <button
                type="button"
                onClick={() => {
                  setIsMobileNavOpen(false);
                  setIsNotificationModalOpen(true);
                }}
                className="flex items-center gap-2 px-4 py-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-sm font-semibold text-gray-300 cursor-pointer"
              >
                <span aria-hidden="true">🔔</span> Alert Preferences
              </button>
              <button
                type="button"
                onClick={() => void signOut({ callbackUrl: '/' })}
                className="flex items-center gap-2 px-4 py-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-sm font-semibold text-gray-300 cursor-pointer"
              >
                Sign Out
              </button>
            </div>
          </aside>
        </div>
      )}

      <NotificationModal
        isOpen={isNotificationModalOpen}
        onClose={() => setIsNotificationModalOpen(false)}
        accessToken={session?.accessToken}
      />

      {isOnboardingOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md">
          <OnboardingWizard
            isOpen={isOnboardingOpen}
            onClose={() => setIsOnboardingOpen(false)}
            onConnectWallet={handleOnboardingConnectWallet}
            onLinkTelegram={handleOnboardingLinkTelegram}
            onSendTestPing={handleOnboardingTestPing}
            onSavePreferences={handleOnboardingSavePreferences}
            onActivate={handleOnboardingActivate}
          />
        </div>
      )}

      <CommandPalette
        open={isCommandPaletteOpen}
        onOpenChange={setIsCommandPaletteOpen}
        groups={[
          {
            id: 'navigation',
            label: 'Navigation',
            items: navItems.map((item) => ({
              id: `nav-${item.id}`,
              label: item.label,
              keywords: [item.label.toLowerCase(), item.match, ...(item.keywords ?? [])],
              icon: <NavIcon id={item.id} />,
              onSelect: () => router.push(item.href),
            })),
          },
          ...(hasMultipleExperiences
            ? [
                {
                  id: 'experiences',
                  label: 'Granted Experiences',
                  items: grantedExperiences.map((expId) => ({
                    id: `exp-${expId}`,
                    label: `Switch to ${EXPERIENCES[expId].label}`,
                    keywords: ['experience', 'view', expId],
                    onSelect: () => selectExperience(expId),
                  })),
                },
              ]
            : []),
          {
            id: 'account',
            label: 'Account',
            items: [
              {
                id: 'sign-out',
                label: 'Sign out',
                keywords: ['logout', 'exit', 'session'],
                icon: (
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
                  </svg>
                ),
                onSelect: () => void signOut({ callbackUrl: '/' }),
              },
            ],
          },
        ]}
      />

      <ShortcutsModal
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
        onOpen={() => setIsShortcutsOpen(true)}
      />
    </div>
  );
}

/** Auth + active workspace + network header builder sourced from NextAuth session & active workspace. */
function useSessionHeaders(activeWorkspaceId: string) {
  const { data: session } = useSession();
  const { getNetworkHeaders } = useNetwork();
  return () => {
    const headers: Record<string, string> = { ...getNetworkHeaders() };
    const accessToken = session?.accessToken;
    if (accessToken) headers['Authorization'] = `Bearer ${accessToken}`;
    if (activeWorkspaceId) headers['X-Workspace-Id'] = activeWorkspaceId;
    return headers;
  };
}
