'use client';

import { useParams } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { TransactionDetailClient } from '@/components/dashboard/TransactionDetailClient';

export default function TransactionDetailPage() {
  const params = useParams<{ txHash: string }>();
  const { data: session } = useSession();
  const workspaceId = (session?.user as { workspaceId?: string } | undefined)?.workspaceId;

  return (
    <main className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-6">
      <header>
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-cyan-300">Workspace transaction inspector</p>
        <h1 className="mt-2 text-3xl font-bold text-white">Transaction details</h1>
        <p className="mt-2 text-sm text-slate-400">Envelope metadata and indexed operations visible to your active workspace.</p>
      </header>
      <TransactionDetailClient
        txHash={params.txHash}
        accessToken={session?.accessToken}
        workspaceId={workspaceId}
      />
    </main>
  );
}
