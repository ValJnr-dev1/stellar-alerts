import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  DeliveryActivityCenter,
  type DeliveryActivityItemDTO,
} from './DeliveryActivityCenter';

const mockUseSession = vi.hoisted(() => vi.fn());
const mockUseWorkspaceMode = vi.hoisted(() => vi.fn());

vi.mock('next-auth/react', () => ({
  useSession: () => mockUseSession(),
}));

vi.mock('@/lib/workspace-mode', () => ({
  useWorkspaceMode: () => mockUseWorkspaceMode(),
}));

function makeDelivery(
  overrides: Partial<DeliveryActivityItemDTO> = {},
): DeliveryActivityItemDTO {
  const id = overrides.id ?? 'del_1';
  return {
    id,
    deliveryKey: `key_${id}`,
    channel: overrides.channel ?? 'webhook',
    destination: overrides.destination ?? 'https://hooks.acme.io/***',
    rawStatus: overrides.rawStatus ?? 'delivered',
    state: overrides.state ?? 'delivered',
    isTerminal: overrides.isTerminal ?? true,
    terminalState: overrides.terminalState ?? 'delivered',
    attemptCount: overrides.attemptCount ?? 1,
    maxAttempts: overrides.maxAttempts ?? 5,
    failureReason: overrides.failureReason ?? null,
    failureCategory: overrides.failureCategory ?? null,
    actionableHint: overrides.actionableHint ?? null,
    timestamps: {
      createdAt: '2026-12-20T12:00:00.000Z',
      updatedAt: '2026-12-20T12:00:05.000Z',
      lastAttemptAt: '2026-12-20T12:00:05.000Z',
      deliveredAt: '2026-12-20T12:00:05.000Z',
      terminalAt: '2026-12-20T12:00:05.000Z',
      quarantinedAt: null,
      ...overrides.timestamps,
    },
    wallet: {
      id: 'wal_1',
      publicKey: 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB222',
      label: 'Treasury Wallet',
      ...overrides.wallet,
    },
    payment: {
      id: `pay_${id}`,
      txHash: `txhash_${id}`,
      amount: '250.00',
      asset: 'USDC',
      receivedAt: '2026-12-20T11:59:59.000Z',
      ...overrides.payment,
    },
    deadLetter: overrides.deadLetter ?? null,
    retry: {
      eligible: false,
      workflow: null,
      deadLetterId: null,
      endpoint: null,
      reason: 'Delivery already succeeded.',
      ...overrides.retry,
    },
    attempts: overrides.attempts ?? [
      {
        id: `att_${id}_1`,
        attempt: 1,
        status: 'delivered',
        providerRequestId: 'prov_req_1',
        failureReason: null,
        createdAt: '2026-12-20T12:00:04.000Z',
        updatedAt: '2026-12-20T12:00:05.000Z',
      },
    ],
  };
}

const FIXTURE_QUEUED = makeDelivery({
  id: 'del_queued',
  channel: 'telegram',
  destination: 'tg:***4321',
  rawStatus: 'pending',
  state: 'queued',
  isTerminal: false,
  terminalState: null,
  attemptCount: 0,
  maxAttempts: 5,
  timestamps: {
    createdAt: '2026-12-20T12:10:00.000Z',
    updatedAt: '2026-12-20T12:10:00.000Z',
    lastAttemptAt: null,
    deliveredAt: null,
    terminalAt: null,
    quarantinedAt: null,
  },
  retry: {
    eligible: false,
    workflow: null,
    deadLetterId: null,
    endpoint: null,
    reason: 'Delivery is currently queued or in progress.',
  },
  attempts: [],
});

const FIXTURE_DELIVERED = makeDelivery({
  id: 'del_delivered',
  channel: 'email',
  destination: 'al***@acme.io',
  rawStatus: 'delivered',
  state: 'delivered',
  isTerminal: true,
  terminalState: 'delivered',
  attemptCount: 1,
  maxAttempts: 5,
});

