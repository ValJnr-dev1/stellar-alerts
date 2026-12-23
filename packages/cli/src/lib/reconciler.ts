import chalk from 'chalk';
import type {
  DeclarativeConfig,
  DeclarativeRule,
  DeclarativeWallet,
  DeclarativeWebhook,
} from '@stellar-alerts/shared';

/**
 * Terraform-style plan/apply reconciler for `stellar-alerts.yaml` (#1173).
 *
 * The engine is transport-agnostic: callers pass a `SyncAdapter` backed by the
 * Stellar Alerts API (or an in-memory mock in tests). Planning never mutates
 * remote state; applying reconciles creates/updates first, then optional
 * `--prune` deletions, with a best-effort rollback on partial failure.
 */

export type ResourceKind = 'wallet' | 'rule' | 'webhook';
export type ChangeAction = 'create' | 'update' | 'delete';

export interface RemoteWallet {
  id: string;
  publicKey: string;
  label?: string | null;
  nickname?: string | null;
  colorHex?: string | null;
  tags?: string[] | null;
}

export interface RemoteRule {
  id: string;
  name?: string | null;
  walletId?: string | null;
  walletPublicKey?: string | null;
  assets?: string[] | null;
  minAmount?: string | number | null;
  maxAmount?: string | number | null;
  memo?: string | null;
  channels?: string[] | null;
  conditions?: unknown;
  isActive?: boolean | null;
}

export interface RemoteWebhook {
  id: string;
  url: string;
  payloadTemplate?: string | null;
  isActive?: boolean | null;
}

export interface RemoteState {
  wallets: RemoteWallet[];
  rules: RemoteRule[];
  webhooks: RemoteWebhook[];
}

export interface RemoteRuleInput {
  name: string;
  walletId?: string | null;
  walletPublicKey?: string;
  assets: string[];
  minAmount: string | number | null;
  maxAmount: string | number | null;
  memo: string | null;
  channels: string[];
  conditions: Record<string, unknown> | null;
  isActive: boolean;
}

export interface RemoteWalletInput {
  publicKey: string;
  label?: string;
  nickname?: string;
  colorHex?: string;
  tags?: string[];
}

export interface RemoteWebhookInput {
  url: string;
  payloadTemplate?: string;
  isActive?: boolean;
}

export interface SyncAdapter {
  fetchState(): Promise<RemoteState>;
  createWallet(input: RemoteWalletInput): Promise<RemoteWallet>;
  updateWallet(id: string, input: RemoteWalletInput): Promise<RemoteWallet>;
  deleteWallet(id: string): Promise<void>;
  createRule(input: RemoteRuleInput): Promise<RemoteRule>;
  updateRule(id: string, input: RemoteRuleInput): Promise<RemoteRule>;
  deleteRule(id: string): Promise<void>;
  createWebhook(input: RemoteWebhookInput): Promise<RemoteWebhook>;
  updateWebhook(id: string, input: RemoteWebhookInput): Promise<RemoteWebhook>;
  deleteWebhook(id: string): Promise<void>;
}

export interface FieldChange {
  field: string;
  from: unknown;
  to: unknown;
}

export interface PlannedChange {
  action: ChangeAction;
  kind: ResourceKind;
  /** Human-readable identity: public key, rule name, or webhook URL. */
  key: string;
  remoteId?: string;
  before?: unknown;
  after?: unknown;
  fields?: FieldChange[];
}

export interface SyncPlan {
  changes: PlannedChange[];
  hasDrift: boolean;
  summary: { create: number; update: number; delete: number };
}

export interface PlanOptions {
  prune?: boolean;
}

export interface ApplyResult {
  ok: boolean;
  plan: SyncPlan;
  applied: PlannedChange[];
  failed?: { change: PlannedChange; error: string };
  rollback: RollbackSummary;
}

export interface RollbackSummary {
  attempted: number;
  succeeded: number;
  failed: number;
  details: Array<{ change: PlannedChange; outcome: 'restored' | 'failed'; error?: string }>;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = stableValue(entry);
    }
    return sorted;
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  if (typeof a === 'number' || typeof b === 'number') {
    const left = Number(a);
    const right = Number(b);
    return Number.isFinite(left) && Number.isFinite(right) && left === right;
  }
  if (typeof a === 'object' || typeof b === 'object') {
    return stableJson(a) === stableJson(b);
  }
  return String(a) === String(b);
}

function sortedStrings(values: string[] | null | undefined): string[] {
  return [...(values ?? [])].sort();
}

