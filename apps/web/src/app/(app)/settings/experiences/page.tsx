'use client';

import { useEffect, useState } from 'react';
import { useSession } from 'next-auth/react';
import { ExperienceGrantDrawer } from '@/components/team/ExperienceGrantDrawer';
import { useWorkspaceMode, type ExperienceId } from '@/lib/workspace-mode';

const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL || process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

type Member = {
  id: string;
  membershipRole: string;
  user: { displayName: string | null; email: string | null };
  experiences: { experience: ExperienceId }[];
};

export default function ExperiencesPage() {
  const { data: session } = useSession();
  const { activeWorkspace } = useWorkspaceMode();

  return <ExperienceSettings key={activeWorkspace.id} workspaceId={activeWorkspace.id} token={session?.accessToken} />;
}

function ExperienceSettings({ workspaceId, token }: { workspaceId: string; token?: string }) {
  const { activeWorkspace, can, refreshWorkspaces } = useWorkspaceMode();
  const [members, setMembers] = useState<Member[]>([]);
  const [selected, setSelected] = useState<Member | null>(null);
  const [status, setStatus] = useState('Loading members…');
  const endpoint = `${apiBase}/workspaces/${encodeURIComponent(workspaceId)}`;

  useEffect(() => {
    if (!token || workspaceId === 'personal-default') return;
    const controller = new AbortController();
    async function loadMembers() {
      try {
        const response = await fetch(`${endpoint}/experience-grants`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error();
        const data: { members: Member[] } = await response.json();
        if (!controller.signal.aborted) {
          setMembers(data.members);
          setStatus(data.members.length ? '' : 'No active members.');
        }
      } catch {
        if (!controller.signal.aborted) setStatus('Could not load members.');
      }
    }
    void loadMembers();
    return () => controller.abort();
  }, [endpoint, token, workspaceId]);

  return (
    <section className="space-y-4 p-6">
      <h1 className="text-2xl font-semibold">Experience grants</h1>
      <p>{activeWorkspace.name}</p>
      {status && <p role="status">{status}</p>}
      <ul className="space-y-3">
        {members.map((member) => (
          <li key={member.id}>
            <button type="button" onClick={() => setSelected(member)}>
              {member.user.displayName || member.user.email || 'Workspace member'} · {member.membershipRole}
            </button>
          </li>
        ))}
      </ul>
      {selected && (
        <ExperienceGrantDrawer
          key={selected.id}
          initial={selected.experiences.map(({ experience }) => experience)}
          editable={can('experiences:grant')}
          onClose={() => setSelected(null)}
          onSave={async (experiences) => {
            const response = await fetch(`${endpoint}/members/${encodeURIComponent(selected.id)}/experiences`, {
              method: 'PUT',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ experiences }),
            });
            if (!response.ok) {
              const data = await response.json().catch(() => null);
              throw new Error(data?.message || 'Could not save grants.');
            }
            setMembers((current) => current.map((member) => member.id === selected.id
              ? { ...member, experiences: experiences.map((experience) => ({ experience })) }
              : member));
            await refreshWorkspaces();
          }}
        />
      )}
    </section>
  );
}
