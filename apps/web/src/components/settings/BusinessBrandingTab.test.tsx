import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BusinessBrandingTab } from './BusinessBrandingTab';
import { WorkspaceModeProvider, type WorkspaceSummary } from '@/lib/workspace-mode';

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { accessToken: 'test-token', user: { name: 'Alex' } } }),
}));

const OWNER_BUSINESS_WS: WorkspaceSummary = {
  id: 'ws_business',
  name: 'Acme Business',
  type: 'business',
  status: 'active',
  memberId: 'mem_1',
  membershipRole: 'owner',
  grantedExperiences: ['merchant'],
  permissions: ['workspace:manage'],
};

const VIEWER_BUSINESS_WS: WorkspaceSummary = {
  ...OWNER_BUSINESS_WS,
  membershipRole: 'viewer',
  permissions: [],
};

const PERSONAL_WS: WorkspaceSummary = {
  id: 'ws_personal',
  name: "Alex's Personal Workspace",
  type: 'personal',
  status: 'active',
  memberId: 'mem_2',
  membershipRole: 'owner',
  grantedExperiences: ['freelancer'],
  permissions: ['workspace:manage'],
};

function renderWithWorkspace(workspace: WorkspaceSummary) {
  return render(
    <WorkspaceModeProvider initialWorkspaces={[workspace]}>
      <BusinessBrandingTab />
    </WorkspaceModeProvider>,
  );
}

describe('BusinessBrandingTab', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ workspace: { branding: null } }),
      }),
    );
  });

  it('renders nothing for a non-business workspace', () => {
    const { container } = renderWithWorkspace(PERSONAL_WS);
    expect(container.querySelector('[data-testid="business-branding-tab"]')).toBeNull();
  });

  it('shows a read-only message for a viewer without workspace:manage', () => {
    renderWithWorkspace(VIEWER_BUSINESS_WS);
    expect(screen.getByRole('status')).toHaveTextContent(/only workspace owners and administrators/i);
    expect(screen.queryByTestId('branding-display-name')).toBeNull();
  });

  it('renders the form for an owner and loads existing branding', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        workspace: {
          branding: {
            displayName: 'Acme Payments',
            logoUrl: 'https://cdn.acme.test/logo.png',
            supportEmail: 'support@acme.test',
            taxId: 'VAT-1',
            receiptFooter: 'Thanks!',
          },
        },
      }),
    });
    renderWithWorkspace(OWNER_BUSINESS_WS);

    await waitFor(() => {
      expect(screen.getByTestId('branding-display-name')).toHaveValue('Acme Payments');
    });
    expect(screen.getByTestId('branding-logo-url')).toHaveValue('https://cdn.acme.test/logo.png');
  });

  it('rejects a non-https logo URL client-side without calling the save endpoint', async () => {
    renderWithWorkspace(OWNER_BUSINESS_WS);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByTestId('branding-display-name'), { target: { value: 'Acme' } });
    fireEvent.change(screen.getByTestId('branding-logo-url'), { target: { value: 'http://cdn.acme.test/logo.png' } });
    fireEvent.click(screen.getByRole('button', { name: /save branding/i }));

    expect(await screen.findByText(/must be a valid https/i)).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid support email client-side', async () => {
    renderWithWorkspace(OWNER_BUSINESS_WS);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByTestId('branding-display-name'), { target: { value: 'Acme' } });
    fireEvent.change(screen.getByTestId('branding-support-email'), { target: { value: 'not-an-email' } });
    fireEvent.click(screen.getByRole('button', { name: /save branding/i }));

    expect(await screen.findByText(/valid support email/i)).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('saves valid branding via PATCH and shows a success message', async () => {
    renderWithWorkspace(OWNER_BUSINESS_WS);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, json: async () => ({}) });

    fireEvent.change(screen.getByTestId('branding-display-name'), { target: { value: 'Acme Payments' } });
    fireEvent.change(screen.getByTestId('branding-logo-url'), { target: { value: 'https://cdn.acme.test/logo.png' } });
    fireEvent.click(screen.getByRole('button', { name: /save branding/i }));

    expect(await screen.findByRole('status')).toHaveTextContent(/saved/i);
    expect(fetch).toHaveBeenLastCalledWith(
      expect.stringContaining('/workspaces/ws_business/branding'),
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          displayName: 'Acme Payments',
          logoUrl: 'https://cdn.acme.test/logo.png',
          supportEmail: null,
          taxId: null,
          receiptFooter: null,
        }),
      }),
    );
  });

  it('shows a save error when the PATCH request fails', async () => {
    renderWithWorkspace(OWNER_BUSINESS_WS);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: { message: 'Branding update rejected.' } }),
    });

    fireEvent.change(screen.getByTestId('branding-display-name'), { target: { value: 'Acme' } });
    fireEvent.click(screen.getByRole('button', { name: /save branding/i }));

    expect(await screen.findByText('Branding update rejected.')).toBeInTheDocument();
  });
});