function desiredWallet(wallet: DeclarativeWallet): RemoteWalletInput {
  const result: RemoteWalletInput = { publicKey: wallet.publicKey };
  if (wallet.label !== undefined) result.label = wallet.label;
  if (wallet.nickname !== undefined) result.nickname = wallet.nickname;
  if (wallet.colorHex !== undefined) result.colorHex = wallet.colorHex;
  if (wallet.tags !== undefined) result.tags = [...wallet.tags];
  return result;
}

function normalizeRule(rule: DeclarativeRule): Omit<RemoteRuleInput, 'walletId'> & { walletPublicKey?: string } {
  return {
    name: rule.name,
    walletPublicKey: rule.walletPublicKey,
    assets: [...(rule.assets ?? [])],
    minAmount: rule.minAmount ?? null,
    maxAmount: rule.maxAmount ?? null,
    memo: rule.memo ?? null,
    channels: [...(rule.channels ?? [])],
    conditions: rule.conditions ?? null,
    isActive: rule.isActive ?? true,
  };
}

function normalizeWebhook(webhook: DeclarativeWebhook): RemoteWebhookInput {
  return {
    url: webhook.url,
    payloadTemplate: webhook.payloadTemplate,
    isActive: webhook.isActive,
  };
}

function walletFields(existing: RemoteWallet, desired: RemoteWalletInput): FieldChange[] {
  const fields: FieldChange[] = [];
  if (desired.label !== undefined && !sameValue(existing.label ?? null, desired.label)) {
    fields.push({ field: 'label', from: existing.label ?? null, to: desired.label });
  }
  if (desired.nickname !== undefined && !sameValue(existing.nickname ?? null, desired.nickname)) {
    fields.push({ field: 'nickname', from: existing.nickname ?? null, to: desired.nickname });
  }
  if (desired.colorHex !== undefined && !sameValue(existing.colorHex ?? null, desired.colorHex)) {
    fields.push({ field: 'colorHex', from: existing.colorHex ?? null, to: desired.colorHex });
  }
  if (desired.tags !== undefined && stableJson(sortedStrings(existing.tags)) !== stableJson(sortedStrings(desired.tags))) {
    fields.push({ field: 'tags', from: sortedStrings(existing.tags), to: sortedStrings(desired.tags) });
  }
  return fields;
}

function ruleFields(existing: RemoteRule, desired: RemoteRuleInput): FieldChange[] {
  const fields: FieldChange[] = [];
  const checks: Array<[string, unknown, unknown]> = [
    ['name', existing.name ?? null, desired.name],
    ['assets', sortedStrings(existing.assets), sortedStrings(desired.assets)],
    ['minAmount', existing.minAmount ?? null, desired.minAmount],
    ['maxAmount', existing.maxAmount ?? null, desired.maxAmount],
    ['memo', existing.memo ?? null, desired.memo],
    ['channels', sortedStrings(existing.channels), sortedStrings(desired.channels)],
    ['conditions', existing.conditions ?? null, desired.conditions],
    ['isActive', existing.isActive ?? true, desired.isActive],
  ];
  for (const [field, from, to] of checks) {
    if (!sameValue(from, to)) fields.push({ field, from, to });
  }
  return fields;
}

function webhookFields(existing: RemoteWebhook, desired: RemoteWebhookInput): FieldChange[] {
  const fields: FieldChange[] = [];
  if (!sameValue(existing.url, desired.url)) {
    fields.push({ field: 'url', from: existing.url, to: desired.url });
  }
  if (desired.payloadTemplate !== undefined && !sameValue(existing.payloadTemplate ?? null, desired.payloadTemplate)) {
    fields.push({
      field: 'payloadTemplate',
      from: existing.payloadTemplate ?? null,
      to: desired.payloadTemplate,
    });
  }
  if (desired.isActive !== undefined && !sameValue(existing.isActive ?? true, desired.isActive)) {
    fields.push({ field: 'isActive', from: existing.isActive ?? true, to: desired.isActive });
  }
  return fields;
}

/**
 * Computes create/update/delete diffs between the declarative config and live
 * workspace state. Pure function; never calls the adapter.
 */
