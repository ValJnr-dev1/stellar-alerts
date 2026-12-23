import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  slugify,
  formatAlertWithWorkspaceBadge,
  shouldSendAlertForWallet,
  handleWorkspacesCommand,
  handleSwitchCommand,
  handleMuteCommand,
  handleUnmuteCommand,
  routeTelegramCommand,
} from '../telegram-workspace-commands';

// ── Prisma mock ────────────────────────────────────────────────────────────

vi.mock('../../../lib/prisma', () => ({
  prisma: {
    wallet: {
      findMany: vi.fn(),
    },
    notificationPreference: {
      findMany: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  },
}));

// Mock privacy utility so we can test with plain chatIds
vi.mock('../../../utils/privacy', () => ({
  decryptPersonalField: vi.fn((v: string | null) => v ?? null),
  encryptPersonalField: vi.fn((v: string) => v),
}));

// ── Helpers ────────────────────────────────────────────────────────────────

function makePrefs(chatId: string, filterRules: unknown = null) {
  return [{ userId: 'usr-1', telegramChatId: chatId, filterRules }];
}

function makeWallets(labels: string[]) {
  return labels.map((label, i) => ({
    id: `wlt-${i}`,
    label,
    publicKey: `GABC${i}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`,
  }));
}

// ── slugify ────────────────────────────────────────────────────────────────

describe('slugify()', () => {
  it('lowercases and hyphenates spaces', () => {
    expect(slugify('Acme Store')).toBe('acme-store');
  });

  it('strips leading/trailing hyphens', () => {
    expect(slugify('  My DAO  ')).toBe('my-dao');
  });

  it('collapses multiple non-alphanumeric chars into one hyphen', () => {
    expect(slugify('Alpha & Beta!!!')).toBe('alpha-beta');
  });

  it('handles single-word labels', () => {
    expect(slugify('Personal')).toBe('personal');
  });
});

// ── formatAlertWithWorkspaceBadge ──────────────────────────────────────────

describe('formatAlertWithWorkspaceBadge()', () => {
  it('prepends workspace badge to message', () => {
    const result = formatAlertWithWorkspaceBadge('Personal', '+100 XLM received');
    expect(result).toBe('[Personal] +100 XLM received');
  });

  it('returns null when workspace is muted', () => {
    expect(formatAlertWithWorkspaceBadge('Acme', 'msg', true)).toBeNull();
  });

  it('returns message with badge when not muted', () => {
    expect(formatAlertWithWorkspaceBadge('Acme', 'msg', false)).toBe('[Acme] msg');
  });
});

// ── shouldSendAlertForWallet ───────────────────────────────────────────────

describe('shouldSendAlertForWallet()', () => {
  it('sends for a wallet with no muted workspaces', () => {
    const { send, workspaceLabel } = shouldSendAlertForWallet('Personal · GABC', null);
    expect(send).toBe(true);
    expect(workspaceLabel).toBe('Personal');
  });

  it('suppresses for a wallet whose workspace is muted', () => {
    const filterRules = { mutedWorkspaces: ['personal'] };
    const { send } = shouldSendAlertForWallet('Personal · GABC', filterRules);
    expect(send).toBe(false);
  });

  it('defaults to Personal when wallet has no label', () => {
    const { workspaceLabel } = shouldSendAlertForWallet(null, null);
    expect(workspaceLabel).toBe('Personal');
  });

  it('extracts prefix from label with separator', () => {
    const { workspaceLabel } = shouldSendAlertForWallet('Acme Store · GXYZ', null);
    expect(workspaceLabel).toBe('Acme Store');
  });
});

// ── /workspaces command ────────────────────────────────────────────────────

describe('handleWorkspacesCommand()', () => {
  const { prisma } = require('../../../lib/prisma');

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns error when no linked account exists', async () => {
    prisma.notificationPreference.findMany.mockResolvedValue([]);
    const result = await handleWorkspacesCommand('999');
    expect(result.ok).toBe(false);
    expect(result.replyText).toContain('No Stellar Alerts account');
  });

  it('returns workspace list when user has wallets', async () => {
    prisma.notificationPreference.findMany.mockResolvedValue(makePrefs('chat-1'));
    prisma.wallet.findMany.mockResolvedValue(makeWallets(['Personal · GABC0']));

    const result = await handleWorkspacesCommand('chat-1');
    expect(result.ok).toBe(true);
    expect(result.replyText).toContain('Personal');
    expect(result.replyText).toContain('/switch');
  });

  it('returns error when user has no wallets (no payments:read)', async () => {
    prisma.notificationPreference.findMany.mockResolvedValue(makePrefs('chat-2'));
    prisma.wallet.findMany.mockResolvedValue([]);

    const result = await handleWorkspacesCommand('chat-2');
    expect(result.ok).toBe(false);
  });
});

