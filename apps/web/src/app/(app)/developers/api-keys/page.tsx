'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { useSession } from 'next-auth/react';
import { CreateApiKeyModal, type ApiKeyRecord } from '@/components/developers/CreateApiKeyModal';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:3001';

function maskPrefix(prefix: string): string {
  // Show the first 12 chars of the key prefix then mask the rest with …
  return `${prefix}…`;
}

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function isExpired(expiresAt: string | null): boolean {
  if (!expiresAt) return false;
  return new Date(expiresAt) < new Date();
}

interface RevokeConfirmState {
  keyId: string;
  keyName: string;
}

export default function ApiKeysPage() {
  const { data: session } = useSession();
  const accessToken = (session as { accessToken?: string } | null)?.accessToken ?? '';

  // Pull workspaceId from the session's workspace context, falling back to a
  // header the AppShell may inject via the workspace switcher.
  const workspaceId: string =
    (session as { workspaceId?: string } | null)?.workspaceId ?? '';

  // For this page we treat the session role to determine canManage.
  // The API enforces the actual permission; this is a UI hint only.
  // Default to false — only enable when permissions explicitly includes api_keys:manage.
  const canManage: boolean =
    (session as { permissions?: string[] } | null)?.permissions?.includes('api_keys:manage') ??
    false;

  const [keys, setKeys] = useState<ApiKeyRecord[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [revokeConfirm, setRevokeConfirm] = useState<RevokeConfirmState | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const fetchKeys = useCallback(async () => {
    if (!accessToken || !workspaceId) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const res = await fetch(`${API_BASE_URL}/workspaces/${workspaceId}/api-keys`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'x-workspace-id': workspaceId,
        },
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: { message?: string } };
        throw new Error(data?.error?.message ?? 'Failed to load API keys.');
      }
      const data = await res.json() as { keys: ApiKeyRecord[] };
      setKeys(data.keys);
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setIsLoading(false);
    }
  }, [accessToken, workspaceId]);

  useEffect(() => {
    fetchKeys();
  }, [fetchKeys]);

  const handleCreated = (newKey: ApiKeyRecord) => {
    setKeys((prev) => [newKey, ...prev]);
  };

  const handleRevokeClick = (key: ApiKeyRecord) => {
    setRevokeConfirm({ keyId: key.id, keyName: key.name });
    setRevokeError(null);
  };

  const handleRevokeConfirm = async () => {
    if (!revokeConfirm) return;
    setRevoking(revokeConfirm.keyId);
    setRevokeError(null);
    try {
      const res = await fetch(
        `${API_BASE_URL}/workspaces/${workspaceId}/api-keys/${revokeConfirm.keyId}`,
        {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'x-workspace-id': workspaceId,
          },
        },
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: { message?: string } };
        throw new Error(data?.error?.message ?? 'Failed to revoke key.');
      }
      setKeys((prev) =>
        prev.map((k) =>
          k.id === revokeConfirm.keyId ? { ...k, isActive: false } : k,
        ),
      );
      setRevokeConfirm(null);
    } catch (err) {
      setRevokeError((err as Error).message);
    } finally {
      setRevoking(null);
    }
  };

  return (
    <div className="max-w-4xl mx-auto px-4 py-8 space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-white">API Keys</h1>
          <p className="text-sm text-gray-400 mt-1">
            Workspace-scoped keys for programmatic access. Revoke immediately if
            compromised.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowCreate(true)}
          disabled={!canManage}
          aria-disabled={!canManage}
          data-testid="create-key-button"
          className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg transition-colors"
        >
          <span aria-hidden="true">+</span> New Key
        </button>
      </div>

      {/* Loading */}
      {isLoading && (
        <div className="text-center py-16 text-gray-500">Loading keys…</div>
      )}

      {/* Error */}
      {!isLoading && errorMessage && (
        <div
          role="alert"
          className="bg-red-900/30 border border-red-700/50 rounded-lg px-4 py-3 text-sm text-red-400"
        >
          {errorMessage}
        </div>
      )}

      {/* Empty state */}
      {!isLoading && !errorMessage && keys.length === 0 && (
        <div className="text-center py-16 text-gray-500 space-y-2">
          <p className="text-4xl" aria-hidden="true">🔑</p>
          <p className="text-base font-medium text-gray-400">No API keys yet</p>
          <p className="text-sm">
            Create your first key to start using the Stellar Alerts API
            programmatically.
          </p>
        </div>
      )}

      {/* Key table */}
      {!isLoading && keys.length > 0 && (
        <div className="overflow-hidden border border-gray-800 rounded-xl">
          <table className="w-full text-sm">
            <thead className="bg-[#0f1117] text-gray-500 text-xs uppercase tracking-wide">
              <tr>
                <th className="px-4 py-3 text-left">Name</th>
                <th className="px-4 py-3 text-left">Prefix</th>
                <th className="px-4 py-3 text-left">Scopes</th>
                <th className="px-4 py-3 text-left">Created</th>
                <th className="px-4 py-3 text-left">Expires</th>
                <th className="px-4 py-3 text-left">Last used</th>
                <th className="px-4 py-3 text-left">Status</th>
                <th className="px-4 py-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800">
              {keys.map((key) => {
                const expired = isExpired(key.expiresAt);
                return (
                  <tr
                    key={key.id}
                    className={`bg-[#0a0c12] hover:bg-[#111420] transition-colors ${
                      !key.isActive ? 'opacity-50' : ''
                    }`}
                  >
                    <td className="px-4 py-3 font-medium text-white">{key.name}</td>
                    <td className="px-4 py-3">
                      <code className="text-xs font-mono text-cyan-400 bg-cyan-900/20 px-2 py-0.5 rounded">
                        {maskPrefix(key.keyPrefix)}
                      </code>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1">
                        {key.scopes.map((scope) => (
                          <span
                            key={scope}
                            className="text-xs font-mono text-gray-400 bg-gray-800 px-1.5 py-0.5 rounded"
                          >
                            {scope}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-gray-400">{formatDate(key.createdAt)}</td>
                    <td className="px-4 py-3">
                      {key.expiresAt ? (
                        <span className={expired ? 'text-red-400' : 'text-gray-400'}>
                          {formatDate(key.expiresAt)}
                          {expired && (
                            <span className="ml-1 text-xs text-red-500 font-medium">(expired)</span>
                          )}
                        </span>
                      ) : (
                        <span className="text-gray-600">Never</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-gray-400">{formatDate(key.lastUsedAt)}</td>
                    <td className="px-4 py-3">
                      {key.isActive && !expired ? (
                        <span className="inline-flex items-center gap-1 text-xs text-green-400">
                          <span className="w-1.5 h-1.5 rounded-full bg-green-400" aria-hidden="true" />
                          Active
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-xs text-gray-500">
                          <span className="w-1.5 h-1.5 rounded-full bg-gray-600" aria-hidden="true" />
                          {expired ? 'Expired' : 'Revoked'}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => handleRevokeClick(key)}
                        disabled={!key.isActive || !canManage}
                        aria-disabled={!canManage}
                        data-testid={`revoke-btn-${key.id}`}
                        className="text-xs text-red-400 hover:text-red-300 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                      >
                        Revoke
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Create modal */}
      <CreateApiKeyModal
        isOpen={showCreate}
        workspaceId={workspaceId}
        accessToken={accessToken}
        canManage={canManage}
        onClose={() => setShowCreate(false)}
        onCreated={(key) => {
          handleCreated(key);
          setShowCreate(false);
        }}
      />

      {/* Revoke confirmation dialog */}
      {revokeConfirm && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm revocation"
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
        >
          <div
            className="absolute inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setRevokeConfirm(null)}
            aria-hidden="true"
          />
          <div className="relative w-full max-w-sm bg-[#0f1117] border border-gray-700 rounded-xl shadow-2xl p-6 space-y-4">
            <h2 className="text-base font-semibold text-white">Revoke API Key?</h2>
            <p className="text-sm text-gray-400">
              Revoking <strong className="text-white">{revokeConfirm.keyName}</strong> will
              immediately invalidate all requests using it. This action cannot be undone.
            </p>

            {revokeError && (
              <p role="alert" className="text-sm text-red-400">
                {revokeError}
              </p>
            )}

            <div className="flex justify-end gap-3 pt-1">
              <button
                type="button"
                onClick={() => setRevokeConfirm(null)}
                className="px-4 py-2 text-sm text-gray-400 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleRevokeConfirm}
                disabled={revoking === revokeConfirm.keyId}
                data-testid="confirm-revoke-button"
                className="px-4 py-2 text-sm font-medium bg-red-700 hover:bg-red-600 disabled:opacity-50 text-white rounded-lg transition-colors"
              >
                {revoking === revokeConfirm.keyId ? 'Revoking…' : 'Revoke Key'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
