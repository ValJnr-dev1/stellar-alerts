import { describe, it, expect } from 'vitest';
import * as StellarSdk from 'stellar-sdk';
import {
  DeclarativeSyncEngine,
  planSync,
  formatPlan,
  type RemoteState,
  type SyncAdapter,
} from '../lib/reconciler.js';
import type { DeclarativeConfig } from '@stellar-alerts/shared';

const walletA = StellarSdk.Keypair.random().publicKey();
const walletB = StellarSdk.Keypair.random().publicKey();

function baseConfig(): DeclarativeConfig {
  return {
    version: 1,
    wallets: [
      { publicKey: walletA, label: 'Treasury', tags: ['ops', 'core'] },
    ],
    rules: [
      {
        name: 'Large payment',
        walletPublicKey: walletA,
        assets: ['USDC'],
        minAmount: '1000',
        channels: ['email'],
        isActive: true,
      },
    ],
    webhooks: [
      { url: 'https://hooks.example.com/stellar', payloadTemplate: '{"amount":"{{ data.amount }}"}' },
    ],
  };
}

function mockAdapter(initial: RemoteState) {
  const state: RemoteState = {
    wallets: initial.wallets.map((w) => ({ ...w })),
    rules: initial.rules.map((r) => ({ ...r })),
    webhooks: initial.webhooks.map((w) => ({ ...w })),
  };
  let nextId = 100;
  const calls: string[] = [];
  const adapter: SyncAdapter = {
    async fetchState() {
      return {
        wallets: state.wallets.map((w) => ({ ...w })),
        rules: state.rules.map((r) => ({ ...r })),
        webhooks: state.webhooks.map((w) => ({ ...w })),
      };
    },
    async createWallet(input) {
      calls.push(`createWallet:${input.publicKey}`);
      const row = { id: `w${nextId++}`, ...input } as any;
      state.wallets.push(row);
      return row;
    },
    async updateWallet(id, input) {
      calls.push(`updateWallet:${id}`);
      const idx = state.wallets.findIndex((w) => w.id === id);
      if (idx < 0) throw new Error('wallet not found');
      state.wallets[idx] = { ...state.wallets[idx], ...input };
      return state.wallets[idx]!;
    },
    async deleteWallet(id) {
      calls.push(`deleteWallet:${id}`);
      state.wallets = state.wallets.filter((w) => w.id !== id);
    },
    async createRule(input) {
      calls.push(`createRule:${input.name}`);
      const row = { id: `r${nextId++}`, ...input } as any;
      state.rules.push(row);
      return row;
    },
    async updateRule(id, input) {
      calls.push(`updateRule:${id}`);
      const idx = state.rules.findIndex((r) => r.id === id);
      if (idx < 0) throw new Error('rule not found');
      state.rules[idx] = { ...state.rules[idx], ...input };
      return state.rules[idx]!;
    },
    async deleteRule(id) {
      calls.push(`deleteRule:${id}`);
      state.rules = state.rules.filter((r) => r.id !== id);
    },
    async createWebhook(input) {
      calls.push(`createWebhook:${input.url}`);
      const row = { id: `h${nextId++}`, ...input } as any;
      state.webhooks.push(row);
      return row;
    },
    async updateWebhook(id, input) {
      calls.push(`updateWebhook:${id}`);
      const idx = state.webhooks.findIndex((w) => w.id === id);
      if (idx < 0) throw new Error('webhook not found');
      state.webhooks[idx] = { ...state.webhooks[idx], ...input };
      return state.webhooks[idx]!;
    },
    async deleteWebhook(id) {
      calls.push(`deleteWebhook:${id}`);
      state.webhooks = state.webhooks.filter((w) => w.id !== id);
    },
  };
  return { adapter, state, calls };
}