export function planSync(
  config: DeclarativeConfig,
  state: RemoteState,
  options: PlanOptions = {},
): SyncPlan {
  const changes: PlannedChange[] = [];

  const walletsByKey = new Map(state.wallets.map((wallet) => [wallet.publicKey, wallet]));
  const desiredWalletKeys = new Set<string>();
  for (const wallet of config.wallets) {
    desiredWalletKeys.add(wallet.publicKey);
    const desired = desiredWallet(wallet);
    const existing = walletsByKey.get(wallet.publicKey);
    if (!existing) {
      changes.push({
        action: 'create',
        kind: 'wallet',
        key: wallet.publicKey,
        after: desired,
      });
    } else {
      const fields = walletFields(existing, desired);
      if (fields.length > 0) {
        changes.push({
          action: 'update',
          kind: 'wallet',
          key: wallet.publicKey,
          remoteId: existing.id,
          before: existing,
          after: desired,
          fields,
        });
      }
    }
  }

  const rulesById = new Map(state.rules.map((rule) => [rule.id, rule]));
  const rulesByName = new Map<string, RemoteRule>();
  for (const rule of state.rules) {
    if (rule.name) rulesByName.set(rule.name, rule);
  }
  const walletIdByPublicKey = new Map(state.wallets.map((wallet) => [wallet.publicKey, wallet.id]));
  const desiredRuleIds = new Set<string>();

  for (const rule of config.rules) {
    const desired = normalizeRule(rule);
    const existing = (rule.id ? rulesById.get(rule.id) : undefined) ?? rulesByName.get(rule.name);
    const walletId = desired.walletPublicKey
      ? walletIdByPublicKey.get(desired.walletPublicKey) ?? null
      : null;
    const desiredInput: RemoteRuleInput = {
      ...desired,
      walletId,
    };
    if (existing) {
      desiredRuleIds.add(existing.id);
      const fields = ruleFields(existing, desiredInput);
      const existingWalletKey = existing.walletPublicKey ??
        (existing.walletId ? state.wallets.find((w) => w.id === existing.walletId)?.publicKey ?? null : null);
      if (desired.walletPublicKey !== undefined && !sameValue(existingWalletKey, desired.walletPublicKey)) {
        fields.push({
          field: 'walletPublicKey',
          from: existingWalletKey,
          to: desired.walletPublicKey,
        });
      }
      if (fields.length > 0) {
        changes.push({
          action: 'update',
          kind: 'rule',
          key: rule.name,
          remoteId: existing.id,
          before: existing,
          after: desiredInput,
          fields,
        });
      }
    } else {
      changes.push({
        action: 'create',
        kind: 'rule',
        key: rule.name,
        after: desiredInput,
      });
    }
  }

  const webhooksByUrl = new Map(state.webhooks.map((webhook) => [webhook.url, webhook]));
  const desiredWebhookUrls = new Set<string>();
  for (const webhook of config.webhooks) {
    desiredWebhookUrls.add(webhook.url);
    const desired = normalizeWebhook(webhook);
    const existing = webhooksByUrl.get(webhook.url);
    if (!existing) {
      changes.push({
        action: 'create',
        kind: 'webhook',
        key: webhook.url,
        after: desired,
      });
    } else {
      const fields = webhookFields(existing, desired);
      if (fields.length > 0) {
        changes.push({
          action: 'update',
          kind: 'webhook',
          key: webhook.url,
          remoteId: existing.id,
          before: existing,
          after: desired,
          fields,
        });
      }
    }
  }

  if (options.prune) {
    for (const wallet of state.wallets) {
      if (!desiredWalletKeys.has(wallet.publicKey)) {
        changes.push({
          action: 'delete',
          kind: 'wallet',
          key: wallet.publicKey,
          remoteId: wallet.id,
          before: wallet,
        });
      }
    }
    for (const rule of state.rules) {
      if (!desiredRuleIds.has(rule.id)) {
        changes.push({
          action: 'delete',
          kind: 'rule',
          key: rule.name ?? rule.id,
          remoteId: rule.id,
          before: rule,
        });
      }
    }
    for (const webhook of state.webhooks) {
      if (!desiredWebhookUrls.has(webhook.url)) {
        changes.push({
          action: 'delete',
          kind: 'webhook',
          key: webhook.url,
          remoteId: webhook.id,
          before: webhook,
        });
      }
    }
  }

  const summary = {
    create: changes.filter((change) => change.action === 'create').length,
    update: changes.filter((change) => change.action === 'update').length,
    delete: changes.filter((change) => change.action === 'delete').length,
  };

  return {
    changes,
    hasDrift: changes.length > 0,
    summary,
  };
}

function formatValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return JSON.stringify(value);
  return JSON.stringify(stableValue(value));
}

