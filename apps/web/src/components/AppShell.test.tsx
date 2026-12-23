import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from './AppShell';
import { WorkspaceModeProvider, type WorkspaceSummary } from '@/lib/workspace-mode';
import { NetworkProvider, STELLAR_NETWORK_STORAGE_KEY } from '@/lib/network-context';

vi.mock('next/link', () => ({
  default: ({
    children,
    onClick,
    ...props
  }: {
    children: React.ReactNode;
    href: string;
    onClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void;
    className?: string;
  }) => (
    <a
      {...props}
      onClick={(event) => {
        event.preventDefault();
        onClick?.(event);
      }}
    >
      {children}
    </a>
  ),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('next-auth/react', () => ({
  signOut: vi.fn(),
  useSession: () => ({
    data: {
      accessToken: 'test-token',
      user: { name: 'Alex', email: 'alex@example.com' },
    },
  }),
}));

vi.mock('@/components/CommandPalette', () => ({
  CommandPalette: () => null,
}));

vi.mock('@/components/dashboard', () => ({
  NotificationModal: () => null,
}));

vi.mock('@/components/onboarding', () => ({
  OnboardingWizard: () => null,
}));

vi.mock('@/lib/adapters/wallet.adapter', () => ({
  WalletAdapter: class WalletAdapter {},
}));

vi.mock('@/lib/adapters/notifications.adapter', () => ({
  NotificationsAdapter: class NotificationsAdapter {},
}));

vi.mock('@/lib/hooks/useBatchReader', () => ({
  useBatchReader: () => ({ invalidateAll: vi.fn() }),
}));

const FREELANCER_WS: WorkspaceSummary = {
  id: 'ws_personal',
  name: "Alex's Personal Workspace",
  type: 'personal',
  status: 'active',
  memberId: 'mem_1',
  membershipRole: 'owner',
  grantedExperiences: ['freelancer'],
  permissions: ['wallets:read', 'wallets:manage', 'payments:read', 'receipts:manage'],
};

const MULTI_EXP_WS: WorkspaceSummary = {
  id: 'ws_business',
  name: 'Acme Business',
  type: 'business',
  status: 'active',
  memberId: 'mem_2',
  membershipRole: 'owner',
  grantedExperiences: ['merchant', 'developer'],
  permissions: ['wallets:read', 'payments:read', 'analytics:read', 'webhooks:read'],
};

const PROJECT_WS: WorkspaceSummary = {
  id: 'ws_project',
  name: 'Protocol Watchers',
  type: 'project',
  status: 'active',
  memberId: 'mem_3',
  membershipRole: 'owner',
  grantedExperiences: ['developer', 'soroban'],
  permissions: ['wallets:read', 'payments:read', 'contracts:read'],
};

describe('AppShell navigation and permission-aware workspace UX', () => {
  beforeEach(() => {
    document.body.style.overflow = '';
    window.localStorage.clear();
  });

  it('opens a labeled mobile drawer with Freelancer-only links and closes cleanly', () => {
    render(
      <WorkspaceModeProvider initialWorkspaces={[FREELANCER_WS]}>
        <AppShell>
          <div>Dashboard content</div>
        </AppShell>
      </WorkspaceModeProvider>,
    );

    expect(screen.queryByLabelText('Mobile navigation')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }));

    const drawer = screen.getByLabelText('Mobile navigation');
    expect(drawer).toBeInTheDocument();
    expect(within(drawer).getByRole('link', { name: 'Dashboard' })).toBeInTheDocument();
    expect(within(drawer).getByRole('link', { name: 'Receipts & Settings' })).toBeInTheDocument();
    expect(within(drawer).queryByRole('link', { name: 'Soroban Inspector' })).not.toBeInTheDocument();
    expect(within(drawer).queryByRole('link', { name: 'Internal SecOps' })).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe('hidden');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByLabelText('Mobile navigation')).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe('');
  });

  it('hides Experience Switcher for single-experience Freelancers and shows it when 2+ experiences are granted', () => {
    const { unmount } = render(
      <WorkspaceModeProvider initialWorkspaces={[FREELANCER_WS]}>
        <AppShell>
          <div>Dashboard content</div>
        </AppShell>
      </WorkspaceModeProvider>,
    );

    expect(screen.queryByTestId('experience-switcher')).not.toBeInTheDocument();
    unmount();

    render(
      <WorkspaceModeProvider initialWorkspaces={[MULTI_EXP_WS]}>
        <AppShell>
          <div>Dashboard content</div>
        </AppShell>
      </WorkspaceModeProvider>,
    );

    fireEvent.click(screen.getByTestId('experience-switcher'));
    fireEvent.click(screen.getByTestId('experience-option-developer'));

    const sidebar = screen.getByTestId('desktop-sidebar');
    expect(within(sidebar).getByRole('link', { name: 'Webhooks & DLQ' })).toBeInTheDocument();
    expect(within(sidebar).getByRole('link', { name: 'API Explorer' })).toBeInTheDocument();
  });

  it('opens and closes the keyboard shortcuts modal via header button, ? key, and Escape', () => {
    render(
      <WorkspaceModeProvider initialWorkspaces={[FREELANCER_WS]}>
        <AppShell>
          <div>Dashboard content</div>
        </AppShell>
      </WorkspaceModeProvider>,
    );

    fireEvent.click(screen.getByTestId('shortcuts-modal-trigger'));
    expect(screen.getByTestId('shortcuts-modal')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('shortcuts-modal')).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: '?' });
    expect(screen.getByTestId('shortcuts-modal')).toBeInTheDocument();
  });

  it('toggles desktop sidebar collapse', () => {
    render(
      <WorkspaceModeProvider initialWorkspaces={[FREELANCER_WS]}>
        <AppShell>
          <div>Dashboard content</div>
        </AppShell>
      </WorkspaceModeProvider>,
    );

    const collapseBtn = screen.getByTestId('sidebar-collapse-toggle');
    expect(collapseBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(collapseBtn);
    expect(collapseBtn).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows the Testnet/Mainnet network switcher only in Project workspaces and persists toggles', () => {
    const { unmount } = render(
      <WorkspaceModeProvider initialWorkspaces={[FREELANCER_WS]}>
        <NetworkProvider>
          <AppShell>
            <div>Dashboard content</div>
          </AppShell>
        </NetworkProvider>
      </WorkspaceModeProvider>,
    );
    expect(screen.queryByTestId('network-switcher')).not.toBeInTheDocument();
    unmount();

    render(
      <WorkspaceModeProvider initialWorkspaces={[PROJECT_WS]}>
        <NetworkProvider>
          <AppShell>
            <div>Dashboard content</div>
          </AppShell>
        </NetworkProvider>
      </WorkspaceModeProvider>,
    );

    expect(screen.getByTestId('network-switcher')).toBeInTheDocument();
    const testnetBtn = screen.getByTestId('network-switcher-testnet');
    const mainnetBtn = screen.getByTestId('network-switcher-mainnet');
    expect(testnetBtn).toHaveTextContent('TESTNET');
    expect(mainnetBtn).toHaveTextContent('MAINNET');
    expect(testnetBtn).toHaveAttribute('aria-pressed', 'false');
    expect(mainnetBtn).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(testnetBtn);
    expect(testnetBtn).toHaveAttribute('aria-pressed', 'true');
    expect(mainnetBtn).toHaveAttribute('aria-pressed', 'false');
    expect(window.localStorage.getItem(STELLAR_NETWORK_STORAGE_KEY)).toBe('testnet');

    fireEvent.click(mainnetBtn);
    expect(mainnetBtn).toHaveAttribute('aria-pressed', 'true');
    expect(window.localStorage.getItem(STELLAR_NETWORK_STORAGE_KEY)).toBe('public');
  });
});
