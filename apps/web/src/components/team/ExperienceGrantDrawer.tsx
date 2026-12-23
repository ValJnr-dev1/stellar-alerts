'use client';

import { useState } from 'react';
import { EXPERIENCES, type ExperienceId } from '@/lib/workspace-mode';

export function ExperienceGrantDrawer({ initial, editable, onSave, onClose }: {
  initial: ExperienceId[];
  editable: boolean;
  onSave: (experiences: ExperienceId[]) => Promise<void>;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  return (
    <aside aria-label="Experience grants" className="fixed inset-y-0 right-0 z-50 w-full max-w-sm space-y-5 border-l border-slate-700 bg-slate-950 p-6">
      <button type="button" onClick={onClose}>Close</button>
      <form className="space-y-4" onSubmit={async (event) => {
        event.preventDefault();
        setSaving(true);
        setError('');
        try {
          await onSave(selected);
          onClose();
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : 'Could not save grants.');
        } finally {
          setSaving(false);
        }
      }}>
        <fieldset disabled={!editable || saving} className="space-y-3">
          <legend className="font-semibold">Experience grants</legend>
          {Object.values(EXPERIENCES).map(({ id, label }) => (
            <label key={id} className="flex gap-2">
              <input type="checkbox" checked={selected.includes(id)} onChange={(event) => {
                const checked = event.target.checked;
                setSelected((current) => checked ? [...current, id] : current.filter((item) => item !== id));
              }} />
              {label}
            </label>
          ))}
        </fieldset>
        {error && <p role="alert">{error}</p>}
        {editable && <button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save grants'}</button>}
      </form>
    </aside>
  );
}
