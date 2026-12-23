'use client';

import { useCallback, useEffect, useState } from 'react';
import { TransactionDetailPanel, type InspectedTransaction } from './TransactionDetailPanel';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:3001';

export function TransactionDetailClient({
  txHash,
  accessToken,
  workspaceId,
}: {
  txHash: string;
  accessToken?: string;
  workspaceId?: string;
}) {
  const [transaction, setTransaction] = useState<InspectedTransaction | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const load = useCallback(async (signal: AbortSignal) => {
    if (!accessToken || !workspaceId) {
      setError('Your active workspace is unavailable. Sign in again or select a workspace before opening this transaction.');
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    setError(null);
    try {
      const response = await fetch(`${API_BASE_URL}/payments/transactions/${encodeURIComponent(txHash)}`, {
        headers: { Authorization: `Bearer ${accessToken}`, 'x-workspace-id': workspaceId },
        signal,
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const message = body?.error?.message ?? body?.message ?? (typeof body?.error === 'string' ? body.error : null);
        throw new Error(message || 'The transaction could not be found in this workspace.');
      }
      setTransaction(body.transaction as InspectedTransaction);
    } catch (cause) {
      if (signal.aborted) return;
      setError(cause instanceof Error ? cause.message : 'The transaction could not be loaded.');
    } finally {
      if (!signal.aborted) setIsLoading(false);
    }
  }, [accessToken, workspaceId, txHash]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, attempt]);

  return (
    <TransactionDetailPanel
      transaction={transaction}
      isLoading={isLoading}
      error={error}
      onRetry={() => setAttempt((value) => value + 1)}
    />
  );
}
