'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';

// ── Types ─────────────────────────────────────────────────────────────────

type SearchResultKind = 'payment' | 'soroban_event';

interface PaymentResult {
  kind: 'payment';
  id: string;
  txHash: string;
  walletId: string;
  walletPublicKey: string;
  fromAddress: string;
  amount: string;
  asset: string;
  assetIssuer: string | null;
  memo: string | null;
  receivedAt: string;
}

interface SorobanEventResult {
  kind: 'soroban_event';
  id: string;
  contractId: string;
  txHash: string | null;
  from: string;
  to: string;
  amount: string;
  eventType: string;
  ledgerSeq: number;
  createdAt: string;
}

type SearchResult = PaymentResult | SorobanEventResult;

interface SearchPage {
  results: SearchResult[];
  nextCursor: string | null;
  counts: { payment: number; soroban_event: number; total: number };
}

// ── Result cards ──────────────────────────────────────────────────────────

function PaymentCard({ r }: { r: PaymentResult }) {
  return (
    <div className="rounded-xl bg-slate-800/50 border border-slate-700/60 p-4 hover:border-cyan-500/40 transition-colors">
      <div className="flex items-start justify-between gap-2 mb-1.5">
        <div className="flex items-center gap-2">
          <span className="text-base">💸</span>
          <span className="text-sm font-semibold text-emerald-400">+{Number(r.amount).toLocaleString(undefined, { minimumFractionDigits: 2 })} {r.asset}</span>
        </div>
        <span className="text-[10px] px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-300 border border-blue-500/20 font-semibold uppercase">Payment</span>
      </div>
      <p className="text-xs font-mono text-slate-400 mb-1 truncate">From: {r.fromAddress.slice(0, 12)}…{r.fromAddress.slice(-8)}</p>
      <div className="flex flex-wrap items-center gap-3 mt-1.5">
        <a href={`https://stellar.expert/explorer/testnet/tx/${r.txHash}`} target="_blank" rel="noopener noreferrer" className="text-[11px] font-mono text-blue-400 hover:text-blue-300 underline underline-offset-2">{r.txHash.slice(0, 10)}…</a>
        <span className="text-[11px] text-slate-500">{new Date(r.receivedAt).toLocaleString()}</span>
        {r.memo && <span className="text-[11px] text-purple-400 font-mono">memo: {r.memo}</span>}
      </div>
    </div>
  );
}

