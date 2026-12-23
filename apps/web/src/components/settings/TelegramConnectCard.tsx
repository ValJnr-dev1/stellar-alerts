'use client';

import { useState } from 'react';
import { useSession } from 'next-auth/react';

const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_BASE_URL ||
  process.env.NEXT_PUBLIC_API_URL ||
  'http://localhost:3001';

export interface TelegramConnectCardProps {
  /** Optional manual Chat ID value & change handler if embedded inside a form. */
  manualChatId?: string;
  onManualChatIdChange?: (value: string) => void;
}

export function TelegramConnectCard({
  manualChatId,
  onManualChatIdChange,
}: TelegramConnectCardProps) {
  const { data: session } = useSession();
  const [syncData, setSyncData] = useState<{
    code: string;
    deepLink: string;
    botUsername: string;
    expiresAt: string;
  } | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showManual, setShowManual] = useState(false);

  async function generateLink() {
    if (!session?.accessToken) {
      setError('Sign in to generate a Telegram connection link.');
      return;
    }
    setIsGenerating(true);
    setError(null);
    try {
      const res = await fetch(`${API_BASE_URL}/notifications/telegram/sync-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.accessToken}`,
        },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (res.ok && data.success && data.code) {
        const botUsername = (data.botUsername || 'StellarAlertsBot').replace(/^@/, '');
        setSyncData({
          code: data.code,
          deepLink: data.deepLink || `https://t.me/${botUsername}?start=${data.code}`,
          botUsername,
          expiresAt: data.expiresAt || '',
        });
      } else {
        setError(data.error || 'Could not generate Telegram connect link.');
      }
    } catch {
      setError('Could not reach API server.');
    } finally {
      setIsGenerating(false);
    }
  }

  return (
    <div
      data-testid="telegram-connect-card"
      className="rounded-2xl border border-white/10 bg-[#0f0f1a] p-5 space-y-4"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-white">1-Click Telegram Alerts</h3>
          <p className="text-xs text-gray-400 mt-0.5">
            Connect your Telegram account in one tap — no need to hunt for a numeric Chat ID.
          </p>
        </div>
        <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 shrink-0">
          Recommended
        </span>
      </div>

      {!syncData ? (
        <button
          type="button"
          onClick={generateLink}
          disabled={isGenerating}
          data-testid="generate-telegram-link-btn"
          className="w-full py-2.5 px-4 rounded-xl bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/35 text-xs font-bold text-cyan-200 transition-colors cursor-pointer disabled:opacity-50"
        >
          {isGenerating ? 'Generating 1-Click Link…' : 'Generate 1-Click Telegram Link'}
        </button>
      ) : (
        <div className="space-y-3 rounded-xl bg-cyan-950/30 border border-cyan-500/25 p-4">
          <div className="flex items-center justify-between text-xs">
            <span className="text-gray-400">One-time sync code</span>
            <code className="font-mono font-bold text-cyan-300">{syncData.code}</code>
          </div>
          <a
            href={syncData.deepLink}
            target="_blank"
            rel="noreferrer"
            data-testid="telegram-deep-link"
            className="block w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 hover:from-cyan-400 hover:to-blue-500 text-white font-bold text-xs text-center transition-all"
          >
            Open @{syncData.botUsername} in Telegram →
          </a>
          <p className="text-[11px] text-gray-400">
            Tap <strong>Start</strong> in Telegram to link automatically. Code expires in 10 minutes.
          </p>
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-red-400">
          {error}
        </p>
      )}

      {onManualChatIdChange && (
        <div className="pt-2 border-t border-white/10">
          <button
            type="button"
            onClick={() => setShowManual((prev) => !prev)}
            className="text-[11px] text-gray-400 hover:text-gray-200 underline cursor-pointer"
          >
            {showManual ? 'Hide manual Chat ID input' : 'Prefer manual setup? Enter Chat ID'}
          </button>

          {showManual && (
            <div className="mt-3">
              <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1">
                Telegram Chat ID
              </label>
              <input
                type="text"
                placeholder="e.g. 123456789"
                value={manualChatId ?? ''}
                onChange={(e) => onManualChatIdChange(e.target.value)}
                className="w-full px-3.5 py-2 rounded-xl bg-[#0a0a12] border border-white/10 text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500/60 text-xs font-mono"
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
