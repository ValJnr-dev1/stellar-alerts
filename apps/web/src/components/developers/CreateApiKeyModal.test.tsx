/**
 * Component tests for CreateApiKeyModal — issue #1085
 *
 * Covers:
 *  - Rendering the form in its initial state
 *  - Validation: empty name, no scopes selected
 *  - Viewer-role create-button is disabled when canManage=false
 *  - Successful creation transitions to the one-time secret step
 *  - Secret is rendered exactly once; Done button dismisses the modal
 *  - API error surfaces in the form
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CreateApiKeyModal, type ApiKeyRecord } from './CreateApiKeyModal';

// ── Minimal CopyButton stub ────────────────────────────────────────────────
vi.mock('@/components/ui/CopyButton', () => ({
  CopyButton: ({ label }: { label: string }) => (
    <button aria-label={label}>Copy</button>
  ),
}));

const WORKSPACE_ID = 'ws-test-123';
const ACCESS_TOKEN = 'tok-test';

function makeKey(overrides: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
  return {
    id: 'key-1',
    name: 'Test key',
    keyPrefix: 'sk_live_abcd',
    scopes: ['wallets:read'],
    isActive: true,
    lastUsedAt: null,
    expiresAt: null,
    createdAt: new Date().toISOString(),
    workspaceId: WORKSPACE_ID,
    ...overrides,
  };
}

function setup(props: Partial<React.ComponentProps<typeof CreateApiKeyModal>> = {}) {
  const onClose = vi.fn();
  const onCreated = vi.fn();

  const utils = render(
    <CreateApiKeyModal
      isOpen={true}
      workspaceId={WORKSPACE_ID}
      accessToken={ACCESS_TOKEN}
      canManage={true}
      onClose={onClose}
      onCreated={onCreated}
      {...props}
    />,
  );

  return { ...utils, onClose, onCreated };
}

describe('CreateApiKeyModal — form step', () => {
  it('renders the create form when isOpen=true', () => {
    setup();
    expect(screen.getByRole('dialog', { name: 'Create API Key' })).toBeInTheDocument();
    expect(screen.getByLabelText('Key name')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /create key/i })).toBeInTheDocument();
  });

  it('renders nothing when isOpen=false', () => {
    setup({ isOpen: false });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows a validation error when name is empty', async () => {
    setup();
    // tick wallets:read checkbox
    fireEvent.click(screen.getByRole('checkbox', { name: /wallets:read/ }));
    fireEvent.click(screen.getByRole('button', { name: /create key/i }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Key name is required'),
    );
  });

  it('shows a validation error when no scopes are selected', async () => {
    setup();
    fireEvent.change(screen.getByLabelText('Key name'), {
      target: { value: 'my key' },
    });
    fireEvent.click(screen.getByRole('button', { name: /create key/i }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('at least one scope'),
    );
  });

  it('disables the Create button for viewers (canManage=false)', () => {
    setup({ canManage: false });
    const btn = screen.getByRole('button', { name: /create key/i });
    expect(btn).toBeDisabled();
    expect(screen.getByText(/api_keys:manage/)).toBeInTheDocument();
  });

  it('calls onClose when Cancel is clicked', () => {
    const { onClose } = setup();
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('CreateApiKeyModal — one-time secret step', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        key: makeKey(),
        secret: 'sk_live_supersecretvalue123456',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('transitions to secret step after successful creation', async () => {
    const { onCreated } = setup();

    fireEvent.change(screen.getByLabelText('Key name'), {
      target: { value: 'prod bot' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /wallets:read/ }));
    fireEvent.click(screen.getByRole('button', { name: /create key/i }));

    await waitFor(() =>
      expect(screen.getByRole('dialog', { name: 'API Key Created' })).toBeInTheDocument(),
    );

    // Secret is visible exactly once
    const secretEl = screen.getByTestId('api-key-secret');
    expect(secretEl).toHaveTextContent('sk_live_supersecretvalue123456');

    // One-time warning is present
    expect(screen.getByRole('alert')).toHaveTextContent('only time');

    // CopyButton is rendered
    expect(screen.getByRole('button', { name: 'Copy API key secret' })).toBeInTheDocument();

    // onCreated callback was called with the key record
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'key-1' }));
  });

  it('closes and clears secret when Done is clicked', async () => {
    const { onClose } = setup();

    fireEvent.change(screen.getByLabelText('Key name'), {
      target: { value: 'prod bot' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /wallets:read/ }));
    fireEvent.click(screen.getByRole('button', { name: /create key/i }));

    await waitFor(() =>
      expect(screen.getByTestId('done-button')).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByTestId('done-button'));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('surfaces API errors in the form without transitioning to secret step', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: { message: 'Workspace not found' } }),
    });

    setup();
    fireEvent.change(screen.getByLabelText('Key name'), {
      target: { value: 'bad key' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /wallets:read/ }));
    fireEvent.click(screen.getByRole('button', { name: /create key/i }));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Workspace not found'),
    );

    // Should NOT have transitioned to secret step
    expect(screen.queryByTestId('api-key-secret')).not.toBeInTheDocument();
  });
});
