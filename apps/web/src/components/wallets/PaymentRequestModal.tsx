'use client';

import React, { useMemo, useState } from 'react';
import {
  buildSep0007PayUri,
  MAX_MEMO_TEXT_BYTES,
  utf8ByteLength,
} from '@stellar-alerts/shared';

export interface PaymentRequestModalProps {
  /** Watched wallet Ed25519 public key (`G...`). */
  destination: string;
  /** Optional display label for the watched wallet. */
  label?: string | null;
  /** Whether the modal is open. */
  open: boolean;
  /** Close handler. */
  onClose: () => void;
}

const DEFAULT_ISSUERS: Record<string, string> = {
  USDC: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
  EURC: 'GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2',
};

export function PaymentRequestModal({
  destination,
  label,
  open,
  onClose,
}: PaymentRequestModalProps) {
  const [amount, setAmount] = useState('');
  const [assetCode, setAssetCode] = useState<'XLM' | 'USDC' | 'EURC'>('XLM');
  const [memo, setMemo] = useState('');
  const [copied, setCopied] = useState(false);

  const memoBytes = utf8ByteLength(memo);

  const { uri, error } = useMemo(() => {
    try {
      const built = buildSep0007PayUri({
        destination,
        amount: amount.trim() || undefined,
        assetCode,
        assetIssuer: assetCode === 'XLM' ? undefined : DEFAULT_ISSUERS[assetCode],
        memo: memo || undefined,
      });
      return { uri: built, error: null as string | null };
    } catch (err) {
      return {
        uri: '',
        error: err instanceof Error ? err.message : 'Invalid payment request',
      };
    }
  }, [destination, amount, assetCode, memo]);

  if (!open) return null;

  async function handleCopy() {
    if (!uri) return;
    try {
      await navigator.clipboard.writeText(uri);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Request Stellar Payment"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    >
      <div className="w-full max-w-md rounded-xl border border-zinc-200 bg-white p-6 shadow-xl dark:border-zinc-800 dark:bg-zinc-950">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold">Request Payment</h2>
            <p className="text-sm text-zinc-500">
              {label ? `${label} · ` : ''}
              {destination.slice(0, 6)}…{destination.slice(-6)}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close payment request modal"
            className="rounded-md px-2 py-1 text-sm text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            Close
          </button>
        </div>

        <div className="mt-4 space-y-3">
          <div>
            <label htmlFor="sep0007-asset" className="block text-sm font-medium">
              Asset
            </label>
            <select
              id="sep0007-asset"
              value={assetCode}
              onChange={(e) => setAssetCode(e.target.value as 'XLM' | 'USDC' | 'EURC')}
              className="mt-1 w-full rounded-md border border-zinc-300 bg-transparent px-3 py-2 text-sm dark:border-zinc-700"
            >
              <option value="XLM">XLM (Native)</option>
              <option value="USDC">USDC</option>
              <option value="EURC">EURC</option>
            </select>
          </div>

          <div>
            <label htmlFor="sep0007-amount" className="block text-sm font-medium">
              Amount (optional)
            </label>
            <input
              id="sep0007-amount"
              type="text"
              inputMode="decimal"
              placeholder="e.g. 25.00"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className="mt-1 w-full rounded-md border border-zinc-300 bg-transparent px-3 py-2 text-sm dark:border-zinc-700"
            />
          </div>

          <div>
            <div className="flex items-center justify-between">
              <label htmlFor="sep0007-memo" className="block text-sm font-medium">
                Memo (MEMO_TEXT)
              </label>
              <span className="text-xs text-zinc-500">
                {memoBytes}/{MAX_MEMO_TEXT_BYTES} bytes
              </span>
            </div>
            <input
              id="sep0007-memo"
              type="text"
              placeholder="e.g. INV-204"
              value={memo}
              onChange={(e) => setMemo(e.target.value)}
              className="mt-1 w-full rounded-md border border-zinc-300 bg-transparent px-3 py-2 text-sm dark:border-zinc-700"
            />
          </div>
        </div>

        {error ? (
          <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        ) : (
          <div className="mt-4 space-y-3">
            <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-900">
              <p className="break-all font-mono text-xs">{uri}</p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleCopy}
                className="flex-1 rounded-md bg-zinc-900 px-3 py-2 text-sm font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900"
              >
                {copied ? 'Copied!' : 'Copy URI'}
              </button>
              <a
                href={uri}
                className="rounded-md border border-zinc-300 px-3 py-2 text-sm font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
              >
                Open Wallet
              </a>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