/** Formats a plan as a colorized Terraform-style diff. */
export function formatPlan(plan: SyncPlan): string {
  if (plan.changes.length === 0) {
    return chalk.green('No changes. Workspace matches stellar-alerts.yaml.');
  }

  const lines: string[] = [];
  for (const change of plan.changes) {
    const symbol =
      change.action === 'create' ? '+' : change.action === 'update' ? '~' : '-';
    const color =
      change.action === 'create' ? chalk.green : change.action === 'update' ? chalk.yellow : chalk.red;
    const label = `${symbol} ${change.action} ${change.kind} ${change.key}`;
    lines.push(color(label));
    if (change.fields && change.fields.length > 0) {
      for (const field of change.fields) {
        lines.push(`    ${field.field}: ${chalk.red(formatValue(field.from))} -> ${chalk.green(formatValue(field.to))}`);
      }
    } else if (change.action === 'create' && change.after && typeof change.after === 'object') {
      for (const [field, value] of Object.entries(change.after as Record<string, unknown>)) {
        if (value !== undefined) {
          lines.push(`    + ${field}: ${chalk.green(formatValue(value))}`);
        }
      }
    } else if (change.action === 'delete' && change.before && typeof change.before === 'object') {
      for (const [field, value] of Object.entries(change.before as Record<string, unknown>)) {
        if (value !== undefined) {
          lines.push(`    - ${field}: ${chalk.red(formatValue(value))}`);
        }
      }
    }
  }
  lines.push(
    '',
    `Plan: ${plan.summary.create} to create, ${plan.summary.update} to update, ${plan.summary.delete} to delete.`,
  );
  return lines.join('\n');
}

export class DeclarativeSyncEngine {
  constructor(private readonly adapter: SyncAdapter) {}

  async plan(config: DeclarativeConfig, options: PlanOptions = {}): Promise<SyncPlan> {
    const state = await this.adapter.fetchState();
    return planSync(config, state, options);
  }

  /**
   * Fetches live state, computes a plan, and applies it. Creates/updates run
   * before prune deletions. On a partial error, already applied changes are
   * rolled back in reverse order and a rollback summary is returned.
   */
  async apply(config: DeclarativeConfig, options: PlanOptions = {}): Promise<ApplyResult> {
    const state = await this.adapter.fetchState();
    const plan = planSync(config, state, options);
    const walletIdByPublicKey = new Map(state.wallets.map((wallet) => [wallet.publicKey, wallet.id]));

    // Dependency order: wallets before rules (rules may reference a newly
    // created wallet), then webhooks; prune deletes run in reverse order.
    const ordered = [
      ...plan.changes.filter((c) => c.kind === 'wallet' && c.action !== 'delete'),
      ...plan.changes.filter((c) => c.kind === 'rule' && c.action !== 'delete'),
      ...plan.changes.filter((c) => c.kind === 'webhook' && c.action !== 'delete'),
      ...plan.changes.filter((c) => c.kind === 'rule' && c.action === 'delete'),
      ...plan.changes.filter((c) => c.kind === 'webhook' && c.action === 'delete'),
      ...plan.changes.filter((c) => c.kind === 'wallet' && c.action === 'delete'),
    ];

    const applied: PlannedChange[] = [];
    const rollback: RollbackSummary = { attempted: 0, succeeded: 0, failed: 0, details: [] };

    const resolveWalletId = (after: unknown): string | null => {
      const input = after as RemoteRuleInput | undefined;
      if (!input) return null;
      if (input.walletId) return input.walletId;
      if (input.walletPublicKey) {
        return walletIdByPublicKey.get(input.walletPublicKey) ?? null;
      }
      return null;
    };

    for (const change of ordered) {
      try {
        await this.applyChange(change, resolveWalletId, walletIdByPublicKey);
        applied.push(change);
      } catch (error) {
        const failed = { change, error: (error as Error).message };
        for (const previous of [...applied].reverse()) {
          rollback.attempted += 1;
          try {
            await this.rollbackChange(previous);
            rollback.succeeded += 1;
            rollback.details.push({ change: previous, outcome: 'restored' });
          } catch (rollbackError) {
            rollback.failed += 1;
            rollback.details.push({
              change: previous,
              outcome: 'failed',
              error: (rollbackError as Error).message,
            });
          }
        }
        return { ok: false, plan, applied, failed, rollback };
      }
    }

    return { ok: true, plan, applied, rollback };
  }

