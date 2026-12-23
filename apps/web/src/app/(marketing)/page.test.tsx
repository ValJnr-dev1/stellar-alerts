import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LandingPage from './page';
import { WorkspaceModeProvider } from '@/lib/workspace-mode';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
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

describe('3-Workspace LandingPage', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('renders Personal, Business, and Project workspace CTAs with zero public SecOps exposure', () => {
    render(
      <WorkspaceModeProvider>
        <LandingPage />
      </WorkspaceModeProvider>,
    );

    expect(screen.getByTestId('landing-workspace-cta-personal')).toHaveAttribute(
      'href',
      '/auth/signin?workspaceType=personal',
    );
    expect(screen.getByTestId('landing-workspace-cta-business')).toHaveAttribute(
      'href',
      '/auth/signin?workspaceType=business',
    );
    expect(screen.getByTestId('landing-workspace-cta-project')).toHaveAttribute(
      'href',
      '/auth/signin?workspaceType=project',
    );
    expect(screen.queryByText(/SecOps/i)).not.toBeInTheDocument();
  });

  it('switches hero quick sign-in card when selecting Project tab', () => {
    render(
      <WorkspaceModeProvider>
        <LandingPage />
      </WorkspaceModeProvider>,
    );

    fireEvent.click(screen.getByTestId('hero-workspace-tab-project'));

    expect(screen.getByText('Sign in to your Project Workspace')).toBeInTheDocument();
    expect(screen.getByTestId('mock-did-button')).toHaveTextContent(
      'Connect Freighter Wallet (Recommended)',
    );
  });
});