// ── /mute command ──────────────────────────────────────────────────────────

describe('handleMuteCommand()', () => {
  const { prisma } = require('../../../lib/prisma');

  beforeEach(() => vi.clearAllMocks());

  it('mutes a valid workspace slug', async () => {
    prisma.notificationPreference.findMany.mockResolvedValue(makePrefs('chat-3'));
    prisma.wallet.findMany.mockResolvedValue(makeWallets(['Personal · GABC0']));

    const result = await handleMuteCommand('chat-3', 'personal');
    expect(result.ok).toBe(true);
    expect(result.replyText).toContain('muted');
    expect(prisma.notificationPreference.updateMany).toHaveBeenCalledOnce();
  });

  it('rejects an unknown workspace slug', async () => {
    prisma.notificationPreference.findMany.mockResolvedValue(makePrefs('chat-4'));
    prisma.wallet.findMany.mockResolvedValue(makeWallets(['Personal · GABC0']));

    const result = await handleMuteCommand('chat-4', 'nonexistent');
    expect(result.ok).toBe(false);
    expect(result.replyText).toContain('Unknown workspace');
  });

  it('returns error when no slug provided', async () => {
    prisma.notificationPreference.findMany.mockResolvedValue(makePrefs('chat-5'));
    prisma.wallet.findMany.mockResolvedValue(makeWallets(['Personal · GABC0']));

    const result = await handleMuteCommand('chat-5', '');
    expect(result.ok).toBe(false);
    expect(result.replyText).toContain('Usage');
  });
});

// ── /switch command ────────────────────────────────────────────────────────

describe('handleSwitchCommand()', () => {
  const { prisma } = require('../../../lib/prisma');

  beforeEach(() => vi.clearAllMocks());

  it('switches to a valid workspace', async () => {
    prisma.notificationPreference.findMany.mockResolvedValue(makePrefs('chat-6'));
    prisma.wallet.findMany.mockResolvedValue(makeWallets(['Personal · GABC0', 'Acme · GABC1']));

    const result = await handleSwitchCommand('chat-6', 'acme');
    expect(result.ok).toBe(true);
    expect(result.replyText).toContain('Acme');
    expect(prisma.notificationPreference.updateMany).toHaveBeenCalledOnce();
  });

  it('rejects an unknown slug', async () => {
    prisma.notificationPreference.findMany.mockResolvedValue(makePrefs('chat-7'));
    prisma.wallet.findMany.mockResolvedValue(makeWallets(['Personal · GABC0']));

    const result = await handleSwitchCommand('chat-7', 'unknown-slug');
    expect(result.ok).toBe(false);
    expect(result.replyText).toContain('Unknown workspace');
  });
});

// ── routeTelegramCommand ───────────────────────────────────────────────────

describe('routeTelegramCommand()', () => {
  const { prisma } = require('../../../lib/prisma');

  beforeEach(() => vi.clearAllMocks());

  it('returns null for non-command messages', async () => {
    const result = await routeTelegramCommand('chat-x', 'hello world');
    expect(result).toBeNull();
  });

  it('routes /workspaces correctly', async () => {
    prisma.notificationPreference.findMany.mockResolvedValue([]);
    const result = await routeTelegramCommand('chat-x', '/workspaces');
    expect(result).not.toBeNull();
    expect(result!.ok).toBe(false); // no linked account
  });

  it('routes /mute with slug argument', async () => {
    prisma.notificationPreference.findMany.mockResolvedValue([]);
    const result = await routeTelegramCommand('chat-x', '/mute personal');
    expect(result).not.toBeNull();
  });

  it('returns null for unknown commands', async () => {
    const result = await routeTelegramCommand('chat-x', '/unknowncmd foo');
    expect(result).toBeNull();
  });
});
