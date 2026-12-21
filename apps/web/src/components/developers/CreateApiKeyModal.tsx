'use client';

import React, { useState, useRef, useEffect } from 'react';
import { CopyButton } from '@/components/ui/CopyButton';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:3001';

const ALL_SCOPES = ['wallets:read', 'wallets:write', 'alerts:write', 'webhooks:admin'] as const;
type ScopeName = (typeof ALL_SCOPES)[number];

export interface ApiKeyRecord {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: ScopeName[];
  isActive: boolean;
  lastUsedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  workspaceId: string | null;
}

interface CreateApiKeyModalProps {
  isOpen: boolean;
  workspaceId: string;
  accessToken: string;
  /** Whether the user has api_keys:manage permission — disables create if false. */
  canManage: boolean;
  onClose: () => void;
  onCreated: (key: ApiKeyRecord) => void;
}

export const CreateApiKeyModal: React.FC<CreateApiKeyModalProps> = ({
  isOpen,
  workspaceId,
  accessToken,
  canManage,
  onClose,
  onCreated,
}) => {
  const [step, setStep] = useState<'form' | 'secret'>('form');
  const [name, setName] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<Set<ScopeName>>(new Set());
  const [expiresAt, setExpiresAt] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [createdKey, setCreatedKey] = useState<ApiKeyRecord | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  // Reset state each time the modal opens.
  useEffect(() => {
    if (isOpen) {
      setStep('form');
      setName('');
      setSelectedScopes(new Set());
      setExpiresAt('');
      setErrorMessage(null);
      setSecret(null);
      setCreatedKey(null);
      setIsSaving(false);
      setTimeout(() => nameInputRef.current?.focus(), 50);
    }
  }, [isOpen]);

  const toggleScope = (scope: ScopeName) => {
    setSelectedScopes((prev) => {
      const next = new Set(prev);
      if (next.has(scope)) {
        next.delete(scope);
      } else {
        next.add(scope);
      }
      return next;
    });
  };

  const handleCreate = async () => {
    if (!canManage) return;

    const trimmedName = name.trim();
    if (!trimmedName) {
      setErrorMessage('Key name is required.');
      return;
    }
    if (selectedScopes.size === 0) {
      setErrorMessage('Select at least one scope.');
      return;
    }

    setIsSaving(true);
    setErrorMessage(null);

    try {
      const body: Record<string, unknown> = {
        name: trimmedName,
        scopes: Array.from(selectedScopes),
      };
      if (expiresAt) body.expiresAt = new Date(expiresAt).toISOString();

      const res = await fetch(`${API_BASE_URL}/workspaces/${workspaceId}/api-keys`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
          'x-workspace-id': workspaceId,
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: { message?: string }; message?: string };
        const msg = data?.error?.message || data?.message || 'Failed to create API key.';
        throw new Error(msg);
      }

      const data = await res.json() as { key: ApiKeyRecord; secret: string };
      setCreatedKey(data.key);
      setSecret(data.secret);
      setStep('secret');
      onCreated(data.key);
    } catch (err) {
      setErrorMessage((err as Error).message || 'An unexpected error occurred.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleClose = () => {
    setStep('form');
    setSecret(null);
    setCreatedKey(null);
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={step === 'secret' ? 'API Key Created' : 'Create API Key'}
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
    >
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={handleClose}
        aria-hidden="true"
      />

      <div className="relative w-full max-w-md bg-[#0f1117] border border-gray-700 rounded-xl shadow-2xl p-6 space-y-5">
        {/* ── Step 1: Create form ─────────────────────────────────────── */}
        {step === 'form' && (
          <>
            <h2 className="text-lg font-semibold text-white">Create API Key</h2>

            <div className="space-y-1">
              <label htmlFor="api-key-name" className="text-sm text-gray-400">
                Key name
              </label>
              <input
                id="api-key-name"
                ref={nameInputRef}
                type="text"
                placeholder="e.g. prod telemetry bot"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-3 py-2 bg-[#1a1d27] border border-gray-600 rounded-lg text-white placeholder-gray-500 text-sm focus:outline-none focus:border-cyan-500"
              />
            </div>

            <fieldset>
              <legend className="text-sm text-gray-400 mb-2">Scopes</legend>
              <div className="grid grid-cols-2 gap-2">
                {ALL_SCOPES.map((scope) => (
                  <label
                    key={scope}
                    className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer select-none"
                  >
                    <input
                      type="checkbox"
                      checked={selectedScopes.has(scope)}
                      onChange={() => toggleScope(scope)}
                      className="accent-cyan-500"
                    />
                    <span className="font-mono text-xs">{scope}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <div className="space-y-1">
              <label htmlFor="api-key-expires" className="text-sm text-gray-400">
                Expiry date <span className="text-gray-600">(optional)</span>
              </label>
              <input
                id="api-key-expires"
                type="datetime-local"
                value={expiresAt}
                onChange={(e) => setExpiresAt(e.target.value)}
                className="w-full px-3 py-2 bg-[#1a1d27] border border-gray-600 rounded-lg text-white text-sm focus:outline-none focus:border-cyan-500"
              />
            </div>

            {errorMessage && (
              <p role="alert" className="text-sm text-red-400">
                {errorMessage}
              </p>
            )}

            <div className="flex justify-end gap-3 pt-1">
              <button
                type="button"
                onClick={handleClose}
                className="px-4 py-2 text-sm text-gray-400 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleCreate}
                disabled={isSaving || !canManage}
                aria-disabled={!canManage}
                className="px-4 py-2 text-sm font-medium bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg transition-colors"
              >
                {isSaving ? 'Creating…' : 'Create Key'}
              </button>
            </div>

            {!canManage && (
              <p className="text-xs text-yellow-500 text-center">
                You need <span className="font-mono">api_keys:manage</span> permission to create keys.
              </p>
            )}
          </>
        )}

        {/* ── Step 2: One-time secret reveal ──────────────────────────── */}
        {step === 'secret' && createdKey && secret && (
          <>
            <div className="flex items-center gap-2">
              <span className="text-2xl" aria-hidden="true">🔑</span>
              <h2 className="text-lg font-semibold text-white">API Key Created</h2>
            </div>

            <p className="text-sm text-green-400 font-medium">
              ✓ <strong>{createdKey.name}</strong> was created successfully.
            </p>

            <div
              role="alert"
              className="bg-yellow-900/40 border border-yellow-600/50 rounded-lg p-3 text-sm text-yellow-300 space-y-1"
            >
              <p className="font-semibold">⚠ Copy your secret now</p>
              <p>
                This is the only time the full key will be shown. It cannot be
                recovered after you close this dialog.
              </p>
            </div>

            <div className="space-y-1">
              <span className="text-xs text-gray-500 uppercase tracking-wide">Secret key</span>
              <div className="flex items-center gap-2 bg-[#1a1d27] border border-gray-600 rounded-lg px-3 py-2">
                <code
                  data-testid="api-key-secret"
                  className="flex-1 text-xs font-mono text-cyan-300 break-all"
                >
                  {secret}
                </code>
                <CopyButton text={secret} label="Copy API key secret" />
              </div>
            </div>

            <div className="text-xs text-gray-500 space-y-1">
              <div>
                <span className="text-gray-600">Prefix: </span>
                <code className="text-gray-400 font-mono">{createdKey.keyPrefix}…</code>
              </div>
              <div>
                <span className="text-gray-600">Scopes: </span>
                <span className="text-gray-400">{createdKey.scopes.join(', ')}</span>
              </div>
              {createdKey.expiresAt && (
                <div>
                  <span className="text-gray-600">Expires: </span>
                  <span className="text-gray-400">
                    {new Date(createdKey.expiresAt).toLocaleDateString()}
                  </span>
                </div>
              )}
            </div>

            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={handleClose}
                data-testid="done-button"
                className="px-4 py-2 text-sm font-medium bg-gray-700 hover:bg-gray-600 text-white rounded-lg transition-colors"
              >
                Done
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default CreateApiKeyModal;
