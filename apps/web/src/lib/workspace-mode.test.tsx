import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SIDEBAR_COLLAPSED_STORAGE_KEY,
  WorkspaceModeProvider,
  getNavItemsForExperience,
  parseWorkspaceTypeParam,
  useWorkspaceMode,
  type WorkspaceSummary,
} from './workspace-mode';

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: null }),
}));

const PERSONAL_WS: WorkspaceSummary = {
  id: 'ws_personal',
  name: "Alex's Personal Workspace",
  type: 'personal',
  status: 'active',
  memberId: 'mem_1',
  membershipRole: 'owner',
  grantedExperiences: ['freelancer'],
  permissions: ['wallets:read', 'wallets:manage', 'payments:read', 'receipts:manage'],
};

const BUSINESS_WS: WorkspaceSummary = {
  id: 'ws_business',
  name: 'Acme Business',
  type: 'business',
  status: 'active',
  memberId: 'mem_2',
  membershipRole: 'member',
  grantedExperiences: ['merchant', 'developer'],
  permissions: ['wallets:read', 'payments:read', 'analytics:read', 'webhooks:read'],
};

function WorkspaceProbe() {
  const {
    activeWorkspace,
    activeExperience,
    isSidebarCollapsed,
    selectWorkspace,
    selectExperience,
    toggleSidebarCollapsed,
  } = useWorkspaceMode();

  return (
    <div>
      <span data-testid="probe-ws">{activeWorkspace.name}</span>
      <span data-testid="probe-exp">{activeExperience}</span>
      <span data-testid="probe-collapsed">{String(isSidebarCollapsed)}</span>
      <button type="button" onClick={() => selectExperience('developer')}>
        Try Developer
      </button>
      <button type="button" onClick={() => selectWorkspace('ws_business')}>
        Switch Business
      </button>
      <button type="button" onClick={toggleSidebarCollapsed}>
        Toggle Sidebar
      </button>
    </div>
  );
}

describe('WorkspaceModeProvider & Permission-Aware Navigation', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('prevents switching to an experience not granted by the active workspace', () => {
    render(
      <WorkspaceModeProvider initialWorkspaces={[PERSONAL_WS]}>
        <WorkspaceProbe />
      </WorkspaceModeProvider>,
    );

    expect(screen.getByTestId('probe-ws')).toHaveTextContent("Alex's Personal Workspace");
    expect(screen.getByTestId('probe-exp')).toHaveTextContent('freelancer');

    // Attempt to self-unlock developer experience in Personal workspace — must be ignored
    fireEvent.click(screen.getByRole('button', { name: 'Try Developer' }));
    expect(screen.getByTestId('probe-exp')).toHaveTextContent('freelancer');
  });

  it('switches workspace and allows switching only among granted experiences', () => {
    render(
      <WorkspaceModeProvider initialWorkspaces={[PERSONAL_WS, BUSINESS_WS]}>
        <WorkspaceProbe />
      </WorkspaceModeProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Switch Business' }));
    expect(screen.getByTestId('probe-ws')).toHaveTextContent('Acme Business');
    expect(screen.getByTestId('probe-exp')).toHaveTextContent('merchant');

    fireEvent.click(screen.getByRole('button', { name: 'Try Developer' }));
    expect(screen.getByTestId('probe-exp')).toHaveTextContent('developer');
  });

  it('persists sidebar collapse toggle', () => {
    render(
      <WorkspaceModeProvider initialWorkspaces={[PERSONAL_WS]}>
        <WorkspaceProbe />
      </WorkspaceModeProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Toggle Sidebar' }));
    expect(screen.getByTestId('probe-collapsed')).toHaveTextContent('true');
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBe('true');
  });

  it('keeps Freelancer navigation ultra-clean and restricts Internal SecOps to internal staff', () => {
    const freelancerItems = getNavItemsForExperience('freelancer', 'user', false).map((i) => i.id);
    expect(freelancerItems).toEqual(['dashboard', 'onboarding', 'settings']);

    const completedItems = getNavItemsForExperience('freelancer', 'user', true).map((i) => i.id);
    expect(completedItems).toEqual(['dashboard', 'settings']);

    const secopsItems = getNavItemsForExperience('freelancer', 'secops', true).map((i) => i.id);
    expect(secopsItems).toContain('incidents');
  });

  it('normalizes workspaceType query parameters cleanly', () => {
    expect(parseWorkspaceTypeParam('personal')).toBe('personal');
    expect(parseWorkspaceTypeParam('freelancer')).toBe('personal');
    expect(parseWorkspaceTypeParam('business')).toBe('business');
    expect(parseWorkspaceTypeParam('project')).toBe('project');
    expect(parseWorkspaceTypeParam('soroban')).toBe('project');
    expect(parseWorkspaceTypeParam('secops')).toBeNull();
  });
});
