'use client';

import Link from 'next/link';

export interface InspectedOperation {
  operationIndex: number;
  type: string;
  sourceAccount: string | null;
  from: string | null;
  to: string | null;
  amount: string | null;
  assetCode: string | null;
  assetIssuer: string | null;
  rawMetadata: Record<string, unknown>;
}

export interface InspectedTransaction {
  txHash: string;
  workspaceId: string;
  ledger: number | null;
  closeTime: string | null;
  sourceAccount: string | null;
  feePayer: string | null;
  feeCharged: string | null;
  operationCount: number;
  operations: InspectedOperation[];
  alerts: Array<{ id: string; name: string | null; href: string }>;
  payment: { amount: string; asset: string; assetIssuer: string | null; fromAddress: string; toAddress: string };
}

interface TransactionDetailPanelProps {
  transaction: InspectedTransaction | null;
  isLoading: boolean;
  error: string | null;
  onRetry: () => void;
}

function AccountValue({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs uppercase tracking-wide text-slate-500">{label}</dt>
      <dd className="mt-1 break-all font-mono text-sm text-slate-200">{value ?? 'Unavailable'}</dd>
    </div>
  );
}

export function TransactionDetailPanel({ transaction, isLoading, error, onRetry }: TransactionDetailPanelProps) {
  if (isLoading) {
    return (
      <div role="status" aria-live="polite" aria-busy="true" className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
        <span className="sr-only">Loading transaction details</span>
        <div className="h-7 w-56 animate-pulse rounded bg-slate-800" />
        <div className="h-28 animate-pulse rounded-xl bg-slate-800/70" />
        <div className="h-44 animate-pulse rounded-xl bg-slate-800/70" />
      </div>
    );
  }

  if (error) {
    return (
      <section role="alert" aria-live="assertive" className="rounded-2xl border border-rose-500/30 bg-rose-950/20 p-6">
        <h2 className="text-lg font-semibold text-rose-200">Transaction details could not be loaded</h2>
        <p className="mt-2 text-sm text-rose-100/80">{error}</p>
        <button type="button" onClick={onRetry} className="mt-4 rounded-lg border border-rose-300/30 px-4 py-2 text-sm font-medium text-rose-100 hover:bg-rose-400/10">
          Retry
        </button>
      </section>
    );
  }

  if (!transaction) {
    return <p role="status" className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6 text-slate-300">No transaction details are available.</p>;
  }

  return (
    <div className="space-y-6">
      <section aria-labelledby="transaction-overview-heading" className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
        <h2 id="transaction-overview-heading" className="text-lg font-semibold text-white">Transaction envelope</h2>
        <p className="mt-2 break-all font-mono text-sm text-cyan-200">{transaction.txHash}</p>
        <dl className="mt-6 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          <AccountValue label="Ledger" value={transaction.ledger === null ? null : String(transaction.ledger)} />
          <AccountValue label="Close time" value={transaction.closeTime ? new Date(transaction.closeTime).toLocaleString() : null} />
          <AccountValue label="Transaction source" value={transaction.sourceAccount} />
          <AccountValue label="Fee payer" value={transaction.feePayer} />
          <AccountValue label="Fee charged" value={transaction.feeCharged} />
          <AccountValue label="Operations" value={String(transaction.operationCount)} />
        </dl>
      </section>

      <section aria-labelledby="operations-heading" className="space-y-4">
        <div>
          <h2 id="operations-heading" className="text-lg font-semibold text-white">Operations</h2>
          <p className="mt-1 text-sm text-slate-400">Operations are shown in transaction order. An operation source may differ from the transaction source.</p>
        </div>
        {transaction.operations.map((operation) => (
          <article key={`${operation.operationIndex}-${operation.type}`} aria-labelledby={`operation-${operation.operationIndex}-heading`} className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
            <div className="flex flex-wrap items-center gap-3">
              <span className="rounded-md bg-cyan-500/10 px-2 py-1 text-xs font-semibold text-cyan-200">#{operation.operationIndex + 1}</span>
              <h3 id={`operation-${operation.operationIndex}-heading`} className="font-semibold text-white">{operation.type.replaceAll('_', ' ')}</h3>
            </div>
            <dl className="mt-4 grid gap-4 sm:grid-cols-2">
              <AccountValue label="Operation source" value={operation.sourceAccount} />
              <AccountValue label="From" value={operation.from} />
              <AccountValue label="To" value={operation.to} />
              <AccountValue label="Amount" value={operation.amount ? `${operation.amount}${operation.assetCode ? ` ${operation.assetCode}` : ''}` : null} />
              {operation.assetIssuer && <AccountValue label="Asset issuer" value={operation.assetIssuer} />}
            </dl>
            <details className="mt-4 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
              <summary className="cursor-pointer text-sm font-medium text-slate-300">Raw operation metadata</summary>
              <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words text-xs text-slate-400">{JSON.stringify(operation.rawMetadata, null, 2)}</pre>
            </details>
          </article>
        ))}
      </section>

      {transaction.alerts.length > 0 && (
        <section aria-labelledby="related-alerts-heading" className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
          <h2 id="related-alerts-heading" className="text-lg font-semibold text-white">Related alerts</h2>
          <ul className="mt-3 space-y-2">
            {transaction.alerts.map((alert) => <li key={alert.id}><Link href={alert.href} className="text-cyan-300 underline underline-offset-2 hover:text-cyan-200">{alert.name || `Alert rule ${alert.id}`}</Link></li>)}
          </ul>
        </section>
      )}
    </div>
  );
}
