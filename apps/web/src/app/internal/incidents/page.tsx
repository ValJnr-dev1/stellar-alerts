'use client';

import { useState } from 'react';
import { useSession } from 'next-auth/react';

export interface SecOpsIncident {
  id: string;
  title: string;
  description: string;
  status: 'open' | 'investigating' | 'mitigated' | 'resolved';
  severity: 'low' | 'medium' | 'high' | 'critical';
  slaMinutes: number;
  assigneeId?: string | null;
}

const TRANSITIONS: Record<SecOpsIncident['status'], SecOpsIncident['status'][]> = {
  open: ['investigating', 'mitigated', 'resolved'],
  investigating: ['mitigated', 'resolved'],
  mitigated: ['investigating', 'resolved'],
  resolved: [],
};

export function SecOpsIncidentsConsole({
  initialIncidents = [],
  onTransition,
}: {
  initialIncidents?: SecOpsIncident[];
  onTransition?: (id: string, nextStatus: SecOpsIncident['status']) => Promise<void> | void;
}) {
  const { data: session } = useSession();
  const role = (session?.user as { platformRole?: string } | undefined)?.platformRole ?? 'user';
  const [incidents, setIncidents] = useState<SecOpsIncident[]>(initialIncidents);

  if (role !== 'secops' && role !== 'platform_admin') {
    return (
      <section className="rounded-xl border border-red-500/30 bg-red-950/20 p-6 text-red-200">
        <h1 className="text-xl font-semibold">Access Denied</h1>
        <p className="mt-2 text-sm">
          Internal SecOps role (secops or platform_admin) is required to access /internal/incidents.
        </p>
      </section>
    );
  }

  const handleTransition = async (id: string, nextStatus: SecOpsIncident['status']) => {
    await onTransition?.(id, nextStatus);
    setIncidents((prev) =>
      prev.map((inc) => (inc.id === id ? { ...inc, status: nextStatus } : inc)),
    );
  };

  return (
    <section className="space-y-6">
      <header className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-white">Internal SecOps Incidents</h1>
          <p className="text-sm text-gray-400">Persisted platform incident lifecycle console</p>
        </div>
        <span className="rounded-full bg-cyan-500/10 px-3 py-1 text-xs font-mono text-cyan-300">
          role: {role}
        </span>
      </header>

      <div className="space-y-4">
        {incidents.length === 0 ? (
          <p className="text-sm text-gray-400">No active incidents.</p>
        ) : (
          incidents.map((incident) => (
            <div
              key={incident.id}
              className="rounded-xl border border-white/10 bg-slate-900/60 p-4 space-y-3"
            >
              <div className="flex items-center justify-between">
                <h2 className="font-semibold text-white">{incident.title}</h2>
                <span className="text-xs font-mono uppercase text-amber-300">
                  {incident.status} · {incident.severity} (SLA {incident.slaMinutes}m)
                </span>
              </div>
              <p className="text-sm text-gray-300">{incident.description}</p>
              <div className="flex flex-wrap gap-2">
                {TRANSITIONS[incident.status].map((nextStatus) => (
                  <button
                    key={nextStatus}
                    type="button"
                    onClick={() => void handleTransition(incident.id, nextStatus)}
                    className="rounded-lg border border-cyan-500/40 px-3 py-1 text-xs font-medium text-cyan-200 hover:bg-cyan-500/20"
                  >
                    Mark {nextStatus}
                  </button>
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  );
}

export default function InternalIncidentsPage() {
  return <SecOpsIncidentsConsole />;
}
