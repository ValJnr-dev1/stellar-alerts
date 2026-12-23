'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useSession } from 'next-auth/react';
import { useWorkspaceMode } from '@/lib/workspace-mode';
import { SettlementDiscrepancyTable, type SettlementDiscrepancy } from './SettlementDiscrepancyTable';

const api = process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:3001';
const fieldClass = 'block w-full rounded border border-gray-500 bg-transparent p-2';

interface Settlement {
  id: string;
  memo: string;
  amount: string;
  received: string;
  asset: string;
  status: string;
  expiresAt: string;
  paymentUrl: string;
  discrepancies: SettlementDiscrepancy[];
}

interface SettlementData {
  wallets: { id: string; label: string | null; publicKey: string }[];
  settlements: Settlement[];
}

export function SettlementsPage({ merchant = false }: { merchant?: boolean }) {
  const { data: session } = useSession();
  const { activeWorkspace } = useWorkspaceMode();
  const allowed = activeWorkspace.permissions.includes('payments:read') &&
    (merchant ? activeWorkspace.type === 'business' && activeWorkspace.grantedExperiences.includes('merchant')
      : activeWorkspace.grantedExperiences.includes('freelancer'));

  if (!allowed) return <p>Payment access is required in this workspace.</p>;
  return <SettlementList key={activeWorkspace.id} workspaceId={activeWorkspace.id} token={session?.accessToken}
    merchant={merchant} canCreate={activeWorkspace.permissions.includes('wallets:manage')} />;
}

function SettlementList({ workspaceId, token, merchant, canCreate }: {
  workspaceId: string; token?: string; merchant: boolean; canCreate: boolean;
}) {
  const [data, setData] = useState<SettlementData>();
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [share, setShare] = useState('');
  const path = merchant ? '/merchant/checkouts' : '/invoices';
  const title = merchant ? 'Checkouts' : 'Expected invoices';

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!token) return;
    try {
      const response = await fetch(api + path, {
        headers: { Authorization: `Bearer ${token}`, 'x-workspace-id': workspaceId }, signal,
      });
      if (!response.ok) throw new Error('Could not load payments.');
      setData(await response.json());
    } catch (err) {
      if (!signal?.aborted) setError(err instanceof Error ? err.message : 'Could not load payments.');
    }
  }, [token, workspaceId, path]);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const interval = setInterval(() => void refresh(controller.signal), 5000);
    return () => { controller.abort(); clearInterval(interval); };
  }, [refresh]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const fields = Object.fromEntries(form);
    setSaving(true);
    setError('');
    try {
      const body = {
        ...fields, issuer: fields.issuer || undefined,
        ...(merchant ? { ttlMinutes: Number(fields.ttlMinutes) } : { dueAt: new Date(String(fields.dueAt)).toISOString() }),
      };
      const response = await fetch(api + path, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'x-workspace-id': workspaceId, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error?.message || 'Could not create payment request.');
      setShare(result.paymentUrl);
      setOpen(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create payment request.');
    } finally {
      setSaving(false);
    }
  }

  async function watchWallet(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSaving(true);
    setError('');
    try {
      const response = await fetch(api + '/wallets', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'x-workspace-id': workspaceId, 'Content-Type': 'application/json' },
        body: JSON.stringify({ publicKey: form.get('publicKey') }),
      });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error?.message || 'Could not watch wallet.');
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not watch wallet.');
    } finally {
      setSaving(false);
    }
  }

  const items = data?.settlements ?? [];
  const shown = filter === 'all' ? items : items.filter((item) => item.status === filter);
  const statuses = ['all', 'pending', 'partial', 'paid', merchant ? 'expired' : 'overdue'];

  return (
    <main className="space-y-6">
      <h1 className="text-3xl font-semibold">{title}</h1>
      {canCreate && <button type="button" disabled={!data?.wallets.length} onClick={() => setOpen(true)}>
        {merchant ? 'New checkout' : 'New invoice'}
      </button>}
      {canCreate && <details>
        <summary>Watch a Stellar wallet</summary>
        <form onSubmit={watchWallet} className="space-y-2">
          <label>Stellar public address<input className={fieldClass} name="publicKey"
            required pattern="G[A-Z2-7]{55}" placeholder="G…" /></label>
          <button type="submit" disabled={saving}>Add wallet</button>
        </form>
      </details>}
      {error && <p role="alert">{error}</p>}
      {share && <label>Payment request link<input className={fieldClass} readOnly value={share} onFocus={(event) => event.target.select()} /></label>}
      {open && <aside role="dialog" aria-label={merchant ? 'New checkout' : 'New invoice'} className="rounded border border-gray-500 p-4">
        <form className="space-y-3" onSubmit={create}>
          <label>Watched wallet<select className={fieldClass} name="walletId" required>
            {data?.wallets.map((wallet) => <option key={wallet.id} value={wallet.id}>{wallet.label || wallet.publicKey}</option>)}
          </select></label>
          <label>Amount<input className={fieldClass} name="amount" required inputMode="decimal" /></label>
          <label>Asset code<input className={fieldClass} name="asset" defaultValue="XLM" maxLength={12} required /></label>
          <label>Asset issuer<input className={fieldClass} name="issuer" /></label>
          {merchant ? <>
            <label>Expires in minutes<input className={fieldClass} name="ttlMinutes" type="number" min={15} max={60} defaultValue={30} required /></label>
            <label>Dust tolerance<input className={fieldClass} name="tolerance" defaultValue="0" required /></label>
          </> : <>
            <label>Payment memo<input className={fieldClass} name="memo" maxLength={28} required /></label>
            <label>Due date<input className={fieldClass} name="dueAt" type="datetime-local" required /></label>
          </>}
          <button type="submit" disabled={saving}>Create payment request</button>
          <button type="button" className="ml-4" onClick={() => setOpen(false)}>Cancel</button>
        </form>
      </aside>}
      <div className="flex flex-wrap gap-2" aria-label="Filter by status">
        {statuses.map((status) => <button type="button" key={status}
          className="rounded-full border px-3 py-1 capitalize aria-pressed:bg-blue-700"
          aria-pressed={filter === status} onClick={() => setFilter(status)}>{status}</button>)}
      </div>
      {shown.length ? <table className="w-full text-left">
        <thead><tr><th>Memo</th><th>Amount</th><th>Received</th><th>Status</th><th>{merchant ? 'Expires' : 'Due'}</th><th>Share</th></tr></thead>
        <tbody>{shown.map((item) => <tr key={item.id}>
          <td>{item.memo}</td><td>{item.amount} {item.asset}</td><td>{item.received}</td>
          <td className="capitalize">{item.status}</td><td>{new Date(item.expiresAt).toLocaleString()}</td>
          <td><button type="button" onClick={() => setShare(item.paymentUrl)}>Show link</button></td>
        </tr>)}</tbody>
      </table> : <p>{data ? 'No matching payment requests.' : 'Loading payment requests…'}</p>}
      {merchant && <SettlementDiscrepancyTable rows={items.flatMap((item) =>
        item.discrepancies.map((row) => ({ ...row, memo: item.memo, asset: item.asset })))} />}
    </main>
  );
}
