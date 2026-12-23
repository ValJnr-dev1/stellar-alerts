import { Command } from 'commander';
import chalk from 'chalk';
import * as fs from 'fs';
import * as path from 'path';
import yaml from 'js-yaml';
import {
  parseDeclarativeConfig,
  type DeclarativeConfig,
} from '@stellar-alerts/shared';
import { resolveAuth } from '../lib/auth.js';
import { createWorkspaceStore, resolveWorkspaceId } from '../config/workspace-store.js';
import {
  DeclarativeSyncEngine,
  formatPlan,
  planSync,
  type RemoteRule,
  type RemoteRuleInput,
  type RemoteState,
  type RemoteWallet,
  type RemoteWalletInput,
  type RemoteWebhook,
  type RemoteWebhookInput,
  type SyncAdapter,
  type SyncPlan,
} from '../lib/reconciler.js';

export {
  DeclarativeSyncEngine,
  formatPlan,
  planSync,
  type SyncAdapter,
  type SyncPlan,
};

export const DEFAULT_CONFIG_FILENAME = 'stellar-alerts.yaml';

export interface HttpSyncAdapterOptions {
  baseUrl: string;
  token?: string;
  workspaceId?: string;
  fetchImpl?: typeof fetch;
}

async function parseJsonResponse(response: Response, method: string, url: string): Promise<any> {
  const text = await response.text();
  let body: any = undefined;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
  }
  if (!response.ok) {
    const message =
      body?.error?.message ??
      body?.message ??
      body?.error ??
      `${response.status} ${response.statusText}`;
    throw new Error(`${method} ${url} failed: ${typeof message === 'string' ? message : JSON.stringify(message)}`);
  }
  return body;
}

