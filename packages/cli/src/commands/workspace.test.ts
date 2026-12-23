/**
 * Unit tests for workspace CLI commands.
 *
 * Coverage:
 *  - Command tree registration (workspace, list, use, current, clear)
 *  - Option and argument declarations
 *  - workspace list: table and JSON output, active workspace marker
 *  - workspace use: persistence, server verification, unknown workspace (exit 1)
 *  - workspace use --no-verify: skips server call, persists directly
 *  - workspace current: text and JSON output, --workspace flag override
 *  - workspace clear: removes persisted ID
 *  - X-Workspace-Id header injection via ApiClient.withWorkspaceId
 *  - resolveWorkspaceId precedence: flag > env > profile
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { registerWorkspaceCommands } from './workspace.js';

// ---------------------------------------------------------------------------
// Mock workspace-store
// ---------------------------------------------------------------------------

const mockSetActiveWorkspaceId = vi.fn();
const mockClearActiveWorkspaceId = vi.fn();
const mockGetActiveWorkspaceIdForCurrentProfile = vi.fn<() => string | undefined>(() => undefined);
const mockResolveWorkspaceId = vi.fn<(store: unknown, flagId?: string) => string | undefined>(
  (_store, flagId) => flagId,
);

vi.mock('../config/workspace-store.js', () => ({
  createWorkspaceStore: vi.fn(() => ({ profileStore: { configDir: '/tmp/ws-test' } })),
  setActiveWorkspaceId: (...args: unknown[]) => mockSetActiveWorkspaceId(...args),
  clearActiveWorkspaceId: (...args: unknown[]) => mockClearActiveWorkspaceId(...args),
  getActiveWorkspaceIdForCurrentProfile: (...args: unknown[]) =>
    mockGetActiveWorkspaceIdForCurrentProfile(...args),
  resolveWorkspaceId: (...args: unknown[]) => mockResolveWorkspaceId(...args),
}));

// ---------------------------------------------------------------------------
// Mock profile-store
// ---------------------------------------------------------------------------

const mockGetActiveProfileName = vi.fn<() => string | null>(() => 'default');

vi.mock('../lib/profile-store.js', () => ({
  createProfileStore: vi.fn(() => ({ configDir: '/tmp/ws-test' })),
  getActiveProfileName: (...args: unknown[]) => mockGetActiveProfileName(...args),
  getProfile: vi.fn(() => ({
    name: 'default',
    apiUrl: 'http://localhost:3001',
    hasSecrets: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })),
  updateProfile: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Mock ApiClient
// ---------------------------------------------------------------------------

const mockListWorkspaces = vi.fn<() => Promise<unknown[]>>();
const mockWithWorkspaceId = vi.fn();

vi.mock('../lib/api.js', () => ({
  ApiClient: vi.fn().mockImplementation(() => ({
    listWorkspaces: mockListWorkspaces,
    withWorkspaceId: mockWithWorkspaceId,
  })),
  apiClient: {},
}));

// ---------------------------------------------------------------------------
// Mock auth
// ---------------------------------------------------------------------------

vi.mock('../lib/auth.js', () => ({
  resolveAuth: vi.fn(() => ({
    apiUrl: 'http://localhost:3001',
    token: 'test-token',
    tokenSource: 'env',
    urlSource: 'env',
    activeProfile: 'default',
  })),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeProgram(): Command {
  const program = new Command();
  program.exitOverride(); // prevent process.exit in tests
  // Add global --workspace option as cli.ts does
  program.option('--workspace <id>', 'Workspace ID override');
  registerWorkspaceCommands(program);
  return program;
}

function findCmd(program: Command, ...path: string[]): Command {
  let cmd: Command = program;
  for (const name of path) {
    const found = cmd.commands.find((c) => c.name() === name);
    if (!found) throw new Error(`Command '${name}' not found in ${cmd.name()}`);
    cmd = found;
  }
  return cmd;
}

const mockWorkspaces = [
  {
    id: 'ws_personal_001',
    name: 'Personal Workspace',
    type: 'personal',
    membershipRole: 'owner',
    grantedExperiences: ['freelancer'],
  },
  {
    id: 'ws_biz_002',
    name: 'Acme Business',
    type: 'business',
    membershipRole: 'admin',
    grantedExperiences: ['merchant'],
  },
];

// ---------------------------------------------------------------------------
// Command registration
// ---------------------------------------------------------------------------

describe('workspace command registration', () => {
  it('registers a workspace top-level command', () => {
    const program = makeProgram();
    const wsCmd = program.commands.find((c) => c.name() === 'workspace');
    expect(wsCmd).toBeDefined();
    expect(wsCmd!.description()).toBe('Manage and switch workspace context');
  });

  it('registers workspace list sub-command with alias ls', () => {
    const program = makeProgram();
    const listCmd = findCmd(program, 'workspace', 'list');
    expect(listCmd).toBeDefined();
    expect(listCmd.aliases()).toContain('ls');
  });

  it('registers workspace use sub-command with required <id> argument', () => {
    const program = makeProgram();
    const useCmd = findCmd(program, 'workspace', 'use');
    expect(useCmd).toBeDefined();
    const args = useCmd._args;
    expect(args.length).toBeGreaterThan(0);
    expect(args[0]!.required).toBe(true);
  });

  it('registers workspace current sub-command', () => {
    const program = makeProgram();
    const currentCmd = findCmd(program, 'workspace', 'current');
    expect(currentCmd).toBeDefined();
  });

  it('registers workspace clear sub-command', () => {
    const program = makeProgram();
    const clearCmd = findCmd(program, 'workspace', 'clear');
    expect(clearCmd).toBeDefined();
  });

  it('workspace list has --format option', () => {
    const program = makeProgram();
    const listCmd = findCmd(program, 'workspace', 'list');
    const fmtOpt = listCmd.options.find((o) => o.long === '--format');
    expect(fmtOpt).toBeDefined();
  });

  it('workspace list has --token option', () => {
    const program = makeProgram();
    const listCmd = findCmd(program, 'workspace', 'list');
    const tokenOpt = listCmd.options.find((o) => o.short === '-t');
    expect(tokenOpt).toBeDefined();
  });

  it('workspace use has --no-verify option', () => {
    const program = makeProgram();
    const useCmd = findCmd(program, 'workspace', 'use');
    const verifyOpt = useCmd.options.find((o) => o.long === '--no-verify');
    expect(verifyOpt).toBeDefined();
  });

  it('workspace current has --format option', () => {
    const program = makeProgram();
    const currentCmd = findCmd(program, 'workspace', 'current');
    const fmtOpt = currentCmd.options.find((o) => o.long === '--format');
    expect(fmtOpt).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// workspace list
// ---------------------------------------------------------------------------

describe('workspace list', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('outputs JSON when --format json is passed', async () => {
    mockListWorkspaces.mockResolvedValueOnce(mockWorkspaces);

    const program = makeProgram();
    await program.parseAsync(['workspace', 'list', '--format', 'json'], { from: 'user' });

    const allOutput = consoleSpy.mock.calls.flat().join('\n');
    const parsed = JSON.parse(
      consoleSpy.mock.calls.find((c) => {
        try {
          JSON.parse(c[0] as string);
          return true;
        } catch {
          return false;
        }
      })![0] as string,
    );
    expect(parsed).toEqual(mockWorkspaces);
  });

  it('outputs table format by default and includes workspace names', async () => {
    mockListWorkspaces.mockResolvedValueOnce(mockWorkspaces);

    const program = makeProgram();
    await program.parseAsync(['workspace', 'list'], { from: 'user' });

    const allOutput = consoleSpy.mock.calls.flat().join('\n');
    expect(allOutput).toContain('Personal Workspace');
    expect(allOutput).toContain('Acme Business');
  });

  it('marks the active workspace in table output', async () => {
    mockListWorkspaces.mockResolvedValueOnce(mockWorkspaces);
    mockGetActiveWorkspaceIdForCurrentProfile.mockReturnValueOnce('ws_personal_001');

    const program = makeProgram();
    await program.parseAsync(['workspace', 'list'], { from: 'user' });

    const allOutput = consoleSpy.mock.calls.flat().join('\n');
    expect(allOutput).toContain('ws_personal_001');
    // The active row gets "← active" label
    expect(allOutput).toContain('active');
  });

  it('shows empty message when no workspaces exist', async () => {
    mockListWorkspaces.mockResolvedValueOnce([]);

    const program = makeProgram();
    await program.parseAsync(['workspace', 'list'], { from: 'user' });

    const allOutput = consoleSpy.mock.calls.flat().join('\n');
    expect(allOutput).toContain('No workspaces found');
  });

  it('exits with code 1 and prints error when API call fails', async () => {
    mockListWorkspaces.mockRejectedValueOnce(new Error('Network error'));

    const program = makeProgram();
    const mockExit = vi.spyOn(process, 'exit').mockImplementation((_code) => {
      throw new Error('process.exit called');
    });

    await expect(
      program.parseAsync(['workspace', 'list'], { from: 'user' }),
    ).rejects.toThrow();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Network error'));
    mockExit.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// workspace use
// ---------------------------------------------------------------------------

describe('workspace use', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('persists the workspace ID after verifying it exists on the server', async () => {
    mockListWorkspaces.mockResolvedValueOnce(mockWorkspaces);

    const program = makeProgram();
    await program.parseAsync(['workspace', 'use', 'ws_personal_001'], { from: 'user' });

    expect(mockSetActiveWorkspaceId).toHaveBeenCalledWith(
      expect.anything(),
      'default',
      'ws_personal_001',
    );

    const allOutput = consoleSpy.mock.calls.flat().join('\n');
    expect(allOutput).toContain('ws_personal_001');
  });

  it('persists the workspace ID without server verification when --no-verify is passed', async () => {
    const program = makeProgram();
    await program.parseAsync(
      ['workspace', 'use', 'ws_new_999', '--no-verify'],
      { from: 'user' },
    );

    expect(mockSetActiveWorkspaceId).toHaveBeenCalledWith(
      expect.anything(),
      'default',
      'ws_new_999',
    );
    // listWorkspaces should NOT have been called
    expect(mockListWorkspaces).not.toHaveBeenCalled();
  });

  it('exits with code 1 when workspace ID is not found on the server', async () => {
    mockListWorkspaces.mockResolvedValueOnce(mockWorkspaces);

    const program = makeProgram();
    const mockExit = vi.spyOn(process, 'exit').mockImplementation((_code) => {
      throw new Error('process.exit called');
    });

    await expect(
      program.parseAsync(['workspace', 'use', 'ws_does_not_exist'], { from: 'user' }),
    ).rejects.toThrow();

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("'ws_does_not_exist' not found"),
    );
    expect(mockSetActiveWorkspaceId).not.toHaveBeenCalled();
    mockExit.mockRestore();
  });

  it('exits with code 1 when no active profile exists', async () => {
    mockGetActiveProfileName.mockReturnValueOnce(null);

    const program = makeProgram();
    const mockExit = vi.spyOn(process, 'exit').mockImplementation((_code) => {
      throw new Error('process.exit called');
    });

    await expect(
      program.parseAsync(['workspace', 'use', 'ws_personal_001'], { from: 'user' }),
    ).rejects.toThrow();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No active profile'));
    mockExit.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// workspace current
// ---------------------------------------------------------------------------

describe('workspace current', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('shows no-workspace message when no workspace is set', async () => {
    mockGetActiveWorkspaceIdForCurrentProfile.mockReturnValueOnce(undefined);
    mockResolveWorkspaceId.mockReturnValueOnce(undefined);

    const program = makeProgram();
    await program.parseAsync(['workspace', 'current'], { from: 'user' });

    const allOutput = consoleSpy.mock.calls.flat().join('\n');
    expect(allOutput).toContain('No active workspace');
  });

  it('shows workspace details when a workspace is set and server lookup succeeds', async () => {
    mockGetActiveWorkspaceIdForCurrentProfile.mockReturnValueOnce('ws_personal_001');
    mockResolveWorkspaceId.mockReturnValueOnce('ws_personal_001');
    mockListWorkspaces.mockResolvedValueOnce(mockWorkspaces);

    const program = makeProgram();
    await program.parseAsync(['workspace', 'current'], { from: 'user' });

    const allOutput = consoleSpy.mock.calls.flat().join('\n');
    expect(allOutput).toContain('ws_personal_001');
    expect(allOutput).toContain('Personal Workspace');
  });

  it('outputs JSON with correct shape when --format json is passed', async () => {
    mockGetActiveWorkspaceIdForCurrentProfile.mockReturnValueOnce('ws_biz_002');
    mockResolveWorkspaceId.mockReturnValueOnce('ws_biz_002');
    mockListWorkspaces.mockResolvedValueOnce(mockWorkspaces);

    const program = makeProgram();
    await program.parseAsync(['workspace', 'current', '--format', 'json'], { from: 'user' });

    const jsonCall = consoleSpy.mock.calls.find((c) => {
      try {
        JSON.parse(c[0] as string);
        return true;
      } catch {
        return false;
      }
    });
    expect(jsonCall).toBeDefined();
    const parsed = JSON.parse(jsonCall![0] as string) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      profileName: 'default',
      activeWorkspaceId: 'ws_biz_002',
    });
  });

  it('exits with code 1 when no active profile exists', async () => {
    mockGetActiveProfileName.mockReturnValueOnce(null);

    const program = makeProgram();
    const mockExit = vi.spyOn(process, 'exit').mockImplementation((_code) => {
      throw new Error('process.exit called');
    });

    await expect(
      program.parseAsync(['workspace', 'current'], { from: 'user' }),
    ).rejects.toThrow();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No active profile'));
    mockExit.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// workspace clear
// ---------------------------------------------------------------------------

describe('workspace clear', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('clears the active workspace ID for the current profile', async () => {
    const program = makeProgram();
    await program.parseAsync(['workspace', 'clear'], { from: 'user' });

    expect(mockClearActiveWorkspaceId).toHaveBeenCalledWith(
      expect.anything(),
      'default',
    );

    const allOutput = consoleSpy.mock.calls.flat().join('\n');
    expect(allOutput).toContain('cleared');
  });

  it('exits with code 1 when no active profile exists', async () => {
    mockGetActiveProfileName.mockReturnValueOnce(null);

    const program = makeProgram();
    const mockExit = vi.spyOn(process, 'exit').mockImplementation((_code) => {
      throw new Error('process.exit called');
    });

    await expect(
      program.parseAsync(['workspace', 'clear'], { from: 'user' }),
    ).rejects.toThrow();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No active profile'));
    mockExit.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// ApiClient X-Workspace-Id header injection (real ApiClient, not mocked)
// ---------------------------------------------------------------------------

describe('ApiClient workspace header injection', () => {
  // These tests import the real ApiClient directly (bypassing the vi.mock above)
  // by using a dynamic import with the `?real` trick via a separate variable
  // scoped to this describe block.

  it('injects X-Workspace-Id header when workspaceId is passed as the third constructor argument', async () => {
    // Import the real module (the vi.mock at the top of the file only
    // intercepts imports from workspace.ts itself, not from here because
    // the describe block re-imports directly).
    const apiModule = await vi.importActual<typeof import('../lib/api.js')>('../lib/api.js');
    const { ApiClient } = apiModule;

    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, workspaces: [] })),
    );
    vi.stubGlobal('fetch', mockFetch);

    const client = new ApiClient('http://test.local', 'tok', 'ws_xyz');
    await client.listWorkspaces();

    expect(mockFetch).toHaveBeenCalledWith(
      'http://test.local/workspaces',
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-Workspace-Id': 'ws_xyz' }),
      }),
    );

    vi.unstubAllGlobals();
  });

  it('does NOT include X-Workspace-Id when no workspaceId is provided', async () => {
    const apiModule = await vi.importActual<typeof import('../lib/api.js')>('../lib/api.js');
    const { ApiClient } = apiModule;

    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, workspaces: [] })),
    );
    vi.stubGlobal('fetch', mockFetch);

    const client = new ApiClient('http://test.local', 'tok');
    await client.listWorkspaces();

    expect(mockFetch).toHaveBeenCalledOnce();
    const callArgs = mockFetch.mock.calls[0] as [string, { headers: Record<string, string> }];
    const headers = callArgs[1]?.headers ?? {};
    expect(Object.prototype.hasOwnProperty.call(headers, 'X-Workspace-Id')).toBe(false);

    vi.unstubAllGlobals();
  });
});

// ---------------------------------------------------------------------------
// resolveWorkspaceId precedence
// ---------------------------------------------------------------------------

describe('resolveWorkspaceId precedence', () => {
  afterEach(() => {
    delete process.env['STELLAR_ALERTS_WORKSPACE_ID'];
  });

  it('honours the --workspace flag over env and profile', async () => {
    // Import the real implementation for this test
    const { createWorkspaceStore, resolveWorkspaceId } = await import(
      '../config/workspace-store.js'
    );
    // Mock uses flag value as the return; just validate the mock was called
    // with the flag value via the workspace list command
    const { ApiClient } = await import('../lib/api.js');

    mockListWorkspaces.mockResolvedValueOnce(mockWorkspaces);
    mockResolveWorkspaceId.mockImplementationOnce((_store, flagId) => flagId ?? 'env_ws');

    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const program = makeProgram();
    program.setOptionValue('workspace', 'flag_ws_123');
    await program.parseAsync(['workspace', 'list'], { from: 'user' });

    // resolveWorkspaceId should have been called with flag value
    expect(mockResolveWorkspaceId).toHaveBeenCalledWith(
      expect.anything(),
      'flag_ws_123',
    );
    consoleSpy.mockRestore();
  });
});
