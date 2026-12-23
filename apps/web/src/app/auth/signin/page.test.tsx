import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SignInPage from './page';
import { PENDING_WORKSPACE_TYPE_KEY, WorkspaceModeProvider } from '@/lib/workspace-mode';

let mockQueryParams = new URLSearchParams();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => mockQueryParams,
}));

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: null }),
}));

vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock('@/components/DIDSignInButton', () => ({
  DIDSignInButton: ({ label }: { label?: string }) => (
    <button type="button" data-testid="mock-did-button">
      {label ?? 'Continue with Freighter'}
    </button>
  ),
}));

describe('Workspace-aware SignInPage', () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockQueryParams = new URLSearchParams();
  });

  it('pre-selects Project / Developer & Soroban when ?workspaceType=project is present', () => {
    mockQueryParams = new URLSearchParams('workspaceType=project');

    render(
      <WorkspaceModeProvider>
        <SignInPage />
      </WorkspaceModeProvider>,
    );

    expect(screen.getByTestId('signin-heading')).toHaveTextContent(
      'Sign in to your Project Workspace',
    );
    expect(screen.getByTestId('mock-did-button')).toHaveTextContent(
      'Connect Freighter Wallet (Recommended)',
    );
    expect(window.localStorage.getItem(PENDING_WORKSPACE_TYPE_KEY)).toBe('project');
  });

  it('defaults to Personal / Freelancer and switches to Business / Merchant cleanly with zero public SecOps', () => {
    render(
      <WorkspaceModeProvider>
        <SignInPage />
      </WorkspaceModeProvider>,
    );

    expect(screen.getByTestId('signin-heading')).toHaveTextContent(
      'Sign in to your Personal Workspace',
    );
    expect(screen.queryByText(/SecOps/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('signin-workspace-business'));

    expect(screen.getByTestId('signin-heading')).toHaveTextContent(
      'Sign in to your Business Workspace',
    );
    expect(window.localStorage.getItem(PENDING_WORKSPACE_TYPE_KEY)).toBe('business');
  });
});
