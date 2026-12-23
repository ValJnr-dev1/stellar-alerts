'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useSession } from 'next-auth/react';
import { useWorkspaceMode } from '@/lib/workspace-mode';

const api = process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:3001';

interface TransferState {
  transfer: { id: string; expiresAt: string } | null;
  action: 'accept' | 'cancel' | null;
  canOffer: boolean;
  requiresTotp: boolean;
  members: { id: string; label: string }[];
}

export function TransferOwnershipModal() {
  const { data: session } = useSession();
  const { activeWorkspace, refreshWorkspaces } = useWorkspaceMode();
  const dialog = useRef<HTMLDialogElement>(null);
  const [state, setState] = useState<TransferState>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const token = session?.accessToken;
  const workspaceId = activeWorkspace.id;
  const url = `${api}/workspaces/${encodeURIComponent(workspaceId)}/ownership-transfer`;

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    fetch(url, {
      headers: { Authorization: `Bearer ${token}`, 'x-workspace-id': workspaceId },
      signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) throw new Error('Could not load workspace transfer.');
      setState(await response.json());
    }).catch(() => {
      if (!controller.signal.aborted) setError('Could not load workspace transfer.');
    });
    return () => controller.abort();
  }, [url, token, workspaceId]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!state || !token) return;
    const form = new FormData(event.currentTarget);
    const headers = { Authorization: `Bearer ${token}`, 'x-workspace-id': workspaceId, 'Content-Type': 'application/json' };
    const endpoint = state.transfer ? `${url}/${state.transfer.id}` : url;
    const body = state.transfer ? { action: state.action } : {
      memberId: form.get('memberId'), code: form.get('code') || undefined,
    };
    setBusy(true);
    setError('');
    try {
      const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error?.message || 'Could not update workspace transfer.');
      }
      const latest = await fetch(url, { headers });
      if (latest.ok) setState(await latest.json());
      setMessage(state.action === 'accept' ? 'Ownership transferred.' : state.action === 'cancel' ? 'Transfer cancelled.' : 'Transfer offered.');
      dialog.current?.close();
      await refreshWorkspaces();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update workspace transfer.');
    } finally {
      setBusy(false);
    }
  }

  if (!state?.canOffer && !state?.transfer && !message) return null;
  return (
    <section className="space-y-2">
      <h2 className="text-lg font-semibold">Workspace ownership</h2>
      {message && <p role="status">{message}</p>}
      {(state?.canOffer || state?.transfer) && <button type="button" onClick={() => { setError(''); dialog.current?.showModal(); }}>
        {state.transfer ? 'Review ownership transfer' : 'Transfer ownership'}
      </button>}
      <dialog ref={dialog} className="m-auto rounded-lg p-6" aria-labelledby="transfer-ownership-heading">
        <h3 id="transfer-ownership-heading" className="text-lg font-semibold">Transfer workspace ownership</h3>
        <form className="space-y-3" onSubmit={submit}>
          {state?.transfer ? (
            <p>This offer expires {new Date(state.transfer.expiresAt).toLocaleString()}.
              {state.action === 'accept' && ' Accepting makes you the owner and changes the former owner to administrator.'}
            </p>
          ) : <>
            <p>The selected member has 24 hours to accept the offer.</p>
            <label className="block">New owner <select name="memberId" required>
              <option value="">Select a member</option>
              {state?.members.map((member) => <option key={member.id} value={member.id}>{member.label}</option>)}
            </select></label>
            {state?.requiresTotp && <label className="block">Authenticator code <input name="code" required
              inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" /></label>}
          </>}
          {error && <p role="alert">{error}</p>}
          <button type="submit" disabled={busy || (!state?.transfer && !state?.members.length)}>
            {state?.action === 'accept' ? 'Accept transfer' : state?.action === 'cancel' ? 'Cancel transfer' : 'Send offer'}
          </button>
          <button type="button" className="ml-4" onClick={() => dialog.current?.close()}>Close</button>
        </form>
      </dialog>
    </section>
  );
}