const FIXTURE_RETRYING = makeDelivery({
  id: 'del_retrying',
  channel: 'webhook',
  destination: 'https://hooks.acme.io/***',
  rawStatus: 'failed',
  state: 'retrying',
  isTerminal: false,
  terminalState: null,
  attemptCount: 2,
  maxAttempts: 5,
  failureReason: 'HTTP 503 Service Unavailable (token=[REDACTED])',
  failureCategory: 'provider_unavailable',
  actionableHint: 'Upstream provider returned a server error. Safe to retry once the provider recovers.',
  timestamps: {
    createdAt: '2026-12-20T12:05:00.000Z',
    updatedAt: '2026-12-20T12:06:00.000Z',
    lastAttemptAt: '2026-12-20T12:06:00.000Z',
    deliveredAt: null,
    terminalAt: null,
    quarantinedAt: null,
  },
  retry: {
    eligible: true,
    workflow: 'delivery_retry',
    deadLetterId: null,
    endpoint: '/notifications/deliveries/del_retrying/retry',
    reason: null,
  },
  attempts: [
    {
      id: 'att_retry_2',
      attempt: 2,
      status: 'failed',
      providerRequestId: null,
      failureReason: 'HTTP 503 Service Unavailable',
      createdAt: '2026-12-20T12:06:00.000Z',
      updatedAt: '2026-12-20T12:06:00.000Z',
    },
  ],
});

const FIXTURE_TERMINAL_FAILURE = makeDelivery({
  id: 'del_terminal',
  channel: 'slack',
  destination: 'https://hooks.slack.com/services/[REDACTED]',
  rawStatus: 'exhausted',
  state: 'terminal_failure',
  isTerminal: true,
  terminalState: 'exhausted',
  attemptCount: 5,
  maxAttempts: 5,
  failureReason: 'HTTP 401 Unauthorized: Bearer [REDACTED_TOKEN]',
  failureCategory: 'auth_error',
  actionableHint: 'Channel credentials or webhook signature were rejected. Verify channel configuration before retrying.',
  timestamps: {
    createdAt: '2026-12-20T11:00:00.000Z',
    updatedAt: '2026-12-20T11:15:00.000Z',
    lastAttemptAt: '2026-12-20T11:15:00.000Z',
    deliveredAt: null,
    terminalAt: '2026-12-20T11:15:00.000Z',
    quarantinedAt: null,
  },
  retry: {
    eligible: false,
    workflow: null,
    deadLetterId: null,
    endpoint: null,
    reason: 'Retry budget exhausted with no replayable dead-letter entry.',
  },
});

const FIXTURE_QUARANTINED = makeDelivery({
  id: 'del_quarantined',
  channel: 'webhook',
  destination: 'https://hooks.partner.io/***',
  rawStatus: 'exhausted',
  state: 'quarantined',
  isTerminal: true,
  terminalState: 'quarantined',
  attemptCount: 5,
  maxAttempts: 5,
  failureReason: 'Request timed out after 10000ms (ETIMEDOUT)',
  failureCategory: 'timeout',
  actionableHint: 'Provider timed out before acknowledging delivery. Retry when the endpoint is responsive.',
  timestamps: {
    createdAt: '2026-12-20T10:00:00.000Z',
    updatedAt: '2026-12-20T10:15:00.000Z',
    lastAttemptAt: '2026-12-20T10:15:00.000Z',
    deliveredAt: null,
    terminalAt: '2026-12-20T10:15:00.000Z',
    quarantinedAt: '2026-12-20T10:15:00.000Z',
  },
  deadLetter: {
    id: 'cldeadletter00000000000009',
    status: 'pending',
    failureClass: 'retryable',
    retryCount: 0,
    quarantinedAt: '2026-12-20T10:15:00.000Z',
    failedAt: '2026-12-20T10:15:00.000Z',
  },
  retry: {
    eligible: true,
    workflow: 'dead_letter_replay',
    deadLetterId: 'cldeadletter00000000000009',
    endpoint: '/notifications/deliveries/del_quarantined/retry',
    reason: null,
  },
});

