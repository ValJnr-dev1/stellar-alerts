'use client';

import React, { useCallback, useEffect, useState } from 'react';

// ── Types (mirror the API's normalised model) ─────────────────────────────

export type SecurityEventType =
  | 'SIGNER_ADDED' | 'SIGNER_REMOVED' | 'SIGNER_WEIGHT_CHANGED'
  | 'ACCOUNT_MERGE' | 'ACCOUNT_MERGE_SOURCE'
  | 'TRUSTLINE_AUTHORIZED' | 'TRUSTLINE_DEAUTHORIZED' | 'TRUSTLINE_CLAWBACK'
  | 'SPONSORSHIP_ESTABLISHED' | 'SPONSORSHIP_REMOVED'
  | 'MANAGE_DATA_SET' | 'MANAGE_DATA_REMOVED'
  | 'HOME_DOMAIN_CHANGED' | 'THRESHOLDS_CHANGED' | 'FLAGS_CHANGED';

export type Severity = 'info' | 'warning' | 'critical';

export interface SecurityEvent {
  id: string;
  eventType: SecurityEventType;
  sourceType: string;
  txHash: string;
  ledgerSeq: number;
  operationIndex: number;
  affectedAccount: string | null;
  detail: Record<string, unknown>;
  severity: Severity;
  recordedAt: string;
  wallet?: { publicKey: string; label: string | null };
}

// ── Severity display helpers ──────────────────────────────────────────────

const SEVERITY_CONFIG: Record<Severity, { dot: string; badge: string; label: string }> = {
  info:     { dot: 'bg-blue-400',   badge: 'bg-blue-500/10 text-blue-300 border-blue-500/30',    label: 'Info' },
  warning:  { dot: 'bg-amber-400',  badge: 'bg-amber-500/10 text-amber-300 border-amber-500/30', label: 'Warning' },
  critical: { dot: 'bg-red-400',    badge: 'bg-red-500/10 text-red-300 border-red-500/30',       label: 'Critical' },
};

const EVENT_ICONS: Partial<Record<SecurityEventType, string>> = {
  SIGNER_ADDED:            '🔑',
  SIGNER_REMOVED:          '🗑',
  SIGNER_WEIGHT_CHANGED:   '⚖',
  ACCOUNT_MERGE:           '🔀',
  ACCOUNT_MERGE_SOURCE:    '🔀',
  TRUSTLINE_AUTHORIZED:    '✅',
  TRUSTLINE_DEAUTHORIZED:  '🚫',
  TRUSTLINE_CLAWBACK:      '⚠️',
  SPONSORSHIP_ESTABLISHED: '🤝',
  SPONSORSHIP_REMOVED:     '✂️',
  MANAGE_DATA_SET:         '📝',
  MANAGE_DATA_REMOVED:     '🗑',
  HOME_DOMAIN_CHANGED:     '🌐',
  THRESHOLDS_CHANGED:      '📊',
  FLAGS_CHANGED:           '🚩',
};

function formatEventLabel(type: SecurityEventType): string {
  return type.replace(/_/g, ' ');
}

// ── Filter bar ────────────────────────────────────────────────────────────

interface FilterState {
  severity: Severity | '';
  eventType: string;
  walletId: string;
}

interface SecurityTimelineProps {
  apiBase?: string;
  accessToken?: string;
  wallets?: Array<{ id: string; publicKey: string; label: string | null }>;
}

// ── Main component ────────────────────────────────────────────────────────

