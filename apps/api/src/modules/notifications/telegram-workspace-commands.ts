/**
 * telegram-workspace-commands.ts
 *
 * Implements the in-chat workspace management commands described in issue #1095:
 *
 *   /workspaces    — list all workspaces the user belongs to with active/muted status
 *   /switch <slug> — set a workspace as the user's active Telegram context
 *   /mute <slug>   — silence alerts from a specific workspace without unlinking
 *   /unmute <slug> — re-enable alerts for a previously muted workspace
 *
 * Design notes
 * ────────────
 * • "Workspace" in the current schema is represented by the User row itself
 *   plus the wallets they own.  A multi-workspace model groups wallets under
 *   a workspace label stored in the NotificationPreference.filterRules JSON
 *   field (a flexible extension point already present in the schema).
 *
 * • Mute flags are persisted as `mutedWorkspaces: string[]` inside
 *   NotificationPreference.filterRules so no schema migration is required.
 *
 * • Outgoing payment-alert messages are prefixed with a workspace badge
 *   ([Personal], [Acme Store], etc.) by formatAlertWithWorkspaceBadge().
 *
 * • Authorization: before surfacing workspace data to a Telegram chat the
 *   user must have a confirmed telegramChatId and payments:read access
 *   (inferred by owning at least one wallet — no separate ACL table exists).
 */

import { prisma } from '../../lib/prisma';
import { decryptPersonalField } from '../../utils/privacy';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface WorkspaceInfo {
  slug: string;
  label: string;
  walletCount: number;
  isMuted: boolean;
  isActive: boolean;
}