describe('DeliveryActivityCenter (#1212)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseSession.mockReturnValue({
      data: { accessToken: 'test-jwt-token' },
    });
    mockUseWorkspaceMode.mockReturnValue({
      activeWorkspace: {
        id: 'ws_alpha',
        name: 'Alpha Treasury',
        type: 'business',
        status: 'active',
        memberId: 'mem_1',
        membershipRole: 'owner',
        grantedExperiences: ['merchant', 'developer'],
        permissions: ['payments:read', 'wallets:read', 'wallets:manage'],
      },
      can: (perm: string) => ['payments:read', 'wallets:read', 'wallets:manage'].includes(perm),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders queued, delivered, retrying, terminal-failure, and quarantined states with accurate retry visibility', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        workspaceId: 'ws_alpha',
        deliveries: [
          FIXTURE_QUEUED,
          FIXTURE_DELIVERED,
          FIXTURE_RETRYING,
          FIXTURE_TERMINAL_FAILURE,
          FIXTURE_QUARANTINED,
        ],
        pagination: { limit: 20, hasNextPage: false },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<DeliveryActivityCenter />);

    await waitFor(() => {
      expect(screen.getByTestId('delivery-row-del_queued')).toBeInTheDocument();
    });

    // Active workspace header was sent on fetch
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/notifications/deliveries?limit=20'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer test-jwt-token',
          'x-workspace-id': 'ws_alpha',
        }),
      }),
    );

    // 1. Queued state: non-terminal, 0 / 5 attempts, NO retry button
    expect(screen.getByTestId('delivery-state-del_queued')).toHaveTextContent('Queued');
    expect(screen.getByTestId('delivery-attempts-del_queued')).toHaveTextContent('0 / 5');
    expect(screen.queryByTestId('delivery-terminal-del_queued')).not.toBeInTheDocument();
    expect(screen.queryByTestId('delivery-retry-del_queued')).not.toBeInTheDocument();

    // 2. Delivered state: terminal, 1 / 5 attempts, NO retry button
    expect(screen.getByTestId('delivery-state-del_delivered')).toHaveTextContent('Delivered');
    expect(screen.getByTestId('delivery-terminal-del_delivered')).toHaveTextContent('Terminal · Delivered');
    expect(screen.getByTestId('delivery-attempts-del_delivered')).toHaveTextContent('1 / 5');
    expect(screen.queryByTestId('delivery-retry-del_delivered')).not.toBeInTheDocument();

    // 3. Retrying state: non-terminal, 2 / 5 attempts, redacted error shown, Retry button SHOWN
    expect(screen.getByTestId('delivery-state-del_retrying')).toHaveTextContent('Retrying');
    expect(screen.getByTestId('delivery-attempts-del_retrying')).toHaveTextContent('2 / 5');
    expect(screen.getByTestId('delivery-failure-del_retrying')).toHaveTextContent(
      'HTTP 503 Service Unavailable (token=[REDACTED])',
    );
    expect(screen.getByTestId('delivery-retry-del_retrying')).toBeEnabled();

    // 4. Terminal failure state (exhausted, no DLQ): terminal, 5 / 5 attempts, redacted error, NO retry button
    expect(screen.getByTestId('delivery-state-del_terminal')).toHaveTextContent('Terminal Failure');
    expect(screen.getByTestId('delivery-terminal-del_terminal')).toHaveTextContent('Terminal · Exhausted');
    expect(screen.getByTestId('delivery-attempts-del_terminal')).toHaveTextContent('5 / 5');
    expect(screen.getByTestId('delivery-failure-del_terminal')).toHaveTextContent(
      'HTTP 401 Unauthorized: Bearer [REDACTED_TOKEN]',
    );
    expect(screen.queryByTestId('delivery-retry-del_terminal')).not.toBeInTheDocument();

    // 5. Quarantined terminal failure with pending DLQ: terminal, DLQ link + Retry button SHOWN
    expect(screen.getByTestId('delivery-state-del_quarantined')).toHaveTextContent('Quarantined');
    expect(screen.getByTestId('delivery-terminal-del_quarantined')).toHaveTextContent('Terminal · Quarantined');
    expect(screen.getByTestId('delivery-dlq-link-del_quarantined')).toBeInTheDocument();
    expect(screen.getByTestId('delivery-retry-del_quarantined')).toBeEnabled();
  });

  it('applies channel, wallet, status, and time filters and traverses cursor pages', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          workspaceId: 'ws_alpha',
          deliveries: [FIXTURE_DELIVERED],
          pagination: { limit: 20, nextCursor: 'cursor_page_2', hasNextPage: true },
        }),
      })
      .mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          workspaceId: 'ws_alpha',
          deliveries: [FIXTURE_RETRYING],
          pagination: { limit: 20, hasNextPage: false },
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <DeliveryActivityCenter
        wallets={[
          {
            id: 'wal_1',
            publicKey: 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB222',
            label: 'Treasury Wallet',
          },
        ]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('delivery-next-page')).toBeEnabled();
    });

    // Advance to page 2 via cursor
    fireEvent.click(screen.getByTestId('delivery-next-page'));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenLastCalledWith(
        expect.stringContaining('cursor=cursor_page_2'),
        expect.anything(),
      );
    });

    // Filter by channel, wallet, status, and time window — resets cursor
    fireEvent.change(screen.getByTestId('delivery-channel-filter'), { target: { value: 'webhook' } });
    fireEvent.change(screen.getByTestId('delivery-wallet-filter'), { target: { value: 'wal_1' } });
    fireEvent.change(screen.getByTestId('delivery-status-filter'), { target: { value: 'retrying' } });
    fireEvent.change(screen.getByTestId('delivery-time-filter'), { target: { value: '24h' } });

    await waitFor(() => {
      const lastUrl = String(fetchMock.mock.calls.at(-1)?.[0] ?? '');
      expect(lastUrl).toContain('channel=webhook');
      expect(lastUrl).toContain('walletId=wal_1');
      expect(lastUrl).toContain('status=retrying');
      expect(lastUrl).toContain('from=');
      expect(lastUrl).not.toContain('cursor=');
    });
  });

  it('invokes the idempotent retry endpoint with Idempotency-Key and opens the attempt detail drawer', async () => {
    const onInspectDeadLetter = vi.fn();
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/notifications/deliveries/del_quarantined/retry')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            message: 'Replayed; provider acknowledged the delivery',
            workflow: 'dead_letter_replay',
            deliveryId: 'del_quarantined',
            deadLetterId: 'cldeadletter00000000000009',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          workspaceId: 'ws_alpha',
          deliveries: [FIXTURE_QUARANTINED],
          pagination: { limit: 20, hasNextPage: false },
        }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<DeliveryActivityCenter onInspectDeadLetter={onInspectDeadLetter} />);

    await waitFor(() => {
      expect(screen.getByTestId('delivery-retry-del_quarantined')).toBeInTheDocument();
    });

    // Click DLQ link callback
    fireEvent.click(screen.getByTestId('delivery-dlq-link-del_quarantined'));
    expect(onInspectDeadLetter).toHaveBeenCalledWith('cldeadletter00000000000009');

    // Open detail drawer
    fireEvent.click(screen.getByTestId('delivery-details-del_quarantined'));
    expect(screen.getByTestId('delivery-detail-drawer')).toBeInTheDocument();
    expect(screen.getByText('txhash_del_quarantined')).toBeInTheDocument();

    // Trigger Retry
    fireEvent.click(screen.getByTestId('delivery-retry-del_quarantined'));

    await waitFor(() => {
      expect(screen.getByTestId('delivery-action-feedback')).toHaveTextContent(
        'Replayed; provider acknowledged the delivery',
      );
    });

    const retryCall = fetchMock.mock.calls.find(
      ([url, init]) =>
        typeof url === 'string' &&
        url.endsWith('/notifications/deliveries/del_quarantined/retry') &&
        init?.method === 'POST',
    );
    expect(retryCall).toBeTruthy();
    expect(retryCall?.[1]?.headers).toEqual(
      expect.objectContaining({
        Authorization: 'Bearer test-jwt-token',
        'x-workspace-id': 'ws_alpha',
        'Idempotency-Key': expect.stringMatching(/^delivery-retry-del_quarantined-a5-/),
      }),
    );
  });

  it('disables retry button for read-only workspace viewers', async () => {
    mockUseWorkspaceMode.mockReturnValue({
      activeWorkspace: {
        id: 'ws_alpha',
        name: 'Alpha Treasury',
        type: 'business',
        status: 'active',
        memberId: 'mem_viewer',
        membershipRole: 'viewer',
        grantedExperiences: ['merchant'],
        permissions: ['payments:read', 'wallets:read'],
      },
      can: (perm: string) => ['payments:read', 'wallets:read'].includes(perm),
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          workspaceId: 'ws_alpha',
          deliveries: [FIXTURE_RETRYING],
          pagination: { limit: 20, hasNextPage: false },
        }),
      }),
    );

    render(<DeliveryActivityCenter />);

    await waitFor(() => {
      expect(screen.getByTestId('delivery-retry-del_retrying')).toBeDisabled();
    });
  });
});