export const SecurityTimeline: React.FC<SecurityTimelineProps> = ({
  apiBase = 'http://localhost:3001',
  accessToken,
  wallets = [],
}) => {
  const [events, setEvents] = useState<SecurityEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<FilterState>({ severity: '', eventType: '', walletId: '' });

  const fetchPage = useCallback(async (cursor?: string) => {
    setIsLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ limit: '25' });
      if (filters.severity)  params.set('severity', filters.severity);
      if (filters.eventType) params.set('eventType', filters.eventType);
      if (filters.walletId)  params.set('walletId', filters.walletId);
      if (cursor)            params.set('afterId', cursor);

      const res = await fetch(`${apiBase}/security/timeline?${params}`, {
        headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setEvents(data.events ?? []);
      setTotal(data.total ?? 0);
      setNextCursor(data.nextCursor ?? null);
    } catch (e: any) {
      setError(e.message ?? 'Failed to load timeline');
    } finally {
      setIsLoading(false);
    }
  }, [apiBase, accessToken, filters]);

  useEffect(() => { fetchPage(); }, [fetchPage]);

  const handleNextPage = () => {
    if (!nextCursor) return;
    const last = events[events.length - 1]?.id;
    if (last) setCursorStack((s) => [...s, last]);
    fetchPage(nextCursor);
  };

  const handlePrevPage = () => {
    if (!cursorStack.length) return;
    const stack = [...cursorStack];
    const prev = stack.pop();
    setCursorStack(stack);
    fetchPage(prev);
  };

  const handleFilterChange = (key: keyof FilterState, value: string) => {
    setFilters((f) => ({ ...f, [key]: value }));
    setCursorStack([]);
  };

  return (
    <div
      data-testid="security-timeline"
      className="rounded-2xl bg-slate-900/60 border border-slate-800 backdrop-blur-xl shadow-xl p-6"
    >
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
        <div>
          <h2 className="text-xl font-bold text-white flex items-center gap-2">
            <span>🛡</span> Wallet Security Timeline
          </h2>
          <p className="text-sm text-slate-400 mt-1">
            Account configuration changes across all watched wallets.
          </p>
        </div>
        <span className="text-xs text-slate-500 font-mono bg-slate-800/50 px-3 py-1.5 rounded-lg border border-slate-700/50">
          {total.toLocaleString()} event{total !== 1 ? 's' : ''}
        </span>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap gap-3 mb-5">
        {/* Severity */}
        <select
          data-testid="filter-severity"
          value={filters.severity}
          onChange={(e) => handleFilterChange('severity', e.target.value)}
          className="px-3 py-2 rounded-lg bg-slate-800 border border-slate-700 text-sm text-white focus:outline-none focus:border-purple-500 appearance-none"
        >
          <option value="">All Severities</option>
          <option value="critical">Critical</option>
          <option value="warning">Warning</option>
          <option value="info">Info</option>
        </select>

        {/* Wallet */}
        {wallets.length > 0 && (
          <select
            data-testid="filter-wallet"
            value={filters.walletId}
            onChange={(e) => handleFilterChange('walletId', e.target.value)}
            className="px-3 py-2 rounded-lg bg-slate-800 border border-slate-700 text-sm text-white focus:outline-none focus:border-purple-500 appearance-none"
          >
            <option value="">All Wallets</option>
            {wallets.map((w) => (
              <option key={w.id} value={w.id}>{w.label ?? `${w.publicKey.slice(0, 10)}…`}</option>
            ))}
          </select>
        )}

        {/* Reset */}
        {(filters.severity || filters.eventType || filters.walletId) && (
          <button
            type="button"
            onClick={() => { setFilters({ severity: '', eventType: '', walletId: '' }); setCursorStack([]); }}
            className="px-3 py-2 rounded-lg bg-slate-800 border border-slate-700 text-xs text-slate-300 hover:text-white hover:border-slate-500 transition-colors"
          >
            Reset filters
          </button>
        )}
      </div>

      {/* Timeline */}
      {isLoading ? (
        <div className="py-12 text-center text-slate-400 text-sm animate-pulse">Loading timeline…</div>
      ) : error ? (
        <div className="py-12 text-center text-red-400 text-sm">{error}</div>
      ) : events.length === 0 ? (
        <div className="py-12 text-center text-slate-500 text-sm rounded-xl bg-slate-950/40 border border-slate-800/80">
          No security events recorded for this workspace yet.
        </div>
      ) : (
        <div className="relative">
          {/* Vertical timeline line */}
          <div className="absolute left-5 top-0 bottom-0 w-px bg-slate-700/50" aria-hidden />

          <ol className="space-y-4">
            {events.map((event) => {
              const sev = SEVERITY_CONFIG[event.severity] ?? SEVERITY_CONFIG.info;
              const icon = EVENT_ICONS[event.eventType] ?? '🔔';
              return (
                <li
                  key={event.id}
                  data-testid={`security-event-${event.id}`}
                  className="relative pl-12"
                >
                  {/* Dot */}
                  <span className={`absolute left-3.5 top-3 w-3 h-3 rounded-full border-2 border-slate-900 ${sev.dot}`} />

                  <div className="rounded-xl bg-slate-800/50 border border-slate-700/60 p-4 hover:border-slate-600 transition-colors">
                    <div className="flex flex-wrap items-start justify-between gap-2 mb-2">
                      <div className="flex items-center gap-2">
                        <span className="text-base">{icon}</span>
                        <span className="text-sm font-semibold text-white">
                          {formatEventLabel(event.eventType)}
                        </span>
                        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border ${sev.badge}`}>
                          {sev.label}
                        </span>
                      </div>
                      <span className="text-[11px] text-slate-500 font-mono whitespace-nowrap">
                        Ledger {event.ledgerSeq.toLocaleString()} · op {event.operationIndex}
                      </span>
                    </div>

                    {event.affectedAccount && (
                      <p className="text-xs font-mono text-slate-400 mb-1 truncate" title={event.affectedAccount}>
                        Account: {event.affectedAccount.slice(0, 12)}…{event.affectedAccount.slice(-8)}
                      </p>
                    )}

                    <div className="flex flex-wrap items-center gap-3 mt-2">
                      <a
                        href={`https://stellar.expert/explorer/testnet/tx/${event.txHash}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[11px] font-mono text-blue-400 hover:text-blue-300 underline underline-offset-2"
                      >
                        {event.txHash.slice(0, 12)}…
                      </a>
                      <span className="text-[11px] text-slate-500">
                        {new Date(event.recordedAt).toLocaleString()}
                      </span>
                      {event.wallet?.label && (
                        <span className="text-[11px] text-purple-400">{event.wallet.label}</span>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      )}

      {/* Pagination */}
      {(cursorStack.length > 0 || nextCursor) && (
        <div className="flex items-center justify-between mt-6 pt-4 border-t border-slate-800">
          <button
            type="button"
            onClick={handlePrevPage}
            disabled={cursorStack.length === 0}
            className="px-4 py-2 rounded-lg bg-slate-800 border border-slate-700 text-sm text-white disabled:opacity-40 disabled:cursor-not-allowed hover:border-slate-500 transition-colors"
          >
            ← Previous
          </button>
          <span className="text-xs text-slate-500">Page {cursorStack.length + 1}</span>
          <button
            type="button"
            data-testid="next-page-btn"
            onClick={handleNextPage}
            disabled={!nextCursor}
            className="px-4 py-2 rounded-lg bg-slate-800 border border-slate-700 text-sm text-white disabled:opacity-40 disabled:cursor-not-allowed hover:border-slate-500 transition-colors"
          >
            Next →
          </button>
        </div>
      )}
    </div>
  );
};
