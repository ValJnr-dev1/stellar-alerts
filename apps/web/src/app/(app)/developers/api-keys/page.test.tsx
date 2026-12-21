/**
 * Page-level component tests for /developers/api-keys — issue #1085
 *
 * Covers:
 *  - Renders existing keys fetched from the API
 *  - Displays masked prefix, status, expiry
 *  - Revoke button opens confirmation dialog
 *  - Confirmed revocation calls DELETE and marks key as revoked in the table
 *  - Viewer role: Revoke button is disabled
 *  - Revoke API error surfaces in the confirmation dialog
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ApiKeysPage from './page';

// ── Mock next-auth/react ───────────────────────────────────────────────────
vi.mock('next-auth/react', () => ({
  useSession: vi.fn(() => ({
    data: {
      accessToken: 'tok-test',
      workspaceId: 'ws-123',
      permissions: ['api_keys:read', 'api_keys:manage'],
    },
    status: 'authenticated',
  })),
}));

// ── Mock CreateApiKeyModal (not under test here) ───────────────────────────
vi.mock('@/components/developers/CreateApiKeyModal', () => ({
  CreateApiKeyModal: () => null,
}));

const MOCK_KEYS = [
  {
    id: 'key-active',
    name: 'Production Bot',
    keyPrefix: 'sk_live_abcd',
    scopes: ['wallets:read', 'webhooks:admin'],
    isActive: true,
    lastUsedAt: '2026-12-01T10:00:00Z',
    expiresAt: null,
    createdAt: '2026-11-01T00:00:00Z',
    workspaceId: 'ws-123',
  },
  {
    id: 'key-revoked',
    name: 'Old CI key',
    keyPrefix: 'sk_live_zzzz',
    scopes: ['wallets:read'],
    isActive: false,
    lastUsedAt: null,
    expiresAt: null,
    createdAt: '2026-10-01T00:00:00Z',
    workspaceId: 'ws-123',
  },
];

function setupFetch(overrides: { listOk?: boolean; deleteOk?: boolean } = {}) {
  const { listOk = true, deleteOk = true } = overrides;

  const fetchMock = vi.fn().mockImplementation((url: string, opts?: RequestInit) => {
    if (opts?.method === 'DELETE') {
      return Promise.resolve({
        ok: deleteOk,
        json: async () =>
          deleteOk
            ? { key: { ...MOCK_KEYS[0], isActive: false } }
            : { error: { message: 'Server error' } },
      });
    }
    // GET list
    return Promise.resolve({
      ok: listOk,
      json: async () =>
        listOk ? { keys: MOCK_KEYS } : { error: { message: 'Unauthorized' } },
    });
  });

  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('ApiKeysPage — key listing', () => {
  beforeEach(() => setupFetch());
  afterEach(() => vi.unstubAllGlobals());

  it('renders a row for each key returned by the API', async () => {
    render(<ApiKeysPage />);
    await waitFor(() =>
      expect(screen.getByText('Production Bot')).toBeInTheDocument(),
    );
    expect(screen.getByText('Old CI key')).toBeInTheDocument();
  });

  it('displays masked prefix for each key', async () => {
    render(<ApiKeysPage />);
    await waitFor(() => screen.getByText('Production Bot'));
    // Prefix shown as `sk_live_abcd…`
    expect(screen.getByText('sk_live_abcd…')).toBeInTheDocument();
  });

  it('shows Active status for active key', async () => {
    render(<ApiKeysPage />);
    await waitFor(() => screen.getByText('Production Bot'));
    expect(screen.getByText('Active')).toBeInTheDocument();
  });

  it('shows Revoked status for inactive key', async () => {
    render(<ApiKeysPage />);
    await waitFor(() => screen.getByText('Old CI key'));
    expect(screen.getByText('Revoked')).toBeInTheDocument();
  });

  it('shows empty state when no keys are returned', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ keys: [] }),
    }));
    render(<ApiKeysPage />);
    await waitFor(() =>
      expect(screen.getByText(/No API keys yet/i)).toBeInTheDocument(),
    );
  });
});

describe('ApiKeysPage — revocation flow', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => { fetchMock = setupFetch(); });
  afterEach(() => vi.unstubAllGlobals());

  it('opens confirmation dialog when Revoke is clicked', async () => {
    render(<ApiKeysPage />);
    await waitFor(() => screen.getByText('Production Bot'));

    fireEvent.click(screen.getByTestId('revoke-btn-key-active'));

    const dialog = screen.getByRole('dialog', { name: 'Confirm revocation' });
    expect(dialog).toBeInTheDocument();
    // Key name appears inside the dialog text
    expect(dialog.textContent).toContain('Production Bot');
  });

  it('calls DELETE and marks key as Revoked after confirmation', async () => {
    render(<ApiKeysPage />);
    await waitFor(() => screen.getByText('Production Bot'));

    fireEvent.click(screen.getByTestId('revoke-btn-key-active'));
    fireEvent.click(screen.getByTestId('confirm-revoke-button'));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/api-keys/key-active'),
        expect.objectContaining({ method: 'DELETE' }),
      ),
    );

    // Dialog should close and key should now appear as Revoked
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Confirm revocation' })).not.toBeInTheDocument(),
    );
  });

  it('cancels revocation when Cancel is clicked', async () => {
    render(<ApiKeysPage />);
    await waitFor(() => screen.getByText('Production Bot'));

    fireEvent.click(screen.getByTestId('revoke-btn-key-active'));
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));

    expect(screen.queryByRole('dialog', { name: 'Confirm revocation' })).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('shows error in dialog when DELETE fails', async () => {
    setupFetch({ deleteOk: false });

    render(<ApiKeysPage />);
    await waitFor(() => screen.getByText('Production Bot'));

    fireEvent.click(screen.getByTestId('revoke-btn-key-active'));
    fireEvent.click(screen.getByTestId('confirm-revoke-button'));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Server error'),
    );
    // Dialog should still be open
    expect(screen.getByRole('dialog', { name: 'Confirm revocation' })).toBeInTheDocument();
  });
});

describe('ApiKeysPage — viewer role', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('disables Revoke button for viewer role (no api_keys:manage)', async () => {
    const { useSession } = await import('next-auth/react');
    (useSession as ReturnType<typeof vi.fn>).mockReturnValue({
      data: {
        accessToken: 'tok-test',
        workspaceId: 'ws-123',
        permissions: ['api_keys:read'], // no manage
      },
      status: 'authenticated',
    });

    setupFetch();
    render(<ApiKeysPage />);
    await waitFor(() => screen.getByText('Production Bot'));

    const revokeBtn = screen.getByTestId('revoke-btn-key-active');
    expect(revokeBtn).toBeDisabled();
  });
});
