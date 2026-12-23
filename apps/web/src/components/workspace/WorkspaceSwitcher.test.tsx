import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';
import { WorkspaceModeProvider, type WorkspaceSummary } from '@/lib/workspace-mode';

vi.mock('next/link', () => ({
  default: ({
    children,
    onClick,
    ...props
  }: {
    children: React.ReactNode;
    href: string;
    onClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void;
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

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { accessToken: 'test-token', user: { name: 'Alex' } } }),
}));

const PERSONAL_WS: WorkspaceSummary = {
  id: 'ws_personal',
  name: "Alex's Personal Workspace",
  type: 'personal',
  status: 'active',
  memberId: 'mem_1',
  membershipRole: 'owner',
  grantedExperiences: ['freelancer'],
  permissions: [],
};

const BUSINESS_WS: WorkspaceSummary = {
  id: 'ws_business',
  name: 'Acme Business',
  type: 'business',
  status: 'active',
  memberId: 'mem_2',
  membershipRole: 'administrator',
  grantedExperiences: ['merchant'],
  permissions: [],
};

const PROJECT_WS: WorkspaceSummary = {
  id: 'ws_project',
  name: 'Protocol Watchers',
  type: 'project',
  status: 'active',
  memberId: 'mem_3',
  membershipRole: 'viewer',
  grantedExperiences: ['developer'],
  permissions: [],
};

function renderSwitcher(workspaces: WorkspaceSummary[]) {
  return render(
    <WorkspaceModeProvider initialWorkspaces={workspaces}>
      <WorkspaceSwitcher />
    </WorkspaceModeProvider>,
  );
}

describe('WorkspaceSwitcher', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
  });

  it('renders nothing when the user has only one workspace', () => {
    renderSwitcher([PERSONAL_WS]);
    expect(screen.queryByTestId('workspace-switcher-trigger')).not.toBeInTheDocument();
  });

  it('opens the menu, grouped by type, with a role badge per workspace', () => {
    renderSwitcher([PERSONAL_WS, BUSINESS_WS, PROJECT_WS]);
    fireEvent.click(screen.getByTestId('workspace-switcher-trigger'));

    const menu = screen.getByTestId('workspace-switcher-menu');
    expect(menu).toBeInTheDocument();
    expect(screen.getByTestId(`workspace-option-${PERSONAL_WS.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`workspace-option-${BUSINESS_WS.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`workspace-option-${PROJECT_WS.id}`)).toBeInTheDocument();

    expect(screen.getByTestId(`workspace-role-badge-${PERSONAL_WS.id}`)).toHaveTextContent('owner');
    expect(screen.getByTestId(`workspace-role-badge-${BUSINESS_WS.id}`)).toHaveTextContent('administrator');
    expect(screen.getByTestId(`workspace-role-badge-${PROJECT_WS.id}`)).toHaveTextContent('viewer');
  });

  it('switches the active workspace on click and closes the menu', () => {
    renderSwitcher([PERSONAL_WS, BUSINESS_WS]);
    fireEvent.click(screen.getByTestId('workspace-switcher-trigger'));
    fireEvent.click(screen.getByTestId(`workspace-option-${BUSINESS_WS.id}`));

    expect(screen.queryByTestId('workspace-switcher-menu')).not.toBeInTheDocument();
    expect(screen.getByTestId('workspace-switcher-trigger')).toHaveTextContent('Acme Business');
  });

  it('persists the selection server-side via PATCH /users/me/profile', () => {
    renderSwitcher([PERSONAL_WS, BUSINESS_WS]);
    fireEvent.click(screen.getByTestId('workspace-switcher-trigger'));
    fireEvent.click(screen.getByTestId(`workspace-option-${BUSINESS_WS.id}`));

    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/users/me/profile'),
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ defaultWorkspaceId: BUSINESS_WS.id }),
      }),
    );
  });

  it('closes the menu on Escape and returns focus to the trigger', () => {
    renderSwitcher([PERSONAL_WS, BUSINESS_WS]);
    const trigger = screen.getByTestId('workspace-switcher-trigger');
    fireEvent.click(trigger);
    expect(screen.getByTestId('workspace-switcher-menu')).toBeInTheDocument();

    fireEvent.keyDown(screen.getByTestId('workspace-switcher-menu'), { key: 'Escape' });
    expect(screen.queryByTestId('workspace-switcher-menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('navigates between menu items with Arrow Down/Up', () => {
    renderSwitcher([PERSONAL_WS, BUSINESS_WS, PROJECT_WS]);
    fireEvent.click(screen.getByTestId('workspace-switcher-trigger'));

    const menu = screen.getByTestId('workspace-switcher-menu');
    const personalOption = screen.getByTestId(`workspace-option-${PERSONAL_WS.id}`);
    expect(personalOption).toHaveFocus();

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(screen.getByTestId(`workspace-option-${BUSINESS_WS.id}`)).toHaveFocus();

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(screen.getByTestId(`workspace-option-${PROJECT_WS.id}`)).toHaveFocus();

    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(screen.getByTestId(`workspace-option-${BUSINESS_WS.id}`)).toHaveFocus();
  });

  it('renders a create-workspace quick action that closes the menu', () => {
    renderSwitcher([PERSONAL_WS, BUSINESS_WS]);
    fireEvent.click(screen.getByTestId('workspace-switcher-trigger'));
    fireEvent.click(screen.getByTestId('create-workspace-action'));
    expect(screen.queryByTestId('workspace-switcher-menu')).not.toBeInTheDocument();
  });
});