function SorobanEventCard({ r }: { r: SorobanEventResult }) {
  return (
    <div className="rounded-xl bg-slate-800/50 border border-slate-700/60 p-4 hover:border-purple-500/40 transition-colors">
      <div className="flex items-start justify-between gap-2 mb-1.5">
        <div className="flex items-center gap-2">
          <span className="text-base">⚡</span>
          <span className="text-sm font-semibold text-purple-300">{r.eventType}</span>
        </div>
        <span className="text-[10px] px-2 py-0.5 rounded-full bg-purple-500/10 text-purple-300 border border-purple-500/20 font-semibold uppercase">Soroban</span>
      </div>
      <p className="text-xs font-mono text-slate-400 mb-1 truncate">Contract: {r.contractId.slice(0, 12)}…{r.contractId.slice(-8)}</p>
      <p className="text-xs text-slate-400 mb-1">Amount: <span className="text-white font-semibold">{r.amount}</span></p>
      <div className="flex flex-wrap items-center gap-3 mt-1.5">
        {r.txHash && <a href={`https://stellar.expert/explorer/testnet/tx/${r.txHash}`} target="_blank" rel="noopener noreferrer" className="text-[11px] font-mono text-blue-400 hover:text-blue-300 underline underline-offset-2">{r.txHash.slice(0, 10)}…</a>}
        <span className="text-[11px] text-slate-500">Ledger {r.ledgerSeq.toLocaleString()}</span>
        <span className="text-[11px] text-slate-500">{new Date(r.createdAt).toLocaleString()}</span>
      </div>
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────

interface UnifiedSearchPanelProps {
  apiBase?: string;
  accessToken?: string;
}

export const UnifiedSearchPanel: React.FC<UnifiedSearchPanelProps> = ({
  apiBase = 'http://localhost:3001',
  accessToken,
}) => {
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<SearchResultKind | ''>('');
  const [assetFilter, setAssetFilter] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [counts, setCounts] = useState({ payment: 0, soroban_event: 0, total: 0 });
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [cursorHistory, setCursorHistory] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Debounce query input
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => setDebouncedQuery(query), 350);
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
  }, [query]);

  const fetchResults = useCallback(async (cursor?: string) => {
    if (!debouncedQuery && !kindFilter && !assetFilter) return;
    setIsLoading(true);
    setHasSearched(true);
    try {
      const params = new URLSearchParams({ limit: '20' });
      if (debouncedQuery) params.set('q', debouncedQuery);
      if (kindFilter)     params.set('kinds', kindFilter);
      if (assetFilter)    params.set('asset', assetFilter);
      if (cursor)         params.set('cursor', cursor);

      const res = await fetch(`${apiBase}/search?${params}`, {
        headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: { results: SearchResult[]; nextCursor: string | null; counts: SearchPage['counts'] } = await res.json();
      setResults(data.results ?? []);
      setCounts(data.counts ?? { payment: 0, soroban_event: 0, total: 0 });
      setNextCursor(data.nextCursor ?? null);
    } catch {
      setResults([]);
    } finally {
      setIsLoading(false);
    }
  }, [apiBase, accessToken, debouncedQuery, kindFilter, assetFilter]);

  useEffect(() => {
    setCursorHistory([]);
    fetchResults();
  }, [fetchResults]);

  const handleNextPage = () => {
    if (!nextCursor) return;
    setCursorHistory((h) => [...h, nextCursor]);
    fetchResults(nextCursor);
  };

  const handlePrevPage = () => {
    const history = [...cursorHistory];
    history.pop();
    const prev = history[history.length - 1];
    setCursorHistory(history);
    fetchResults(prev);
  };

  return (
    <div data-testid="unified-search-panel" className="rounded-2xl bg-slate-900/60 border border-slate-800 backdrop-blur-xl shadow-xl p-6">
      <div className="mb-5">
        <h2 className="text-xl font-bold text-white flex items-center gap-2 mb-1">
          <span>🔍</span> Unified Search
        </h2>
        <p className="text-xs text-slate-400">Search payments and Soroban events across your workspace.</p>
      </div>

      {/* Search input */}
      <div className="relative mb-4">
        <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400">
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
          </svg>
        </div>
        <input
          type="text"
          data-testid="unified-search-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search tx hash, address, asset, contract ID…"
          className="w-full pl-10 pr-4 py-2.5 rounded-lg bg-slate-800 border border-slate-700 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500/80 focus:ring-1 focus:ring-cyan-500/50 transition-all"
        />
      </div>

      {/* Filters */}
      <div className="flex flex-wrap gap-3 mb-5">
        <select data-testid="kind-filter" value={kindFilter} onChange={(e) => setKindFilter(e.target.value as any)} className="px-3 py-2 rounded-lg bg-slate-800 border border-slate-700 text-sm text-white focus:outline-none focus:border-cyan-500 appearance-none">
          <option value="">All types</option>
          <option value="payment">Payments only</option>
          <option value="soroban_event">Soroban events only</option>
        </select>
        <input data-testid="asset-filter" type="text" value={assetFilter} onChange={(e) => setAssetFilter(e.target.value)} placeholder="Asset (e.g. USDC)" className="px-3 py-2 rounded-lg bg-slate-800 border border-slate-700 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500 w-36" />
      </div>

      {/* Count badges */}
      {hasSearched && (
        <div className="flex gap-2 mb-4 flex-wrap">
          <span className="text-xs px-2.5 py-1 rounded-full bg-blue-500/10 text-blue-300 border border-blue-500/20">{counts.payment} payment{counts.payment !== 1 ? 's' : ''}</span>
          <span className="text-xs px-2.5 py-1 rounded-full bg-purple-500/10 text-purple-300 border border-purple-500/20">{counts.soroban_event} Soroban event{counts.soroban_event !== 1 ? 's' : ''}</span>
          <span className="text-xs px-2.5 py-1 rounded-full bg-slate-700 text-slate-300 border border-slate-600">{counts.total} total</span>
        </div>
      )}

      {/* Results */}
      {isLoading ? (
        <div className="py-10 text-center text-slate-400 text-sm animate-pulse">Searching…</div>
      ) : !hasSearched ? (
        <div className="py-10 text-center text-slate-500 text-sm">Type to search payments and Soroban events.</div>
      ) : results.length === 0 ? (
        <div className="py-10 text-center text-slate-500 text-sm rounded-xl bg-slate-950/40 border border-slate-800/80">No results found.</div>
      ) : (
        <div className="space-y-3">
          {results.map((r) =>
            r.kind === 'payment'
              ? <PaymentCard key={r.id} r={r} />
              : <SorobanEventCard key={r.id} r={r as SorobanEventResult} />
          )}
        </div>
      )}

      {/* Pagination */}
      {hasSearched && (cursorHistory.length > 0 || nextCursor) && (
        <div className="flex items-center justify-between mt-5 pt-4 border-t border-slate-800">
          <button type="button" onClick={handlePrevPage} disabled={cursorHistory.length === 0} className="px-4 py-2 rounded-lg bg-slate-800 border border-slate-700 text-sm text-white disabled:opacity-40 disabled:cursor-not-allowed hover:border-slate-500">← Prev</button>
          <button type="button" data-testid="search-next-btn" onClick={handleNextPage} disabled={!nextCursor} className="px-4 py-2 rounded-lg bg-slate-800 border border-slate-700 text-sm text-white disabled:opacity-40 disabled:cursor-not-allowed hover:border-slate-500">Next →</button>
        </div>
      )}
    </div>
  );
};
