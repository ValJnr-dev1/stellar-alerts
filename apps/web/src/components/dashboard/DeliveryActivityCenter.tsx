'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import { useWorkspaceMode } from '@/lib/workspace-mode';

export type DeliveryActivityState =
  | 'queued'
  | 'retrying'
  | 'delivered'
  | 'quarantined'
  | 'terminal_failure'
  | 'suppressed'
  | 'skipped';

export interface DeliveryAttemptSummaryDTO {
  id: string;
  attempt: number;
  status: string;
  providerRequestId: string | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveryActivityItemDTO {
  id: string;
  deliveryKey: string;
  channel: string;
  destination: string;
  rawStatus: string;
  state: DeliveryActivityState;
  isTerminal: boolean;
  terminalState: 'delivered' | 'exhausted' | 'quarantined' | 'suppressed' | 'skipped' | null;
  attemptCount: number;
  maxAttempts: number;
  failureReason: string | null;
  failureCategory: string | null;
  actionableHint: string | null;
  timestamps: {
    createdAt: string;
    updatedAt: string;
    lastAttemptAt: string | null;
    deliveredAt: string | null;
    terminalAt: string | null;
    quarantinedAt: string | null;
  };
  wallet: {
    id: string;
    publicKey: string;
    label: string | null;
  };
  payment: {
    id: string;
    txHash: string;
    amount: string;
    asset: string;
    receivedAt: string;
  };
  deadLetter: {
    id: string;
    status: string;
    failureClass: string;
    retryCount: number;
    quarantinedAt: string | null;
    failedAt: string;
  } | null;
  retry: {
    eligible: boolean;
    workflow: 'dead_letter_replay' | 'delivery_retry' | null;
    deadLetterId: string | null;
    endpoint: string | null;
    reason: string | null;
  };
  attempts: DeliveryAttemptSummaryDTO[];
}

export interface DeliveryActivityWalletOption {
  id: string;
  publicKey: string;
  label?: string | null;
}

interface DeliveryActivityListResponse {
  success?: boolean;
  workspaceId?: string;
  deliveries?: DeliveryActivityItemDTO[];
  pagination?: {
    limit: number;
    nextCursor?: string;
    hasNextPage: boolean;
  };
  error?: { message?: string } | string;
}

interface DeliveryFilters {
  timePreset: '' | '1h' | '24h' | '7d' | '30d' | 'custom';
  from: string;
  to: string;
  channel: string;
  walletId: string;
  status: string;
  q: string;
}

export interface DeliveryActivityCenterProps {
  /** Optional wallet list for the wallet filter dropdown. */
  wallets?: DeliveryActivityWalletOption[];
  /** Optional callback invoked when the operator clicks to inspect a dead-letter entry. */
  onInspectDeadLetter?: (deadLetterId: string) => void;
  /** Optional page size override (defaults to 20). */
  pageSize?: number;
}

const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_BASE_URL ||
  process.env.NEXT_PUBLIC_API_URL ||
  'http://localhost:3001';

const CHANNELS = ['webhook', 'telegram', 'email', 'whatsapp', 'discord', 'slack', 'push'] as const;

const CHANNEL_STYLES: Record<string, string> = {
  webhook: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/30',
  telegram: 'text-sky-300 bg-sky-500/10 border-sky-500/30',
  email: 'text-violet-300 bg-violet-500/10 border-violet-500/30',
  whatsapp: 'text-green-300 bg-green-500/10 border-green-500/30',
  discord: 'text-indigo-300 bg-indigo-500/10 border-indigo-500/30',
  slack: 'text-fuchsia-300 bg-fuchsia-500/10 border-fuchsia-500/30',
  push: 'text-cyan-300 bg-cyan-500/10 border-cyan-500/30',
};

const STATE_META: Record<
  DeliveryActivityState,
  { label: string; badgeClass: string; terminalLabel?: string }
> = {
  queued: {
    label: 'Queued',
    badgeClass: 'text-sky-300 bg-sky-500/10 border-sky-500/30',
  },
  retrying: {
    label: 'Retrying',
    badgeClass: 'text-amber-300 bg-amber-500/10 border-amber-500/30',
  },
  delivered: {
    label: 'Delivered',
    badgeClass: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/30',
    terminalLabel: 'Terminal · Delivered',
  },
  quarantined: {
    label: 'Quarantined',
    badgeClass: 'text-rose-300 bg-rose-500/10 border-rose-500/30',
    terminalLabel: 'Terminal · Quarantined',
  },
  terminal_failure: {
    label: 'Terminal Failure',
    badgeClass: 'text-red-300 bg-red-500/10 border-red-500/30',
    terminalLabel: 'Terminal · Exhausted',
  },
  suppressed: {
    label: 'Suppressed',
    badgeClass: 'text-zinc-300 bg-zinc-500/10 border-zinc-500/30',
    terminalLabel: 'Terminal · Suppressed',
  },
  skipped: {
    label: 'Skipped',
    badgeClass: 'text-slate-300 bg-slate-500/10 border-slate-500/30',
    terminalLabel: 'Terminal · Skipped',
  },
};

const EMPTY_FILTERS: DeliveryFilters = {
  timePreset: '',
  from: '',
  to: '',
  channel: '',
  walletId: '',
  status: '',
  q: '',
};

function channelBadgeClass(channel: string): string {
  const base = channel.split(':')[0].toLowerCase();
  return CHANNEL_STYLES[base] ?? 'text-gray-300 bg-white/5 border-white/15';
}

function formatTimestamp(value: string | null | undefined): string {
  if (!value) return '—';
  try {
    return new Date(value).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return value;
  }
}

function shortenKey(key: string): string {
  if (key.length <= 12) return key;
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

function resolveTimeRange(filters: DeliveryFilters): { from?: string; to?: string } {
  if (filters.timePreset === 'custom') {
    return {
      from: filters.from ? new Date(filters.from).toISOString() : undefined,
      to: filters.to ? new Date(filters.to).toISOString() : undefined,
    };
  }
  const durationsMs: Record<string, number> = {
    '1h': 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000,
  };
  const ms = durationsMs[filters.timePreset];
  if (!ms) return {};
  return { from: new Date(Date.now() - ms).toISOString() };
}

function extractErrorMessage(payload: DeliveryActivityListResponse, fallback: string): string {
  if (!payload?.error) return fallback;
  if (typeof payload.error === 'string') return payload.error;
  return payload.error.message || fallback;
}

/**
 * Workspace-Scoped Notification Delivery Activity Center (#1212).
 *
 * Displays a unified, searchable delivery history across notification channels
 * for the active workspace, showing attempt counts, lifecycle timestamps,
 * terminal state, redacted provider error summaries, stable cursor pagination,
 * and idempotent retry actions strictly for eligible deliveries.
 */
export function DeliveryActivityCenter({
  wallets: externalWallets,
  onInspectDeadLetter,
  pageSize = 20,
}: DeliveryActivityCenterProps) {
  const { data: session } = useSession();
  const { activeWorkspace, can } = useWorkspaceMode();
  const accessToken = session?.accessToken;
  const workspaceId = activeWorkspace.id;
  const canRetry = can('wallets:manage');

  const [items, setItems] = useState<DeliveryActivityItemDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<DeliveryFilters>(EMPTY_FILTERS);
  const [cursorStack, setCursorStack] = useState<(string | undefined)[]>([undefined]);
  const [pageIndex, setPageIndex] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [hasNextPage, setHasNextPage] = useState(false);

  const [selected, setSelected] = useState<DeliveryActivityItemDTO | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retrySequenceRef = useRef(0);

  // Build wallet options from caller prop plus any wallets seen in returned rows
  const walletOptions = useMemo(() => {
    const map = new Map<string, DeliveryActivityWalletOption>();
    for (const w of externalWallets ?? []) {
      map.set(w.id, w);
    }
    for (const item of items) {
      if (!map.has(item.wallet.id)) {
        map.set(item.wallet.id, item.wallet);
      }
    }
    return Array.from(map.values());
  }, [externalWallets, items]);

  const fetchPage = useCallback(
    async (activeFilters: DeliveryFilters, cursor: string | undefined) => {
      if (!accessToken) {
        setLoading(false);
        return;
      }

      setLoading(true);
      setError(null);

      try {
        const params = new URLSearchParams();
        params.set('limit', String(pageSize));
        if (cursor) params.set('cursor', cursor);
        if (activeFilters.channel) params.set('channel', activeFilters.channel);
        if (activeFilters.walletId) params.set('walletId', activeFilters.walletId);
        if (activeFilters.status) params.set('status', activeFilters.status);
        if (activeFilters.q.trim()) params.set('q', activeFilters.q.trim());

        const { from, to } = resolveTimeRange(activeFilters);
        if (from) params.set('from', from);
        if (to) params.set('to', to);

        const res = await fetch(`${API_BASE_URL}/notifications/deliveries?${params.toString()}`, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'x-workspace-id': workspaceId,
          },
        });

        const data = (await res.json().catch(() => ({}))) as DeliveryActivityListResponse;
        if (!res.ok || !Array.isArray(data.deliveries)) {
          throw new Error(extractErrorMessage(data, 'Failed to load notification delivery history'));
        }

        setItems(data.deliveries);
        setNextCursor(data.pagination?.nextCursor);
        setHasNextPage(Boolean(data.pagination?.hasNextPage));
      } catch (err) {
        setError((err as Error).message || 'Failed to load notification delivery history');
      } finally {
        setLoading(false);
      }
    },
    [accessToken, workspaceId, pageSize],
  );