describe('DeclarativeSyncEngine (#1173)', () => {
  it('plans creates for an empty workspace', () => {
    const plan = planSync(baseConfig(), { wallets: [], rules: [], webhooks: [] });
    expect(plan.hasDrift).toBe(true);
    expect(plan.summary).toEqual({ create: 3, update: 0, delete: 0 });
  });

  it('plans in-place updates with field diffs', () => {
    const state: RemoteState = {
      wallets: [{ id: 'w1', publicKey: walletA, label: 'Old label', tags: ['ops', 'core'] }],
      rules: [
        {
          id: 'r1',
          name: 'Large payment',
          walletId: 'w1',
          walletPublicKey: walletA,
          assets: ['USDC'],
          minAmount: '1000',
          channels: ['email'],
          isActive: true,
        },
      ],
      webhooks: [
        { id: 'h1', url: 'https://hooks.example.com/stellar', payloadTemplate: '{"old":true}' },
      ],
    };
    const plan = planSync(baseConfig(), state);
    expect(plan.summary).toEqual({ create: 0, update: 2, delete: 0 });
    expect(plan.changes.map((c) => c.kind).sort()).toEqual(['wallet', 'webhook']);
    expect(plan.changes.find((c) => c.kind === 'wallet')?.fields).toContainEqual({
      field: 'label',
      from: 'Old label',
      to: 'Treasury',
    });
  });

  it('is a no-op (idempotent) against matching remote state', async () => {
    const config = baseConfig();
    const state: RemoteState = {
      wallets: [{ id: 'w1', publicKey: walletA, label: 'Treasury', tags: ['core', 'ops'] }],
      rules: [
        {
          id: 'r1',
          name: 'Large payment',
          walletId: 'w1',
          walletPublicKey: walletA,
          assets: ['USDC'],
          minAmount: '1000',
          maxAmount: null,
          memo: null,
          channels: ['email'],
          conditions: null,
          isActive: true,
        },
      ],
      webhooks: [
        {
          id: 'h1',
          url: 'https://hooks.example.com/stellar',
          payloadTemplate: '{"amount":"{{ data.amount }}"}',
        },
      ],
    };
    const { adapter } = mockAdapter(state);
    const engine = new DeclarativeSyncEngine(adapter);
    const first = await engine.plan(config);
    expect(first.hasDrift).toBe(false);
    const applied = await engine.apply(config);
    expect(applied.ok).toBe(true);
    expect(applied.applied).toHaveLength(0);
  });

  it('applies creates, updates, and --prune deletions', async () => {
    const config = baseConfig();
    const initial: RemoteState = {
      wallets: [
        { id: 'w1', publicKey: walletA, label: 'Old', tags: ['ops', 'core'] },
        { id: 'w2', publicKey: walletB, label: 'Stale' },
      ],
      rules: [
        {
          id: 'r1',
          name: 'Large payment',
          walletId: 'w1',
          walletPublicKey: walletA,
          assets: ['XLM'],
          minAmount: '1',
          maxAmount: null,
          memo: null,
          channels: [],
          conditions: null,
          isActive: true,
        },
        { id: 'r2', name: 'Stale rule', assets: [] },
      ],
      webhooks: [{ id: 'h2', url: 'https://stale.example.com/hook' }],
    };
    const { adapter, calls } = mockAdapter(initial);
    const engine = new DeclarativeSyncEngine(adapter);
    const result = await engine.apply(config, { prune: true });
    expect(result.ok).toBe(true);
    expect(calls).toEqual(
      expect.arrayContaining([
        'updateWallet:w1',
        'updateRule:r1',
        'createWebhook:https://hooks.example.com/stellar',
        'deleteWallet:w2',
        'deleteRule:r2',
        'deleteWebhook:h2',
      ]),
    );
    const after = await engine.plan(config, { prune: true });
    expect(after.hasDrift).toBe(false);
  });

  it('rolls back applied changes and returns a rollback summary on partial error', async () => {
    const initial: RemoteState = {
      wallets: [{ id: 'w1', publicKey: walletA, label: 'Old', tags: ['ops', 'core'] }],
      rules: [],
      webhooks: [],
    };
    const { adapter, calls } = mockAdapter(initial);
    let failedOnce = false;
    const originalCreateRule = adapter.createRule.bind(adapter);
    adapter.createRule = async (input) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new Error('simulated API failure');
      }
      return originalCreateRule(input);
    };

    const engine = new DeclarativeSyncEngine(adapter);
    const result = await engine.apply(baseConfig());
    expect(result.ok).toBe(false);
    expect(result.failed?.error).toContain('simulated API failure');
    expect(result.rollback.attempted).toBeGreaterThan(0);
    expect(calls).toContain('updateWallet:w1');
    const after = await engine.plan(baseConfig());
    // Wallet label restored; wallet diff, rule, and webhook are still pending.
    expect(after.changes.map((c) => c.kind)).toEqual(['wallet', 'rule', 'webhook']);
  });

  it('formats a colorized Terraform-style diff', () => {
    const plan = planSync(baseConfig(), { wallets: [], rules: [], webhooks: [] });
    const text = formatPlan(plan);
    expect(text).toContain('+ create wallet');
    expect(text).toContain('+ create rule');
    expect(text).toContain('+ create webhook');
  });
});