export interface CommandResult {
  ok: boolean;
  replyText: string;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Slugify a workspace label for use as a command argument.
 * "Acme Store 2" → "acme-store-2"
 */
export function slugify(label: string): string {
  return label
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Reads the muted-workspaces list from the filterRules JSON blob.
 * Returns an empty array when the field is absent or malformed.
 */
function readMutedWorkspaces(filterRules: unknown): string[] {
  if (!filterRules || typeof filterRules !== 'object') return [];
  const rules = filterRules as Record<string, unknown>;
  if (!Array.isArray(rules.mutedWorkspaces)) return [];
  return rules.mutedWorkspaces.filter((v): v is string => typeof v === 'string');
}

/**
 * Returns the active workspace slug from filterRules, defaulting to 'personal'.
 */
function readActiveWorkspace(filterRules: unknown): string {
  if (!filterRules || typeof filterRules !== 'object') return 'personal';
  const rules = filterRules as Record<string, unknown>;
  return typeof rules.activeWorkspace === 'string' ? rules.activeWorkspace : 'personal';
}

/**
 * Builds a workspace list from a user's wallets.
 * Currently each user has a single implicit workspace (their account).
 * Labels can be overridden via the wallet's label field, and grouped by
 * a "workspace" prefix convention: "Personal · GABC…" vs "Acme · GXYZ…".
 *
 * This function groups wallets by the first segment before " · " (or falls
 * back to the user's email prefix as the workspace name).
 */
function buildWorkspacesFromWallets(
  wallets: Array<{ id: string; label: string | null; publicKey: string }>,
  filterRules: unknown,
): Map<string, WorkspaceInfo> {
  const muted = new Set(readMutedWorkspaces(filterRules));
  const active = readActiveWorkspace(filterRules);

  // Group by workspace prefix
  const groups = new Map<string, number>();
  for (const w of wallets) {
    const prefix = w.label?.includes(' · ')
      ? w.label.split(' · ')[0].trim()
      : 'Personal';
    groups.set(prefix, (groups.get(prefix) ?? 0) + 1);
  }

  if (groups.size === 0) {
    groups.set('Personal', 0);
  }

  const result = new Map<string, WorkspaceInfo>();
  for (const [label, count] of groups) {
    const slug = slugify(label);
    result.set(slug, {
      slug,
      label,
      walletCount: count,
      isMuted: muted.has(slug),
      isActive: active === slug,
    });
  }
  return result;
}

// ── Authorisation guard ───────────────────────────────────────────────────────

/**
 * Resolves a user from a Telegram chat ID.
 * Returns null when no linked account is found or the account has no wallets
 * (i.e. lacks payments:read access).
 */
export async function resolveUserFromChatId(
  telegramChatId: string,
): Promise<{ userId: string; filterRules: unknown; wallets: Array<{ id: string; label: string | null; publicKey: string }> } | null> {
  // Find preference rows whose decrypted chatId matches.
  // Because chatIds are encrypted we load all and decrypt — acceptable for
  // the small user counts this feature targets.  A production optimisation
  // would add a deterministic HMAC index column.
  const prefs = await (prisma as any).notificationPreference.findMany({
    where: { telegramEnabled: true, telegramChatId: { not: null } },
    select: { userId: true, telegramChatId: true, filterRules: true },
  });

  const pref = prefs.find(
    (p: any) => decryptPersonalField(p.telegramChatId) === telegramChatId,
  );
  if (!pref) return null;

  const wallets = await prisma.wallet.findMany({
    where: { userId: pref.userId },
    select: { id: true, label: true, publicKey: true },
  });

  // Enforce payments:read — user must own at least one wallet.
  if (wallets.length === 0) return null;

  return { userId: pref.userId, filterRules: pref.filterRules, wallets };
}

// ── Commands ──────────────────────────────────────────────────────────────────

/**
 * /workspaces — list linked workspaces with muted/active status.
 */
export async function handleWorkspacesCommand(telegramChatId: string): Promise<CommandResult> {
  const user = await resolveUserFromChatId(telegramChatId);
  if (!user) {
    return {
      ok: false,
      replyText:
        '⚠️ No Stellar Alerts account is linked to this chat. Use /start to connect your account.',
    };
  }

  const workspaces = buildWorkspacesFromWallets(user.wallets, user.filterRules);
  if (workspaces.size === 0) {
    return { ok: true, replyText: '📭 You have no workspaces configured yet.' };
  }

  const lines = Array.from(workspaces.values()).map((ws) => {
    const badge = ws.isActive ? '▶' : ' ';
    const mute = ws.isMuted ? ' 🔇 muted' : ' 🔔 active';
    return `${badge} *${ws.label}* (\`${ws.slug}\`) — ${ws.walletCount} wallet(s)${mute}`;
  });

  return {
    ok: true,
    replyText: [
      '🗂 *Your Workspaces*',
      '',
      ...lines,
      '',
      'Use `/switch <slug>` to change your active workspace.',
      'Use `/mute <slug>` or `/unmute <slug>` to control alerts.',
    ].join('\n'),
  };
}

/**
 * /switch <slug> — set the active workspace for this Telegram context.
 */
export async function handleSwitchCommand(
  telegramChatId: string,
  slug: string,
): Promise<CommandResult> {
  if (!slug) {
    return { ok: false, replyText: 'Usage: `/switch <workspace-slug>`' };
  }

  const user = await resolveUserFromChatId(telegramChatId);
  if (!user) {
    return {
      ok: false,
      replyText: '⚠️ No linked account found. Use /start to connect.',
    };
  }

  const workspaces = buildWorkspacesFromWallets(user.wallets, user.filterRules);
  if (!workspaces.has(slug)) {
    const available = Array.from(workspaces.keys()).join(', ');
    return {
      ok: false,
      replyText: `❌ Unknown workspace \`${slug}\`. Available: ${available}`,
    };
  }

  const existing = (user.filterRules as Record<string, unknown>) ?? {};
  const updated = { ...existing, activeWorkspace: slug };

  await (prisma as any).notificationPreference.updateMany({
    where: { userId: user.userId },
    data: { filterRules: updated },
  });

  const ws = workspaces.get(slug)!;
  return {
    ok: true,
    replyText: `✅ Switched to workspace *${ws.label}*. Alerts for this workspace are now highlighted.`,
  };
}

/**
 * /mute <slug> — silence alerts from a specific workspace.
 */
export async function handleMuteCommand(
  telegramChatId: string,
  slug: string,
): Promise<CommandResult> {
  if (!slug) {
    return { ok: false, replyText: 'Usage: `/mute <workspace-slug>`' };
  }

  const user = await resolveUserFromChatId(telegramChatId);
  if (!user) {
    return { ok: false, replyText: '⚠️ No linked account found. Use /start to connect.' };
  }

  const workspaces = buildWorkspacesFromWallets(user.wallets, user.filterRules);
  if (!workspaces.has(slug)) {
    return { ok: false, replyText: `❌ Unknown workspace \`${slug}\`. Run /workspaces to see available.` };
  }

  const existing = (user.filterRules as Record<string, unknown>) ?? {};
  const muted = readMutedWorkspaces(user.filterRules);
  if (!muted.includes(slug)) muted.push(slug);
  const updated = { ...existing, mutedWorkspaces: muted };

  await (prisma as any).notificationPreference.updateMany({
    where: { userId: user.userId },
    data: { filterRules: updated },
  });

  const ws = workspaces.get(slug)!;
  return {
    ok: true,
    replyText: `🔇 Alerts from *${ws.label}* are now muted. Use \`/unmute ${slug}\` to re-enable.`,
  };
}

/**
 * /unmute <slug> — re-enable alerts for a previously muted workspace.
 */
export async function handleUnmuteCommand(
  telegramChatId: string,
  slug: string,
): Promise<CommandResult> {
  if (!slug) {
    return { ok: false, replyText: 'Usage: `/unmute <workspace-slug>`' };
  }

  const user = await resolveUserFromChatId(telegramChatId);
  if (!user) {
    return { ok: false, replyText: '⚠️ No linked account found. Use /start to connect.' };
  }

  const existing = (user.filterRules as Record<string, unknown>) ?? {};
  const muted = readMutedWorkspaces(user.filterRules).filter((s) => s !== slug);
  const updated = { ...existing, mutedWorkspaces: muted };

  await (prisma as any).notificationPreference.updateMany({
    where: { userId: user.userId },
    data: { filterRules: updated },
  });

  return {
    ok: true,
    replyText: `🔔 Alerts from workspace \`${slug}\` have been re-enabled.`,
  };
}

// ── Outgoing message formatting ───────────────────────────────────────────────

/**
 * Prepends a workspace name badge to an outgoing Telegram alert message.
 *
 * Usage in the payment-alert dispatcher:
 *   const text = formatAlertWithWorkspaceBadge('Personal', originalMessage);
 *   // → "[Personal] +100.00 XLM received from GABC…"
 *
 * When the workspace is muted this returns null — callers should skip sending.
 */
export function formatAlertWithWorkspaceBadge(
  workspaceLabel: string,
  message: string,
  isMuted: boolean = false,
): string | null {
  if (isMuted) return null;
  const badge = `[${workspaceLabel}]`;
  return `${badge} ${message}`;
}

/**
 * Determines whether a Telegram alert should be sent for a given wallet,
 * honouring the user's per-workspace mute flags.
 *
 * @param walletLabel  - The wallet's label (e.g. "Personal · GABC…")
 * @param filterRules  - The user's NotificationPreference.filterRules JSON
 * @returns { send: boolean; badge: string } — whether to send and the badge text
 */
export function shouldSendAlertForWallet(
  walletLabel: string | null,
  filterRules: unknown,
): { send: boolean; workspaceLabel: string } {
  const workspaceLabel = walletLabel?.includes(' · ')
    ? walletLabel.split(' · ')[0].trim()
    : 'Personal';

  const slug = slugify(workspaceLabel);
  const muted = new Set(readMutedWorkspaces(filterRules));

  return { send: !muted.has(slug), workspaceLabel };
}

// ── Command router ────────────────────────────────────────────────────────────

/**
 * Top-level dispatcher: parses a raw Telegram message text and routes to the
 * appropriate command handler.  Returns null for non-command messages.
 */
export async function routeTelegramCommand(
  chatId: string,
  text: string,
): Promise<CommandResult | null> {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;

  const [cmd, ...args] = trimmed.split(/\s+/);
  const slug = args[0] ?? '';

  switch (cmd.toLowerCase()) {
    case '/workspaces':
      return handleWorkspacesCommand(chatId);
    case '/switch':
      return handleSwitchCommand(chatId, slug);
    case '/mute':
      return handleMuteCommand(chatId, slug);
    case '/unmute':
      return handleUnmuteCommand(chatId, slug);
    default:
      return null; // unknown command — not our concern
  }
}