  // Reset pagination & reload whenever workspace or auth token changes
  useEffect(() => {
    setCursorStack([undefined]);
    setPageIndex(0);
    setSelected(null);
    setActionFeedback(null);
    void fetchPage(filters, undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, accessToken]);

  useEffect(() => {
    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    };
  }, []);

  const applyFilterChange = useCallback(
    (nextFilters: DeliveryFilters, debounce = false) => {
      setFilters(nextFilters);
      setCursorStack([undefined]);
      setPageIndex(0);

      if (searchTimerRef.current) {
        clearTimeout(searchTimerRef.current);
        searchTimerRef.current = null;
      }

      if (debounce) {
        searchTimerRef.current = setTimeout(() => {
          void fetchPage(nextFilters, undefined);
        }, 300);
      } else {
        void fetchPage(nextFilters, undefined);
      }
    },
    [fetchPage],
  );

  const handleNextPage = useCallback(() => {
    if (!hasNextPage || !nextCursor) return;
    const nextIdx = pageIndex + 1;
    setCursorStack((prev) => {
      const updated = prev.slice(0, nextIdx);
      updated.push(nextCursor);
      return updated;
    });
    setPageIndex(nextIdx);
    void fetchPage(filters, nextCursor);
  }, [hasNextPage, nextCursor, pageIndex, filters, fetchPage]);