function parseMetadata(metadata: unknown): Record<string, unknown> {
  if (metadata && typeof metadata === 'object') return metadata as Record<string, unknown>;
  if (typeof metadata === 'string' && metadata.trim()) {
    try {
      const parsed = JSON.parse(metadata);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * API-backed SyncAdapter. Uses the existing workspace REST endpoints and sends
 * the resolved workspace header on every request.
 */
export function createHttpSyncAdapter(options: HttpSyncAdapterOptions): SyncAdapter {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;

  const headers = (): Record<string, string> => {
    const result: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.token) result.Authorization = `Bearer ${options.token}`;
    if (options.workspaceId) result['X-Workspace-Id'] = options.workspaceId;
    return result;
  };

  const request = async <T>(pathname: string, init: RequestInit = {}, allow404 = false): Promise<T | undefined> => {
    const url = `${baseUrl}${pathname}`;
    const method = (init.method ?? 'GET').toUpperCase();
    const response = await fetchImpl(url, { ...init, headers: { ...headers(), ...(init.headers ?? {}) } });
    if (allow404 && (response.status === 404 || response.status === 405)) {
      return undefined;
    }
    return (await parseJsonResponse(response, method, url)) as T;
  };

  const mapWallet = (raw: any): RemoteWallet => {
    const metadata = parseMetadata(raw?.metadata);
    return {
      id: String(raw?.id ?? ''),
      publicKey: String(raw?.publicKey ?? ''),
      label: raw?.label ?? null,
      nickname: raw?.nickname ?? (typeof metadata.nickname === 'string' ? metadata.nickname : null),
      colorHex: raw?.colorHex ?? (typeof metadata.colorHex === 'string' ? metadata.colorHex : null),
      tags: Array.isArray(raw?.tags) ? raw.tags.map(String) : [],
    };
  };

  const mapRule = (raw: any): RemoteRule => ({
    id: String(raw?.id ?? ''),
    name: raw?.name ?? null,
    walletId: raw?.walletId ?? raw?.wallet?.id ?? null,
    walletPublicKey: raw?.wallet?.publicKey ?? raw?.walletPublicKey ?? null,
    assets: Array.isArray(raw?.assets) ? raw.assets.map(String) : [],
    minAmount: raw?.minAmount ?? null,
    maxAmount: raw?.maxAmount ?? null,
    memo: raw?.memo ?? null,
    channels: Array.isArray(raw?.channels) ? raw.channels.map(String) : [],
    conditions: raw?.conditions ?? null,
    isActive: raw?.isActive ?? true,
  });

  const mapWebhook = (raw: any): RemoteWebhook => ({
    id: String(raw?.id ?? ''),
    url: String(raw?.url ?? ''),
    payloadTemplate: raw?.payloadTemplate ?? null,
    isActive: raw?.isActive ?? true,
  });

  const walletPayload = (input: RemoteWalletInput): Record<string, unknown> => {
    const payload: Record<string, unknown> = {};
    if (input.label !== undefined) payload.label = input.label;
    if (input.tags !== undefined) payload.tags = input.tags;
    return payload;
  };

  const rulePayload = (input: RemoteRuleInput): Record<string, unknown> => ({
    name: input.name,
    walletId: input.walletId ?? null,
    assets: input.assets,
    minAmount: input.minAmount,
    maxAmount: input.maxAmount,
    memo: input.memo,
    channels: input.channels,
    conditions: input.conditions,
    isActive: input.isActive,
  });

  return {
    async fetchState(): Promise<RemoteState> {
      const [walletsBody, rulesBody, webhooksBody] = await Promise.all([
        request<any>('/wallets?limit=100'),
        request<any>('/alert-rules'),
        request<any>('/webhooks'),
      ]);
      const wallets = (walletsBody?.wallets ?? walletsBody ?? []).map(mapWallet);
      const rules = (rulesBody?.rules ?? rulesBody ?? []).map(mapRule);
      const webhooks = (webhooksBody?.webhooks ?? webhooksBody ?? []).map(mapWebhook);
      return { wallets, rules, webhooks };
    },

    async createWallet(input: RemoteWalletInput): Promise<RemoteWallet> {
      const body = await request<any>('/wallets', {
        method: 'POST',
        body: JSON.stringify(walletPayload(input)),
      });
      return mapWallet(body?.wallet ?? body);
    },

    async updateWallet(id: string, input: RemoteWalletInput): Promise<RemoteWallet> {
      const metadata: Record<string, unknown> = {};
      if (input.nickname !== undefined) metadata.nickname = input.nickname;
      if (input.colorHex !== undefined) metadata.colorHex = input.colorHex;

      let latest: any;
      if (Object.keys(metadata).length > 0) {
        const body = await request<any>(`/wallets/${encodeURIComponent(id)}/metadata`, {
          method: 'PATCH',
          body: JSON.stringify(metadata),
        });
        latest = body?.wallet ?? body;
      }
      if (input.tags !== undefined) {
        const body = await request<any>(`/wallets/${encodeURIComponent(id)}/tags`, {
          method: 'PATCH',
          body: JSON.stringify({ tags: input.tags }),
        });
        latest = body?.wallet ?? body;
      }
      if (!latest) {
        const state = await this.fetchState();
        const found = state.wallets.find((wallet) => wallet.id === id);
        if (found) return found;
      }
      return mapWallet(latest ?? { id, publicKey: input.publicKey });
    },

    async deleteWallet(id: string): Promise<void> {
      await request(`/wallets/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    async createRule(input: RemoteRuleInput): Promise<RemoteRule> {
      const body = await request<any>('/alert-rules', {
        method: 'POST',
        body: JSON.stringify(rulePayload(input)),
      });
      return mapRule(body?.rule ?? body);
    },

    async updateRule(id: string, input: RemoteRuleInput): Promise<RemoteRule> {
      const body = await request<any>(`/alert-rules/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(rulePayload(input)),
      });
      return mapRule(body?.rule ?? body);
    },

    async deleteRule(id: string): Promise<void> {
      await request(`/alert-rules/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    async createWebhook(input: RemoteWebhookInput): Promise<RemoteWebhook> {
      const body = await request<any>('/webhooks', {
        method: 'POST',
        body: JSON.stringify({
          url: input.url,
          ...(input.payloadTemplate !== undefined ? { payloadTemplate: input.payloadTemplate } : {}),
        }),
      });
      return mapWebhook(body?.webhook ?? body);
    },

    async updateWebhook(id: string, input: RemoteWebhookInput): Promise<RemoteWebhook> {
      // The current API has no webhook PATCH route; fall back to an atomic
      // delete+create only when the PATCH endpoint is not available.
      if (input.payloadTemplate !== undefined || input.url !== undefined || input.isActive !== undefined) {
        const body = await request<any>(
          `/webhooks/${encodeURIComponent(id)}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              url: input.url,
              ...(input.payloadTemplate !== undefined ? { payloadTemplate: input.payloadTemplate } : {}),
              ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
            }),
          },
          true,
        );
        if (body !== undefined) {
          return mapWebhook(body?.webhook ?? body);
        }
      }
      await this.deleteWebhook(id);
      return this.createWebhook(input);
    },

    async deleteWebhook(id: string): Promise<void> {
      await request(`/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
  };
}

export function loadDeclarativeConfigFile(
  filePath: string,
  env: Record<string, string | undefined> = process.env,
): DeclarativeConfig {
  const absolutePath = path.resolve(filePath);
  if (!fs.existsSync(absolutePath)) {
    throw new Error(`Configuration file not found: ${absolutePath}`);
  }
  const raw = fs.readFileSync(absolutePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = yaml.load(raw, { filename: absolutePath });
  } catch (error) {
    throw new Error(`Failed to parse YAML in ${absolutePath}: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Configuration file ${absolutePath} must contain a YAML object`);
  }
  return parseDeclarativeConfig(parsed, { env });
}

export interface SyncCommandOptions {
  plan?: boolean;
  apply?: boolean;
  file?: string;
  prune?: boolean;
  json?: boolean;
  token?: string;
}

export interface SyncCommandResult {
  mode: 'plan' | 'apply';
  plan: SyncPlan;
  exitCode: number;
  applied?: unknown;
}

export async function runSyncCommand(
  options: SyncCommandOptions,
  context: { program?: Command; env?: NodeJS.ProcessEnv } = {},
): Promise<SyncCommandResult> {
  const env = context.env ?? process.env;
  if (options.plan && options.apply) {
    throw new Error('Use either --plan or --apply, not both');
  }
  const mode: 'plan' | 'apply' = options.apply ? 'apply' : 'plan';
  const filePath = options.file ?? DEFAULT_CONFIG_FILENAME;
  const config = loadDeclarativeConfigFile(filePath, env);

  const auth = resolveAuth(options.token, context.program?.opts?.().apiUrl);
  const workspaceId = resolveWorkspaceId(
    createWorkspaceStore(),
    context.program?.opts?.().workspace as string | undefined,
  );
  const adapter = createHttpSyncAdapter({
    baseUrl: auth.apiUrl,
    token: auth.token,
    workspaceId,
  });
  const engine = new DeclarativeSyncEngine(adapter);

  if (mode === 'plan') {
    const plan = await engine.plan(config, { prune: options.prune });
    return { mode, plan, exitCode: plan.hasDrift ? 2 : 0 };
  }

  const result = await engine.apply(config, { prune: options.prune });
  return {
    mode,
    plan: result.plan,
    exitCode: result.ok ? 0 : 1,
    applied: result,
  };
}

export function registerSyncCommand(program: Command): void {
  program
    .command('sync')
    .description('Plan or apply declarative workspace config from stellar-alerts.yaml')
    .option('--plan', 'Show a Terraform-style diff without changing remote state')
    .option('--apply', 'Reconcile remote wallets, rules, and webhooks with the config file')
    .option('-f, --file <path>', 'Path to the declarative YAML file', DEFAULT_CONFIG_FILENAME)
    .option('--prune', 'Delete remote resources that are absent from the config file', false)
    .option('--json', 'Output machine-readable JSON', false)
    .option('-t, --token <token>', 'API authentication token (overrides profile)')
    .action(async (options: SyncCommandOptions) => {
      try {
        const result = await runSyncCommand(options, { program });

        if (options.json) {
          console.log(JSON.stringify({ mode: result.mode, plan: result.plan, applied: result.applied ?? null }, null, 2));
        } else if (result.mode === 'plan') {
          console.log(formatPlan(result.plan));
        } else {
          const applied = result.applied as { ok: boolean; applied: unknown[]; failed?: { error: string }; rollback: { succeeded: number; failed: number } };
          console.log(formatPlan(result.plan));
          if (applied.ok) {
            console.log(chalk.green(`\nApplied ${applied.applied.length} change(s).`));
          } else {
            console.error(chalk.red(`\nApply failed: ${applied.failed?.error ?? 'unknown error'}`));
            console.error(
              chalk.yellow(
                `Rollback summary: ${applied.rollback.succeeded} restored, ${applied.rollback.failed} failed.`,
              ),
            );
          }
        }

        if (result.exitCode !== 0) {
          process.exit(result.exitCode);
        }
      } catch (error) {
        if (options.json) {
          console.error(JSON.stringify({ success: false, error: (error as Error).message }));
        } else {
          console.error(chalk.red(`❌ ${(error as Error).message}`));
        }
        process.exit(1);
      }
    });
}