  private async applyChange(
    change: PlannedChange,
    resolveWalletId: (after: unknown) => string | null,
    walletIdByPublicKey: Map<string, string>,
  ): Promise<void> {
    if (change.kind === 'wallet') {
      if (change.action === 'create') {
        const created = await this.adapter.createWallet(change.after as RemoteWalletInput);
        if (created?.id) {
          walletIdByPublicKey.set(created.publicKey ?? change.key, created.id);
        }
      } else if (change.action === 'update') {
        await this.adapter.updateWallet(change.remoteId!, change.after as RemoteWalletInput);
      } else {
        await this.adapter.deleteWallet(change.remoteId!);
      }
      return;
    }

    if (change.kind === 'rule') {
      if (change.action === 'create') {
        const after = change.after as RemoteRuleInput;
        const walletId = resolveWalletId(after);
        await this.adapter.createRule({ ...after, walletId });
      } else if (change.action === 'update') {
        const after = change.after as RemoteRuleInput;
        const walletId = resolveWalletId(after);
        await this.adapter.updateRule(change.remoteId!, { ...after, walletId });
      } else {
        await this.adapter.deleteRule(change.remoteId!);
      }
      return;
    }

    if (change.kind === 'webhook') {
      if (change.action === 'create') {
        await this.adapter.createWebhook(change.after as RemoteWebhookInput);
      } else if (change.action === 'update') {
        await this.adapter.updateWebhook(change.remoteId!, change.after as RemoteWebhookInput);
      } else {
        await this.adapter.deleteWebhook(change.remoteId!);
      }
    }
  }

  private async rollbackChange(change: PlannedChange): Promise<void> {
    if (change.kind === 'wallet') {
      if (change.action === 'create') {
        const created = await this.findWalletId(change.key);
        if (created) await this.adapter.deleteWallet(created);
      } else if (change.action === 'update' && change.before) {
        const before = change.before as RemoteWallet;
        await this.adapter.updateWallet(before.id, {
          publicKey: before.publicKey,
          label: before.label ?? undefined,
          nickname: before.nickname ?? undefined,
          colorHex: before.colorHex ?? undefined,
          tags: before.tags ?? undefined,
        });
      } else if (change.action === 'delete' && change.before) {
        const before = change.before as RemoteWallet;
        await this.adapter.createWallet({
          publicKey: before.publicKey,
          label: before.label ?? undefined,
          nickname: before.nickname ?? undefined,
          colorHex: before.colorHex ?? undefined,
          tags: before.tags ?? undefined,
        });
      }
      return;
    }

    if (change.kind === 'rule') {
      if (change.action === 'create') {
        const state = await this.adapter.fetchState();
        const created = state.rules.find((rule) => rule.name === change.key);
        if (created) await this.adapter.deleteRule(created.id);
      } else if (change.action === 'update' && change.before) {
        const before = change.before as RemoteRule;
        await this.adapter.updateRule(before.id, {
          name: before.name ?? change.key,
          walletId: before.walletId ?? null,
          walletPublicKey: before.walletPublicKey ?? undefined,
          assets: before.assets ?? [],
          minAmount: before.minAmount ?? null,
          maxAmount: before.maxAmount ?? null,
          memo: before.memo ?? null,
          channels: before.channels ?? [],
          conditions: (before.conditions as Record<string, unknown> | null) ?? null,
          isActive: before.isActive ?? true,
        });
      } else if (change.action === 'delete' && change.before) {
        const before = change.before as RemoteRule;
        await this.adapter.createRule({
          name: before.name ?? change.key,
          walletId: before.walletId ?? null,
          walletPublicKey: before.walletPublicKey ?? undefined,
          assets: before.assets ?? [],
          minAmount: before.minAmount ?? null,
          maxAmount: before.maxAmount ?? null,
          memo: before.memo ?? null,
          channels: before.channels ?? [],
          conditions: (before.conditions as Record<string, unknown> | null) ?? null,
          isActive: before.isActive ?? true,
        });
      }
      return;
    }

    if (change.kind === 'webhook') {
      if (change.action === 'create') {
        const state = await this.adapter.fetchState();
        const created = state.webhooks.find((webhook) => webhook.url === change.key);
        if (created) await this.adapter.deleteWebhook(created.id);
      } else if (change.action === 'update' && change.before) {
        const before = change.before as RemoteWebhook;
        await this.adapter.updateWebhook(before.id, {
          url: before.url,
          payloadTemplate: before.payloadTemplate ?? undefined,
          isActive: before.isActive ?? undefined,
        });
      } else if (change.action === 'delete' && change.before) {
        const before = change.before as RemoteWebhook;
        await this.adapter.createWebhook({
          url: before.url,
          payloadTemplate: before.payloadTemplate ?? undefined,
          isActive: before.isActive ?? undefined,
        });
      }
    }
  }

  private async findWalletId(publicKey: string): Promise<string | undefined> {
    const state = await this.adapter.fetchState();
    return state.wallets.find((wallet) => wallet.publicKey === publicKey)?.id;
  }
}
