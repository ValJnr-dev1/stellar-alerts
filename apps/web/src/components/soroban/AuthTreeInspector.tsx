'use client';

import React, { useState } from 'react';
import { getSession } from 'next-auth/react';
import { AuthTreeVisualizer } from './AuthTreeVisualizer';
import { SAMPLE_AUTH_TREE } from './authTreeModel';
import type { AuthTreeParseResult } from './authTreeModel';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

export type AuthTreeFetcher = (input: { xdr?: string; txHash?: string }) => Promise<AuthTreeParseResult>;

async function authHeaders(): Promise<Record<string, string>> {
  const session = await getSession();
  const token = (session as (typeof session & { accessToken?: string }) | null)?.accessToken;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Calls the API: by transaction hash (Soroban RPC lookup) or by pasted XDR. */
export const fetchAuthTree: AuthTreeFetcher = async ({ xdr, txHash }) => {
  const headers = await authHeaders();
  const res = txHash
    ? await fetch(`${API_URL}/soroban/transactions/${encodeURIComponent(txHash)}/auth-tree`, { headers })
    : await fetch(`${API_URL}/soroban/auth-tree/parse`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ xdr }),
      });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(typeof body.message === 'string' ? body.message : `Request failed (${res.status})`);
  }
  return body as AuthTreeParseResult;
};

const TX_HASH_PATTERN = /^[0-9a-fA-F]{64}$/;

export function AuthTreeInspector({ fetcher = fetchAuthTree }: { fetcher?: AuthTreeFetcher }) {
  const [input, setInput] = useState('');
  const [result, setResult] = useState<AuthTreeParseResult>(SAMPLE_AUTH_TREE);
  const [isSample, setIsSample] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const value = input.trim();
    if (!value) {
      setError('Paste a transaction hash, a base64 TransactionEnvelope, or a SorobanAuthorizationEntry.');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const next = await fetcher(TX_HASH_PATTERN.test(value) ? { txHash: value } : { xdr: value });
      setResult(next);
      setIsSample(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not decode the authorization tree.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="p-6 rounded-xl bg-slate-900 border border-slate-800 space-y-4" data-testid="auth-tree-inspector">
      <div>
        <h2 className="text-xs font-semibold uppercase tracking-wider text-purple-400">Authorization call tree</h2>
        <p className="text-xs text-slate-400 mt-1">
          See which address authorized which nested contract call, with decoded arguments. Calls that move funds or change
          control are highlighted.
        </p>
      </div>
      <form onSubmit={submit} className="space-y-2">
        <label htmlFor="auth-tree-input" className="block text-[11px] font-medium text-slate-300">
          Transaction hash or base64 XDR
        </label>
        <textarea
          id="auth-tree-input"
          data-testid="auth-tree-input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          rows={3}
          spellCheck={false}
          placeholder="64-character transaction hash, TransactionEnvelope XDR or SorobanAuthorizationEntry XDR"
          className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-xs font-mono text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
        />
        <button
          type="submit"
          disabled={loading}
          data-testid="auth-tree-submit"
          className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 text-xs font-semibold text-white"
        >
          {loading ? 'Decoding…' : 'Decode authorization tree'}
        </button>
      </form>
      {error && (
        <div role="alert" className="p-3 rounded-lg bg-rose-500/10 border border-rose-500/20 text-xs text-rose-400" data-testid="auth-tree-error">
          {error}
        </div>
      )}
      {isSample && <p className="text-[11px] text-slate-500">Showing an example swap until you decode your own transaction.</p>}
      <AuthTreeVisualizer result={result} />
    </div>
  );
}

export default AuthTreeInspector;
