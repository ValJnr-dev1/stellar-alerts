"use client";

import { useEffect, useId, useState } from 'react';
import { useSession } from 'next-auth/react';
import type { DepartmentAssetTotal, DepartmentDigest, DepartmentPeriod } from '@stellar-alerts/shared';
import { useWorkspaceMode } from '@/lib/workspace-mode';

const api = process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:3001';

export function DepartmentBreakdownCard() {
  const { data: session } = useSession();
  const { activeWorkspace, activeExperience } = useWorkspaceMode();
  if (activeExperience !== 'merchant' || activeWorkspace.type !== 'business' ||
      !activeWorkspace.grantedExperiences.includes('merchant') ||
      !activeWorkspace.permissions.includes('analytics:read')) return null;

  // Remount on tenant or session changes so another workspace's totals never flash.
  return <DepartmentBreakdown key={`${activeWorkspace.id}:${session?.accessToken ?? ''}`}
    workspaceId={activeWorkspace.id} token={session?.accessToken} />;
}

function AssetName({ asset, assetIssuer }: Pick<DepartmentAssetTotal, 'asset' | 'assetIssuer'>) {
  return <span>{asset}{assetIssuer && <span className="block text-xs text-gray-400 break-all" title={assetIssuer}>
    {assetIssuer.slice(0, 6)}...{assetIssuer.slice(-6)}
  </span>}</span>;
}

function DepartmentBreakdown({ workspaceId, token }: { workspaceId: string; token?: string }) {
  const periodId = useId();
  const [period, setPeriod] = useState<DepartmentPeriod>('24h');
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ period: DepartmentPeriod; attempt: number; data?: DepartmentDigest; error?: string }>();
  const current = result?.period === period && result.attempt === attempt ? result : undefined;

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(`${api}/analytics/departments?period=${period}`, {
          headers: { Authorization: `Bearer ${token}`, 'x-workspace-id': workspaceId },
          cache: 'no-store', signal: controller.signal,
        });
        if (!response.ok) throw new Error('Could not load department totals.');
        const data: DepartmentDigest = await response.json();
        if (data.workspaceId !== workspaceId) throw new Error('Could not load department totals.');
        if (!controller.signal.aborted) setResult({ period, attempt, data });
      } catch {
        if (!controller.signal.aborted) setResult({ period, attempt, error: 'Could not load department totals.' });
      }
    }
    void load();
    return () => controller.abort();
  }, [workspaceId, token, period, attempt]);

  const data = current?.data;
  return <section aria-label="Department breakdown" className="rounded-3xl border border-white/10 bg-[#0c0c14]/80 p-6 space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 className="text-lg font-bold text-white">Department breakdown</h2>
        <p className="text-sm text-gray-400">Gross receipts by wallet tag and asset</p>
      </div>
      <label htmlFor={periodId} className="text-sm text-gray-300">Period
        <select id={periodId} value={period} onChange={event => setPeriod(event.target.value as DepartmentPeriod)}
          className="ml-2 rounded-lg border border-gray-600 bg-gray-950 p-2 text-white">
          <option value="24h">24h</option><option value="7d">7d</option><option value="30d">30d</option>
        </select>
      </label>
    </div>
    {!token ? <p role="status">Sign in to view department totals.</p> : !current ? <p role="status">Loading department totals...</p> : null}
    {current?.error && <div role="alert" className="text-red-300">
      <p>{current.error}</p>
      <button type="button" onClick={() => setAttempt(value => value + 1)} className="mt-2 underline">Retry</button>
    </div>}
    {data && (data.paymentCount === 0 ? <p className="text-gray-400">No payments in this period.</p> : <>
      <div className="space-y-2">
        <h3 className="text-sm font-semibold text-gray-200">Workspace totals ({data.paymentCount} payments)</h3>
        <ul className="flex flex-wrap gap-3">
          {data.assets.map(asset => <li key={JSON.stringify([asset.asset, asset.assetIssuer])}
            className="rounded-xl border border-white/10 px-4 py-3">
            <AssetName {...asset} />
            <p className="font-mono text-cyan-300 break-all">{asset.grossVolume}</p>
            <p className="text-xs text-gray-400">{asset.paymentCount} payments</p>
          </li>)}
        </ul>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Department payment counts and exact gross volume by asset</caption>
          <thead className="text-gray-400"><tr>
            <th scope="col" className="p-2">Department / tag</th><th scope="col" className="p-2">Asset</th>
            <th scope="col" className="p-2 text-right">Payments</th><th scope="col" className="p-2 text-right">Gross volume</th>
          </tr></thead>
          <tbody>{data.departments.map(row => <tr key={JSON.stringify([row.tag, row.asset, row.assetIssuer])} className="border-t border-white/10">
            <th scope="row" className="p-2 font-medium">{row.tag ?? 'Untagged wallets'}</th>
            <td className="p-2"><AssetName {...row} /></td>
            <td className="p-2 text-right tabular-nums">{row.paymentCount}</td>
            <td className="p-2 text-right font-mono">{row.grossVolume}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p className="text-xs text-gray-400">Wallets with multiple tags appear in each department. Workspace totals count each payment once. Assets with different issuers remain separate.</p>
    </>)}
  </section>;
}
