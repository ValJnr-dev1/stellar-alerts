'use client';

export default function TransactionDetailError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main role="alert" aria-live="assertive" className="mx-auto max-w-xl space-y-4 px-4 py-16 text-center">
      <h2 className="text-xl font-semibold text-white">Transaction inspector failed</h2>
      <p className="text-sm text-slate-300">{error.message || 'An unexpected error occurred while opening this transaction.'}</p>
      <button type="button" onClick={reset} className="rounded-lg border border-cyan-400/30 px-4 py-2 text-sm font-medium text-cyan-200 hover:bg-cyan-400/10">Retry</button>
    </main>
  );
}
