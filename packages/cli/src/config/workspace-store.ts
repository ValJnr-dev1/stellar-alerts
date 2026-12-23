/**
 * Workspace context store for the Stellar Alerts CLI.
 *
 * Persists the active workspace ID per named profile inside `profiles.json`
 * (the same plaintext config file that holds other non-sensitive profile
 * metadata). No vault / encrypted storage is required because workspace IDs
 * are non-sensitive opaque identifiers.
 *
 * Usage:
 *   const store = createWorkspaceStore();              // default config dir
 *   setActiveWorkspaceId(store, 'my-profile', 'ws_123');
 *   getActiveWorkspaceId(store, 'my-profile');         // → 'ws_123'
 *   clearActiveWorkspaceId(store, 'my-profile');       // removes persisted id
 */

import {
  createProfileStore,
  getActiveProfile,
  getActiveProfileName,
  getProfile,
  updateProfile,
} from '../lib/profile-store.js';
import type { ProfileStore } from '../lib/profile-store.js';
import { ProfileError } from '../lib/profile-types.js';

// Re-export so callers can use workspace-store as the single import point.
export type { ProfileStore } from '../lib/profile-store.js';

// ---------------------------------------------------------------------------
// WorkspaceStore type alias (thin wrapper around ProfileStore)
// ---------------------------------------------------------------------------

export interface WorkspaceStore {
  profileStore: ProfileStore;
}

/** Returns a workspace store bound to the default (or supplied) config directory. */
export function createWorkspaceStore(configDir?: string): WorkspaceStore {
  return { profileStore: createProfileStore(configDir) };
}

// ---------------------------------------------------------------------------
// Active workspace ID – per-profile persistence
// ---------------------------------------------------------------------------

/**
 * Returns the active workspace ID for `profileName`, or `undefined` when no
 * workspace has been selected for that profile.
 */
export function getActiveWorkspaceId(
  store: WorkspaceStore,
  profileName?: string,
): string | undefined {
  try {
    const name = profileName ?? getActiveProfileName(store.profileStore) ?? undefined;
    if (!name) return undefined;
    const profile = getProfile(store.profileStore, name);
    return profile.activeWorkspaceId;
  } catch {
    return undefined;
  }
}

/**
 * Returns the active workspace ID for the currently active profile, or
 * `undefined` when no workspace has been selected or no profile is active.
 */
export function getActiveWorkspaceIdForCurrentProfile(
  store: WorkspaceStore,
): string | undefined {
  try {
    const profile = getActiveProfile(store.profileStore);
    return profile.activeWorkspaceId;
  } catch {
    return undefined;
  }
}

/**
 * Persists `workspaceId` as the active workspace for the named profile.
 * Throws `PROFILE_NOT_FOUND` if the profile does not exist.
 */
export function setActiveWorkspaceId(
  store: WorkspaceStore,
  profileName: string,
  workspaceId: string,
): void {
  updateProfile(store.profileStore, profileName, { activeWorkspaceId: workspaceId });
}

/**
 * Removes the persisted active workspace ID for the named profile.
 * After this call `getActiveWorkspaceId` returns `undefined` for that profile.
 * Throws `PROFILE_NOT_FOUND` if the profile does not exist.
 */
export function clearActiveWorkspaceId(
  store: WorkspaceStore,
  profileName: string,
): void {
  updateProfile(store.profileStore, profileName, { activeWorkspaceId: undefined });
}

// ---------------------------------------------------------------------------
// Workspace ID resolution – mirrors the precedence used by ApiClient
// ---------------------------------------------------------------------------

/**
 * Resolves the workspace ID to use for the current CLI invocation.
 *
 * Precedence (highest → lowest):
 *  1. `commandLineWorkspaceId`  – value of the global `--workspace` flag
 *  2. `STELLAR_ALERTS_WORKSPACE_ID` environment variable
 *  3. `activeWorkspaceId` persisted in the active profile
 */
export function resolveWorkspaceId(
  store: WorkspaceStore,
  commandLineWorkspaceId?: string,
): string | undefined {
  if (commandLineWorkspaceId) return commandLineWorkspaceId;
  if (process.env['STELLAR_ALERTS_WORKSPACE_ID']) {
    return process.env['STELLAR_ALERTS_WORKSPACE_ID'];
  }
  return getActiveWorkspaceIdForCurrentProfile(store);
}

// ---------------------------------------------------------------------------
// Well-known error helper
// ---------------------------------------------------------------------------

export function assertProfileExists(store: WorkspaceStore, profileName: string): void {
  getProfile(store.profileStore, profileName); // throws PROFILE_NOT_FOUND if absent
}
