export default function TransactionDetailLoading() {
  return (
    <main role="status" aria-live="polite" aria-busy="true" className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-6">
      <span className="sr-only">Loading transaction details</span>
      <div className="h-8 w-64 animate-pulse rounded bg-slate-800" />
      <div className="h-48 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/60" />
      <div className="h-56 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/60" />
    </main>
  );
}