  const handlePrevPage = useCallback(() => {
    if (pageIndex <= 0) return;
    const prevIdx = pageIndex - 1;
    const prevCursor = cursorStack[prevIdx];
    setPageIndex(prevIdx);
    void fetchPage(filters, prevCursor);
  }, [pageIndex, cursorStack, filters, fetchPage]);

  const handleRetry = useCallback(
    async (item: DeliveryActivityItemDTO) => {
      if (!accessToken || !item.retry.eligible || !canRetry) return;
      setRetryingId(item.id);
      setActionFeedback(null);
      retrySequenceRef.current += 1;

      const idempotencyKey = `delivery-retry-${item.id}-a${item.attemptCount}-${retrySequenceRef.current}`;

      try {
        const res = await fetch(`${API_BASE_URL}/notifications/deliveries/${item.id}/retry`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'x-workspace-id': workspaceId,
            'Idempotency-Key': idempotencyKey,
          },
        });
        const data = (await res.json().catch(() => ({}))) as {
          success?: boolean;
          message?: string;
          error?: { message?: string } | string;
        };

        if (!res.ok) {
          const msg =
            typeof data.error === 'string'
              ? data.error
              : data.error?.message || data.message || 'Retry request failed';
          throw new Error(msg);
        }

        setActionFeedback({
          type: 'success',
          message: data.message || 'Retry dispatched via the idempotent workflow.',
        });

        await fetchPage(filters, cursorStack[pageIndex]);
        if (selected?.id === item.id) {
          const detailRes = await fetch(`${API_BASE_URL}/notifications/deliveries/${item.id}`, {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'x-workspace-id': workspaceId,
            },
          });
          if (detailRes.ok) {
            const detailData = (await detailRes.json()) as {
              delivery?: DeliveryActivityItemDTO;
            };
            if (detailData.delivery) setSelected(detailData.delivery);
          }
        }
      } catch (err) {
        setActionFeedback({
          type: 'error',
          message: (err as Error).message || 'Failed to retry delivery',
        });
      } finally {
        setRetryingId(null);
      }
    },
    [accessToken, workspaceId, canRetry, fetchPage, filters, cursorStack, pageIndex, selected],
  );

  const hasActiveFilters =
    Boolean(filters.timePreset) ||
    Boolean(filters.channel) ||
    Boolean(filters.walletId) ||
    Boolean(filters.status) ||
    Boolean(filters.q.trim());

  return (
    <div className="space-y-5" data-testid="delivery-activity-center">
      {/* Header & Workspace Badge */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <span
            data-testid="delivery-workspace-badge"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-cyan-500/10 border border-cyan-500/30 text-cyan-200"
          >
            Workspace: {activeWorkspace.name}
          </span>
          <span className="text-xs text-gray-500">
            Unified lifecycle across webhook, Telegram, email, WhatsApp, Discord, Slack &amp; Push
          </span>
        </div>

        <div className="flex items-center gap-2">
          {hasActiveFilters && (
            <button
              type="button"
              onClick={() => applyFilterChange(EMPTY_FILTERS)}
              data-testid="delivery-clear-filters"
              className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-xs text-gray-300 transition-colors cursor-pointer"
            >
              Clear filters
            </button>
          )}
          <button
            type="button"
            onClick={() => void fetchPage(filters, cursorStack[pageIndex])}
            data-testid="delivery-refresh"
            className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-xs text-gray-200 transition-colors cursor-pointer"
          >
            Refresh
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <select
          aria-label="Filter by time window"
          value={filters.timePreset}
          onChange={(e) =>
            applyFilterChange({
              ...filters,
              timePreset: e.target.value as DeliveryFilters['timePreset'],
            })
          }
          data-testid="delivery-time-filter"
          className="px-3 py-2 rounded-xl bg-[#12121f] border border-white/10 text-sm text-gray-200 focus:outline-none focus:border-cyan-500/50"
        >
          <option value="">All time</option>
          <option value="1h">Last 1 hour</option>
          <option value="24h">Last 24 hours</option>
          <option value="7d">Last 7 days</option>
          <option value="30d">Last 30 days</option>
          <option value="custom">Custom range</option>
        </select>

        <select
          aria-label="Filter by channel"
          value={filters.channel}
          onChange={(e) => applyFilterChange({ ...filters, channel: e.target.value })}
          data-testid="delivery-channel-filter"
          className="px-3 py-2 rounded-xl bg-[#12121f] border border-white/10 text-sm text-gray-200 focus:outline-none focus:border-cyan-500/50"
        >
          <option value="">All channels</option>
          {CHANNELS.map((ch) => (
            <option key={ch} value={ch}>
              {ch}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter by wallet"
          value={filters.walletId}
          onChange={(e) => applyFilterChange({ ...filters, walletId: e.target.value })}
          data-testid="delivery-wallet-filter"
          className="px-3 py-2 rounded-xl bg-[#12121f] border border-white/10 text-sm text-gray-200 focus:outline-none focus:border-cyan-500/50"
        >
          <option value="">All wallets</option>
          {walletOptions.map((wallet) => (
            <option key={wallet.id} value={wallet.id}>
              {wallet.label ? `${wallet.label} (${shortenKey(wallet.publicKey)})` : shortenKey(wallet.publicKey)}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter by status"
          value={filters.status}
          onChange={(e) => applyFilterChange({ ...filters, status: e.target.value })}
          data-testid="delivery-status-filter"
          className="px-3 py-2 rounded-xl bg-[#12121f] border border-white/10 text-sm text-gray-200 focus:outline-none focus:border-cyan-500/50"
        >
          <option value="">All statuses</option>
          <option value="queued">Queued</option>
          <option value="retrying">Retrying</option>
          <option value="delivered">Delivered</option>
          <option value="quarantined">Quarantined</option>
          <option value="terminal_failure">Terminal Failure</option>
          <option value="suppressed">Suppressed</option>
          <option value="skipped">Skipped</option>
        </select>

        <input
          type="search"
          aria-label="Search delivery activity"
          value={filters.q}
          onChange={(e) => applyFilterChange({ ...filters, q: e.target.value }, true)}
          placeholder="Search tx hash, wallet, or error"
          data-testid="delivery-search-input"
          className="px-3 py-2 rounded-xl bg-[#12121f] border border-white/10 text-sm text-gray-200 placeholder-gray-500 focus:outline-none focus:border-cyan-500/50"
        />
      </div>

      {/* Custom Time Range Inputs */}
      {filters.timePreset === 'custom' && (
        <div className="flex flex-wrap items-center gap-3 p-3 rounded-xl bg-white/[0.03] border border-white/10">
          <label className="flex items-center gap-2 text-xs text-gray-400">
            <span>From</span>
            <input
              type="datetime-local"
              value={filters.from}
              onChange={(e) => applyFilterChange({ ...filters, from: e.target.value })}
              data-testid="delivery-from-input"
              className="px-2.5 py-1.5 rounded-lg bg-[#12121f] border border-white/10 text-xs text-gray-200"
            />
          </label>
          <label className="flex items-center gap-2 text-xs text-gray-400">
            <span>To</span>
            <input
              type="datetime-local"
              value={filters.to}
              onChange={(e) => applyFilterChange({ ...filters, to: e.target.value })}
              data-testid="delivery-to-input"
              className="px-2.5 py-1.5 rounded-lg bg-[#12121f] border border-white/10 text-xs text-gray-200"
            />
          </label>
        </div>
      )}

      {/* Action feedback */}
      {actionFeedback && (
        <div
          role={actionFeedback.type === 'error' ? 'alert' : 'status'}
          data-testid="delivery-action-feedback"
          className={`px-4 py-2.5 rounded-xl border text-xs ${
            actionFeedback.type === 'error'
              ? 'bg-red-950/30 border-red-500/30 text-red-200'
              : 'bg-emerald-950/30 border-emerald-500/30 text-emerald-200'
          }`}
        >
          {actionFeedback.message}
        </div>
      )}

      {/* Table / States */}
      {loading ? (
        <div className="text-sm text-gray-400 py-10 text-center bg-white/[0.02] rounded-2xl border border-white/10">
          Loading delivery activity…
        </div>
      ) : error ? (
        <div
          role="alert"
          className="text-sm text-red-400 py-8 px-4 text-center bg-red-950/20 rounded-2xl border border-red-500/30"
        >
          {error}
        </div>
      ) : items.length === 0 ? (
        <div
          data-testid="delivery-empty-state"
          className="text-sm text-gray-400 py-10 px-4 text-center bg-white/[0.03] rounded-2xl border border-white/10"
        >
          No notification deliveries match the current filters in {activeWorkspace.name}.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#0c0c14]/70">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wider text-gray-500 border-b border-white/10">
                <th className="px-4 py-3">Channel</th>
                <th className="px-4 py-3">State</th>
                <th className="px-4 py-3">Wallet &amp; Alert</th>
                <th className="px-4 py-3">Attempts</th>
                <th className="px-4 py-3">Timestamps</th>
                <th className="px-4 py-3">Failure Reason</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const stateMeta = STATE_META[item.state] ?? STATE_META.queued;
                const terminalTimestamp =
                  item.timestamps.deliveredAt ??
                  item.timestamps.quarantinedAt ??
                  item.timestamps.terminalAt ??
                  item.timestamps.lastAttemptAt;

                return (
                  <tr
                    key={item.id}
                    data-testid={`delivery-row-${item.id}`}
                    className="border-b border-white/5 hover:bg-white/[0.04] transition-colors align-top"
                  >
                    <td className="px-4 py-3 whitespace-nowrap">
                      <span
                        className={`inline-flex px-2.5 py-1 rounded-full border text-xs font-semibold ${channelBadgeClass(item.channel)}`}
                      >
                        {item.channel}
                      </span>
                      {item.destination && (
                        <div className="font-mono text-[11px] text-gray-500 mt-1 max-w-[160px] truncate">
                          {item.destination}
                        </div>
                      )}
                    </td>

                    <td className="px-4 py-3 whitespace-nowrap">
                      <span
                        data-testid={`delivery-state-${item.id}`}
                        className={`inline-flex px-2.5 py-1 rounded-full border text-xs font-semibold ${stateMeta.badgeClass}`}
                      >
                        {stateMeta.label}
                      </span>
                      {item.isTerminal && stateMeta.terminalLabel && (
                        <div
                          data-testid={`delivery-terminal-${item.id}`}
                          className="text-[10px] uppercase tracking-wider text-gray-500 mt-1"
                        >
                          {stateMeta.terminalLabel}
                        </div>
                      )}
                    </td>

                    <td className="px-4 py-3">
                      <div className="text-xs font-medium text-gray-200">
                        {item.wallet.label || shortenKey(item.wallet.publicKey)}
                      </div>
                      <div className="text-[11px] text-gray-400 mt-0.5">
                        {item.payment.amount} {item.payment.asset} ·{' '}
                        <span className="font-mono text-gray-500">
                          {shortenKey(item.payment.txHash)}
                        </span>
                      </div>
                    </td>

                    <td
                      className="px-4 py-3 text-xs text-gray-300 whitespace-nowrap"
                      data-testid={`delivery-attempts-${item.id}`}
                    >
                      <span className="font-semibold text-white">{item.attemptCount}</span>
                      <span className="text-gray-500"> / {item.maxAttempts}</span>
                    </td>

                    <td className="px-4 py-3 text-xs text-gray-400 whitespace-nowrap space-y-0.5">
                      <div>Created: {formatTimestamp(item.timestamps.createdAt)}</div>
                      {terminalTimestamp && (
                        <div className="text-[11px] text-gray-500">
                          {item.timestamps.deliveredAt
                            ? `Delivered: ${formatTimestamp(item.timestamps.deliveredAt)}`
                            : item.timestamps.quarantinedAt
                              ? `Quarantined: ${formatTimestamp(item.timestamps.quarantinedAt)}`
                              : item.timestamps.terminalAt
                                ? `Ended: ${formatTimestamp(item.timestamps.terminalAt)}`
                                : `Last attempt: ${formatTimestamp(item.timestamps.lastAttemptAt)}`}
                        </div>
                      )}
                    </td>

                    <td className="px-4 py-3 max-w-[280px]">
                      {item.failureReason ? (
                        <div className="space-y-1">
                          <p
                            data-testid={`delivery-failure-${item.id}`}
                            className="text-xs text-red-200/90 line-clamp-2 break-words"
                            title={item.failureReason}
                          >
                            {item.failureReason}
                          </p>
                          {item.actionableHint && (
                            <p className="text-[11px] text-gray-500 line-clamp-2">
                              {item.actionableHint}
                            </p>
                          )}
                        </div>
                      ) : (
                        <span className="text-xs text-gray-600">—</span>
                      )}
                    </td>

                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-2">
                        {item.retry.eligible && (
                          <button
                            type="button"
                            disabled={retryingId === item.id || !canRetry}
                            onClick={() => void handleRetry(item)}
                            data-testid={`delivery-retry-${item.id}`}
                            title={
                              canRetry
                                ? 'Retry delivery through the existing idempotent workflow'
                                : 'Write permissions required to retry deliveries'
                            }
                            className="px-3 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/40 text-cyan-200 text-xs font-semibold transition-all disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                          >
                            {retryingId === item.id ? 'Retrying…' : 'Retry'}
                          </button>
                        )}
                        {item.deadLetter &&
                          (onInspectDeadLetter ? (
                            <button
                              type="button"
                              onClick={() => onInspectDeadLetter(item.deadLetter!.id)}
                              data-testid={`delivery-dlq-link-${item.id}`}
                              className="px-2.5 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-200 text-xs font-medium transition-colors cursor-pointer"
                            >
                              DLQ
                            </button>
                          ) : (
                            <a
                              href="#dead-letter-queue"
                              data-testid={`delivery-dlq-link-${item.id}`}
                              className="px-2.5 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-200 text-xs font-medium transition-colors"
                            >
                              DLQ
                            </a>
                          ))}
                        <button
                          type="button"
                          onClick={() => setSelected(item)}
                          data-testid={`delivery-details-${item.id}`}
                          className="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-gray-300 text-xs transition-colors cursor-pointer"
                        >
                          Details
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Cursor Pagination */}
      {(pageIndex > 0 || hasNextPage) && (
        <div
          data-testid="delivery-pagination"
          className="flex items-center justify-between text-xs text-gray-400"
        >
          <span>
            Page {pageIndex + 1} · Showing {items.length} deliver{items.length === 1 ? 'y' : 'ies'}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={pageIndex === 0 || loading}
              onClick={handlePrevPage}
              data-testid="delivery-prev-page"
              className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 disabled:opacity-40 cursor-pointer"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={!hasNextPage || loading}
              onClick={handleNextPage}
              data-testid="delivery-next-page"
              className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 disabled:opacity-40 cursor-pointer"
            >
              Next
            </button>
          </div>
        </div>
      )}

      {/* Delivery Detail Drawer */}
      {selected && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-end bg-black/60 backdrop-blur-sm p-4"
          onClick={() => setSelected(null)}
        >
          <div
            className="w-full max-w-lg h-[90vh] overflow-y-auto bg-[#0a0a14] border border-white/15 rounded-3xl p-6 space-y-5"
            onClick={(e) => e.stopPropagation()}
            data-testid="delivery-detail-drawer"
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 className="text-lg font-bold text-white">Delivery Lifecycle Detail</h3>
                <p className="text-xs font-mono text-gray-500 mt-1">{selected.id}</p>
              </div>
              <button
                type="button"
                onClick={() => setSelected(null)}
                aria-label="Close delivery detail"
                className="text-gray-400 hover:text-white transition-colors cursor-pointer"
              >
                ✕
              </button>
            </div>

            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-xs">
              <div>
                <dt className="text-gray-500 uppercase tracking-wider text-[10px] font-bold">Channel</dt>
                <dd className="text-gray-200 mt-0.5">{selected.channel}</dd>
              </div>
              <div>
                <dt className="text-gray-500 uppercase tracking-wider text-[10px] font-bold">State</dt>
                <dd className="text-gray-200 mt-0.5">
                  {(STATE_META[selected.state] ?? STATE_META.queued).label} (
                  {selected.attemptCount}/{selected.maxAttempts} attempts)
                </dd>
              </div>
              <div>
                <dt className="text-gray-500 uppercase tracking-wider text-[10px] font-bold">Wallet</dt>
                <dd className="text-gray-200 mt-0.5 truncate">
                  {selected.wallet.label || shortenKey(selected.wallet.publicKey)}
                </dd>
              </div>
              <div>
                <dt className="text-gray-500 uppercase tracking-wider text-[10px] font-bold">Destination</dt>
                <dd className="font-mono text-gray-200 mt-0.5 truncate">{selected.destination || '—'}</dd>
              </div>
              <div className="col-span-2">
                <dt className="text-gray-500 uppercase tracking-wider text-[10px] font-bold">Payment Tx Hash</dt>
                <dd className="font-mono text-[11px] text-gray-300 break-all mt-0.5">
                  {selected.payment.txHash}
                </dd>
              </div>
              <div>
                <dt className="text-gray-500 uppercase tracking-wider text-[10px] font-bold">Created At</dt>
                <dd className="text-gray-200 mt-0.5">{formatTimestamp(selected.timestamps.createdAt)}</dd>
              </div>
              <div>
                <dt className="text-gray-500 uppercase tracking-wider text-[10px] font-bold">Terminal At</dt>
                <dd className="text-gray-200 mt-0.5">
                  {formatTimestamp(selected.timestamps.deliveredAt ?? selected.timestamps.terminalAt)}
                </dd>
              </div>
              {selected.failureReason && (
                <div className="col-span-2">
                  <dt className="text-gray-500 uppercase tracking-wider text-[10px] font-bold mb-1">
                    Redacted Failure Reason
                  </dt>
                  <dd className="p-3 rounded-xl bg-red-950/30 border border-red-500/30 text-red-200 text-[11px] break-words space-y-1.5">
                    <div>{selected.failureReason}</div>
                    {selected.actionableHint && (
                      <div className="text-gray-300 border-t border-red-500/20 pt-1.5">
                        {selected.actionableHint}
                      </div>
                    )}
                  </dd>
                </div>
              )}
            </dl>

            <div>
              <h4 className="text-xs font-bold uppercase tracking-wider text-gray-400 mb-2">
                Attempt Timeline ({selected.attempts.length})
              </h4>
              {selected.attempts.length === 0 ? (
                <p className="text-xs text-gray-500">No provider dispatch attempts recorded yet.</p>
              ) : (
                <ol className="space-y-2">
                  {selected.attempts.map((attempt) => (
                    <li
                      key={attempt.id}
                      className="p-3 rounded-xl bg-white/5 border border-white/10 text-xs space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-white">
                          Attempt #{attempt.attempt} · {attempt.status}
                        </span>
                        <span className="text-gray-500">{formatTimestamp(attempt.createdAt)}</span>
                      </div>
                      {attempt.providerRequestId && (
                        <div className="font-mono text-[11px] text-gray-400">
                          Provider ID: {attempt.providerRequestId}
                        </div>
                      )}
                      {attempt.failureReason && (
                        <div className="text-[11px] text-red-300 break-words">
                          {attempt.failureReason}
                        </div>
                      )}
                    </li>
                  ))}
                </ol>
              )}
            </div>

            {selected.retry.eligible && (
              <div className="pt-2">
                <button
                  type="button"
                  disabled={retryingId === selected.id || !canRetry}
                  onClick={() => void handleRetry(selected)}
                  className="w-full py-2.5 rounded-xl bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-200 text-sm font-bold transition-all disabled:opacity-40 cursor-pointer"
                >
                  {retryingId === selected.id ? 'Retrying…' : 'Retry Delivery'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
