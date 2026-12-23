/**
 * Workspace commands for the Stellar Alerts CLI.
 *
 * Command tree:
 *   workspace list              – list workspaces accessible to the authenticated user
 *   workspace use <id>          – set the active workspace for the current profile
 *   workspace current           – show the active workspace for the current profile
 *
 * The global `--workspace <id>` flag (registered in cli.ts) overrides the persisted
 * workspace for a single invocation without changing the stored value.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { ApiClient } from '../lib/api.js';
import { resolveAuth } from '../lib/auth.js';
import {
  createWorkspaceStore,
  setActiveWorkspaceId,
  clearActiveWorkspaceId,
  resolveWorkspaceId,
  getActiveWorkspaceIdForCurrentProfile,
} from '../config/workspace-store.js';
import {
  createProfileStore,
  getActiveProfileName,
  getProfile,
} from '../lib/profile-store.js';

// ---------------------------------------------------------------------------
// Workspace DTO (matches the API response from GET /workspaces)
// ---------------------------------------------------------------------------

interface WorkspaceDTO {
  id: string;
  name: string;
  type: string;
  membershipRole: string;
  grantedExperiences: string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatExperiences(experiences: string[]): string {
  if (experiences.length === 0) return chalk.gray('—');
  return experiences.map((e) => chalk.cyan(e)).join(', ');
}

function padEnd(str: string, length: number): string {
  const plain = str.replace(/\u001b\[[0-9;]*m/g, ''); // strip ANSI codes for width calc
  return str + ' '.repeat(Math.max(0, length - plain.length));
}

function printWorkspaceTable(workspaces: WorkspaceDTO[], activeId: string | undefined): void {
  const headers = ['ID', 'Name', 'Type', 'Role', 'Experiences'];
  const rows = workspaces.map((ws) => ({
    id: ws.id,
    name: ws.name,
    type: ws.type,
    role: ws.membershipRole,
    experiences: ws.grantedExperiences.join(', ') || '—',
    active: ws.id === activeId,
  }));

  // Column widths
  const colWidths = [
    Math.max(headers[0]!.length, ...rows.map((r) => r.id.length)),
    Math.max(headers[1]!.length, ...rows.map((r) => r.name.length)),
    Math.max(headers[2]!.length, ...rows.map((r) => r.type.length)),
    Math.max(headers[3]!.length, ...rows.map((r) => r.role.length)),
    Math.max(headers[4]!.length, ...rows.map((r) => r.experiences.length)),
  ];

  const separator = colWidths.map((w) => '─'.repeat(w + 2)).join('┼');
  const header =
    colWidths
      .map((w, i) => ` ${chalk.bold(headers[i]!.padEnd(w))} `)
      .join('│');

  console.log(`\n┌${colWidths.map((w) => '─'.repeat(w + 2)).join('┬')}┐`);
  console.log(`│${header}│`);
  console.log(`├${separator}┤`);

  for (const row of rows) {
    const marker = row.active ? chalk.green(' ●') : '  ';
    const idCell = row.active ? chalk.green(row.id.padEnd(colWidths[0]!)) : row.id.padEnd(colWidths[0]!);
    const cols = [
      ` ${idCell} `,
      ` ${row.name.padEnd(colWidths[1]!)} `,
      ` ${row.type.padEnd(colWidths[2]!)} `,
      ` ${row.role.padEnd(colWidths[3]!)} `,
      ` ${row.experiences.padEnd(colWidths[4]!)} `,
    ].join('│');
    console.log(`│${cols}│${row.active ? chalk.green(' ← active') : ''}`);
  }

  console.log(`└${colWidths.map((w) => '─'.repeat(w + 2)).join('┴')}┘\n`);
}

// ---------------------------------------------------------------------------
// Command registration
// ---------------------------------------------------------------------------

export function registerWorkspaceCommands(program: Command): void {
  const wsCmd = program
    .command('workspace')
    .description('Manage and switch workspace context');

  // ── workspace list ────────────────────────────────────────────────────────

  wsCmd
    .command('list')
    .alias('ls')
    .description('List workspaces accessible to the authenticated user')
    .option('--format <fmt>', 'Output format: table (default) or json', 'table')
    .option('-t, --token <token>', 'API authentication token (overrides profile)')
    .action(async (options: { format: string; token?: string }) => {
      try {
        const auth = resolveAuth(options.token, program.opts().apiUrl);
        const wsStore = createWorkspaceStore();

        // Resolve workspace ID: flag > env > profile (applies to the API call itself)
        const workspaceId = resolveWorkspaceId(wsStore, program.opts().workspace as string | undefined);
        const client = new ApiClient(auth.apiUrl, auth.token, workspaceId);

        const workspaces = await client.listWorkspaces();

        if (workspaces.length === 0) {
          console.log(chalk.yellow('📭 No workspaces found.'));
          return;
        }

        const activeId = getActiveWorkspaceIdForCurrentProfile(wsStore);

        if (options.format === 'json') {
          console.log(JSON.stringify(workspaces, null, 2));
          return;
        }

        console.log(chalk.blue(`\n🏢 Workspaces (${workspaces.length})`));
        printWorkspaceTable(workspaces as WorkspaceDTO[], activeId);

        if (activeId) {
          console.log(chalk.gray(`Active workspace: ${activeId}`));
        } else {
          console.log(chalk.gray('No workspace selected. Run `workspace use <id>` to select one.'));
        }
      } catch (error) {
        console.error(chalk.red(`❌ Error: ${(error as Error).message}`));
        process.exit(1);
      }
    });

  // ── workspace use <id> ────────────────────────────────────────────────────

  wsCmd
    .command('use <id>')
    .description('Set the active workspace for the current profile')
    .option('-t, --token <token>', 'API authentication token (overrides profile)')
    .option('--no-verify', 'Skip verifying that the workspace ID exists on the server')
    .action(async (id: string, options: { token?: string; verify: boolean }) => {
      try {
        const auth = resolveAuth(options.token, program.opts().apiUrl);
        const wsStore = createWorkspaceStore();
        const profileStore = createProfileStore();

        // Determine the active profile name
        const profileName = getActiveProfileName(profileStore);
        if (!profileName) {
          console.error(chalk.red('❌ No active profile. Run `profile create` or `profile use` first.'));
          process.exit(1);
        }

        // Optionally verify the workspace exists
        if (options.verify !== false) {
          const client = new ApiClient(auth.apiUrl, auth.token);
          let workspaces: WorkspaceDTO[];
          try {
            workspaces = await client.listWorkspaces() as WorkspaceDTO[];
          } catch (err) {
            console.error(chalk.red(`❌ Failed to verify workspace: ${(err as Error).message}`));
            process.exit(1);
          }

          const found = workspaces.find((ws) => ws.id === id);
          if (!found) {
            console.error(chalk.red(`❌ Workspace '${id}' not found or not accessible.`));
            console.log(chalk.gray('Use `workspace list` to see your available workspaces.'));
            process.exit(1);
          }

          setActiveWorkspaceId(wsStore, profileName, id);
          console.log(chalk.green(`✅ Active workspace set to '${found.name}' (${id}) for profile '${profileName}'.`));
          console.log(chalk.gray('All subsequent CLI requests will include X-Workspace-Id: ' + id));
        } else {
          setActiveWorkspaceId(wsStore, profileName, id);
          console.log(chalk.green(`✅ Active workspace set to '${id}' for profile '${profileName}'.`));
          console.log(chalk.gray('All subsequent CLI requests will include X-Workspace-Id: ' + id));
        }
      } catch (error) {
        console.error(chalk.red(`❌ Error: ${(error as Error).message}`));
        process.exit(1);
      }
    });

  // ── workspace current ─────────────────────────────────────────────────────

  wsCmd
    .command('current')
    .description('Show the active workspace for the current profile')
    .option('--format <fmt>', 'Output format: text (default) or json', 'text')
    .option('-t, --token <token>', 'API authentication token (overrides profile)')
    .action(async (options: { format: string; token?: string }) => {
      try {
        const wsStore = createWorkspaceStore();
        const profileStore = createProfileStore();

        const profileName = getActiveProfileName(profileStore);
        if (!profileName) {
          console.error(chalk.red('❌ No active profile. Run `profile create` or `profile use` first.'));
          process.exit(1);
        }

        // Check --workspace flag override (single-command override, not persisted)
        const flagWorkspaceId = program.opts().workspace as string | undefined;

        const persistedId = getActiveWorkspaceIdForCurrentProfile(wsStore);
        const effectiveId = flagWorkspaceId ?? persistedId;

        if (options.format === 'json') {
          console.log(
            JSON.stringify({
              profileName,
              activeWorkspaceId: persistedId ?? null,
              effectiveWorkspaceId: effectiveId ?? null,
              source: flagWorkspaceId
                ? 'flag'
                : process.env['STELLAR_ALERTS_WORKSPACE_ID']
                ? 'env'
                : persistedId
                ? 'profile'
                : 'none',
            }),
          );
          return;
        }

        if (!effectiveId) {
          console.log(chalk.yellow(`⚠️  No active workspace for profile '${profileName}'.`));
          console.log(chalk.gray('Run `workspace use <id>` to select a workspace.'));
          return;
        }

        // Try to fetch workspace details if we have auth
        const auth = resolveAuth(options.token, program.opts().apiUrl);
        if (auth.token) {
          try {
            const client = new ApiClient(auth.apiUrl, auth.token, effectiveId);
            const workspaces = await client.listWorkspaces() as WorkspaceDTO[];
            const ws = workspaces.find((w) => w.id === effectiveId);

            if (ws) {
              console.log(chalk.blue('\n🏢 Current Workspace\n'));
              console.log(`  ${chalk.bold('ID')}:          ${chalk.cyan(ws.id)}`);
              console.log(`  ${chalk.bold('Name')}:        ${chalk.cyan(ws.name)}`);
              console.log(`  ${chalk.bold('Type')}:        ${ws.type}`);
              console.log(`  ${chalk.bold('Role')}:        ${ws.membershipRole}`);
              console.log(`  ${chalk.bold('Experiences')}: ${formatExperiences(ws.grantedExperiences)}`);
              console.log(`  ${chalk.bold('Profile')}:     ${profileName}`);
              if (flagWorkspaceId) {
                console.log(chalk.gray('\n  ⚡ Workspace overridden via --workspace flag (not persisted)'));
              }
              console.log('');
              return;
            }
          } catch {
            // Fall through to basic display if fetch fails
          }
        }

        // Basic display without server lookup
        console.log(chalk.blue('\n🏢 Current Workspace\n'));
        console.log(`  ${chalk.bold('ID')}:      ${chalk.cyan(effectiveId)}`);
        console.log(`  ${chalk.bold('Profile')}: ${profileName}`);
        if (flagWorkspaceId) {
          console.log(chalk.gray('\n  ⚡ Workspace overridden via --workspace flag (not persisted)'));
        }
        console.log('');
      } catch (error) {
        console.error(chalk.red(`❌ Error: ${(error as Error).message}`));
        process.exit(1);
      }
    });

  // ── workspace clear ───────────────────────────────────────────────────────

  wsCmd
    .command('clear')
    .description('Clear the active workspace for the current profile')
    .action(() => {
      try {
        const wsStore = createWorkspaceStore();
        const profileStore = createProfileStore();

        const profileName = getActiveProfileName(profileStore);
        if (!profileName) {
          console.error(chalk.red('❌ No active profile.'));
          process.exit(1);
        }

        clearActiveWorkspaceId(wsStore, profileName);
        console.log(chalk.green(`✅ Active workspace cleared for profile '${profileName}'.`));
      } catch (error) {
        console.error(chalk.red(`❌ Error: ${(error as Error).message}`));
        process.exit(1);
      }
    });
}
