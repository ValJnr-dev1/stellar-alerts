'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { AlertTriageWorkspace } from '@/components/triage/AlertTriageWorkspace';

export default function IncidentTriagePage() {
  const params = useParams<{ id?: string }>();
  const { data: session } = useSession();
  const incidentId = typeof params?.id === 'string' ? params.id : 'INC-84920';

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <Link
            href="/incidents"
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-cyan-400 hover:text-cyan-300 mb-2"
          >
            ← Back to Incidents
          </Link>
          <h1 className="text-2xl font-extrabold text-white tracking-tight">
            Incident Triage <span className="text-cyan-400 font-mono text-lg ml-1">{incidentId}</span>
          </h1>
        </div>
      </div>

      <AlertTriageWorkspace
        incidentId={incidentId}
        currentUser={{
          id: session?.user?.id || session?.user?.email || 'anonymous',
          name: session?.user?.name || session?.user?.email || 'Responder',
          email: session?.user?.email ?? undefined,
        }}
      />
    </div>
  );
}
