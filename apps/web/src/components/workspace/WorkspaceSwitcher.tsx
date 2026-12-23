'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  useWorkspaceMode,
  WORKSPACE_TYPES,
  type MembershipRole,
  type WorkspaceSummary,
  type WorkspaceType,
} from '@/lib/workspace-mode';

const WORKSPACE_TYPE_ORDER: WorkspaceType[] = ['personal', 'business', 'project'];

const ROLE_BADGE_CLASS: Record<MembershipRole, string> = {
  owner: 'bg-amber-500/10 text-amber-300 border-amber-500/30',
  administrator: 'bg-cyan-500/10 text-cyan-300 border-cyan-500/30',
  member: 'bg-slate-700/40 text-slate-300 border-slate-600/40',
  viewer: 'bg-slate-800/40 text-slate-400 border-slate-700/40',
};

function groupByType(workspaces: WorkspaceSummary[]): Array<[WorkspaceType, WorkspaceSummary[]]> {
  const groups = new Map<WorkspaceType, WorkspaceSummary[]>();
  for (const ws of workspaces) {
    const list = groups.get(ws.type) ?? [];
    list.push(ws);
    groups.set(ws.type, list);
  }
  return WORKSPACE_TYPE_ORDER.filter((type) => groups.has(type)).map((type) => [type, groups.get(type)!]);
}

/**
 * Multi-workspace switcher dropdown for the AppShell header (#1077).
 *
 * Groups the user's workspaces by type (Personal/Business/Project) with a
 * role badge per entry, and supports Escape (close, return focus to the
 * trigger) and Arrow Up/Down (move focus between menu items) navigation.
 * Rendered only when the user belongs to more than one workspace -- a
 * single-workspace user sees a plain badge instead (unchanged, in
 * `AppShell`). The separate experience switcher (shown only when the
 * active workspace grants 2+ experiences) is untouched by this component.
 */
export function WorkspaceSwitcher() {
  const { workspaces, activeWorkspace, selectWorkspace } = useWorkspaceMode();

  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const groupedWorkspaces = useMemo(() => groupByType(workspaces), [workspaces]);
  const flatWorkspaceIds = useMemo(() => groupedWorkspaces.flatMap(([, list]) => list.map((w) => w.id)), [
    groupedWorkspaces,
  ]);

  const close = useCallback(() => {
    setIsOpen(false);
    triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen]);

  const focusItemAt = useCallback((index: number) => {
    const clamped = ((index % itemRefs.current.length) + itemRefs.current.length) % itemRefs.current.length;
    itemRefs.current[clamped]?.focus();
  }, []);

  const handleMenuKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
        return;
      }
      const currentIndex = itemRefs.current.findIndex((el) => el === document.activeElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        focusItemAt(currentIndex === -1 ? 0 : currentIndex + 1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        focusItemAt(currentIndex === -1 ? itemRefs.current.length - 1 : currentIndex - 1);
      }
    },
    [close, focusItemAt],
  );

  useEffect(() => {
    if (isOpen) {
      itemRefs.current = itemRefs.current.slice(0, flatWorkspaceIds.length);
      // Focus the active workspace's entry on open, or the first entry.
      const activeIndex = flatWorkspaceIds.indexOf(activeWorkspace.id);
      focusItemAt(activeIndex === -1 ? 0 : activeIndex);
    }
    // Only when opening -- not on every id-list change while open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  if (workspaces.length <= 1) return null;

  return (
    <div className="relative" ref={containerRef}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setIsOpen((open) => !open)}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        data-testid="workspace-switcher-trigger"
        className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full border border-white/15 bg-white/5 hover:bg-white/10 text-xs font-semibold text-gray-200 transition-colors cursor-pointer max-w-[200px]"
      >
        <span className="truncate">{activeWorkspace.name}</span>
        <svg
          className={`w-3.5 h-3.5 shrink-0 transition-transform ${isOpen ? 'rotate-180' : ''}`}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
          aria-hidden="true"
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {isOpen && (
        <div
          role="menu"
          aria-label="Workspaces"
          data-testid="workspace-switcher-menu"
          onKeyDown={handleMenuKeyDown}
          className="absolute left-0 mt-2 w-72 rounded-2xl border border-white/10 bg-[#0b0b14]/95 backdrop-blur-xl shadow-2xl p-2 z-50"
        >
          {groupedWorkspaces.map(([type, list]) => (
            <div key={type} className="mb-1 last:mb-0">
              <div className="px-3 py-1.5 text-[10px] font-bold uppercase tracking-widest text-gray-500">
                {WORKSPACE_TYPES[type].shortLabel}
              </div>
              {list.map((ws) => {
                const index = flatWorkspaceIds.indexOf(ws.id);
                const isSelected = ws.id === activeWorkspace.id;
                return (
                  <button
                    key={ws.id}
                    ref={(el) => {
                      itemRefs.current[index] = el;
                    }}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    data-testid={`workspace-option-${ws.id}`}
                    onClick={() => {
                      selectWorkspace(ws.id);
                      close();
                    }}
                    className={`w-full text-left px-3 py-2 rounded-xl transition-colors cursor-pointer flex items-center justify-between gap-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/70 ${
                      isSelected ? 'bg-white/10 text-white' : 'text-gray-300 hover:bg-white/5 hover:text-white'
                    }`}
                  >
                    <span className="min-w-0">
                      <span className="block text-xs font-semibold truncate">{ws.name}</span>
                    </span>
                    <span className="flex items-center gap-1.5 shrink-0">
                      <span
                        data-testid={`workspace-role-badge-${ws.id}`}
                        className={`px-1.5 py-0.5 rounded text-[9px] font-semibold uppercase border ${ROLE_BADGE_CLASS[ws.membershipRole]}`}
                      >
                        {ws.membershipRole}
                      </span>
                      {isSelected && (
                        <svg className="w-4 h-4 text-cyan-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5} aria-hidden="true">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                        </svg>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}

          <div className="border-t border-white/10 mt-1 pt-1">
            <Link
              href="/"
              data-testid="create-workspace-action"
              onClick={close}
              className="w-full text-left px-3 py-2 rounded-xl text-xs font-semibold text-cyan-300 hover:bg-white/5 hover:text-cyan-200 transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
              </svg>
              Create workspace
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
