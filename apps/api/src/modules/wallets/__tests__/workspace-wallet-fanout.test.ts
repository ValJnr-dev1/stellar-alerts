import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Keypair } from 'stellar-sdk';
import { WorkspaceWalletService } from '../workspace-wallet.service';
import { fanOutAddressEvent } from '../../../workers/watcher-fanout';

const state = vi.hoisted(() => ({
  monitored: new Map<string, any>(),
  subscriptions: [] as any[],
}));

vi.mock('../../../lib/prisma', () => {
  const tx = {
    monitoredAddress: {
      upsert: vi.fn(async ({ where, create }: any) => {
        let row = state.monitored.get(where.publicKey);
        if (!row) {
          row = {
            id: `mon-${state.monitored.size + 1}`,
            publicKey: create.publicKey,
            lastCursor: null,
            lastSyncedAt: null,
          };
          state.monitored.set(where.publicKey, row);
        }
        return row;
      }),
      deleteMany: vi.fn(async ({ where }: any) => {
        const existed = state.monitored.delete(where.publicKey);
        return { count: existed ? 1 : 0 };
      }),
    },
    workspaceWalletSubscription: {
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const existing = state.subscriptions.find(
          (s) =>
            s.workspaceId === where.workspaceId_publicKey.workspaceId &&
            s.publicKey === where.workspaceId_publicKey.publicKey
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const sub = { id: `sub-${state.subscriptions.length + 1}`, ...create };
        state.subscriptions.push(sub);
        return sub;
      }),
      deleteMany: vi.fn(async ({ where }: any) => {
        const before = state.subscriptions.length;
        state.subscriptions = state.subscriptions.filter(
          (s) => !(s.workspaceId === where.workspaceId && s.publicKey === where.publicKey)
        );
        return { count: before - state.subscriptions.length };
      }),
      count: vi.fn(async ({ where }: any) =>
        state.subscriptions.filter((s) => s.publicKey === where.publicKey).length
      ),
    },
  };

  return {
    prisma: {
      $transaction: vi.fn(async (fn: any) => fn(tx)),
      monitoredAddress: {
        findUnique: vi.fn(async ({ where }: any) => {
          const row = state.monitored.get(where.publicKey);
          if (!row) return null;
          return {
            ...row,
            subscriptions: state.subscriptions.filter((s) => s.publicKey === where.publicKey),
          };
        }),
        update: vi.fn(async ({ where, data }: any) => {
          for (const row of state.monitored.values()) {
            if (row.id === where.id) {
              Object.assign(row, data);
              return row;
            }
          }
          return null;
        }),
      },
      workspaceWalletSubscription: {
        findMany: vi.fn(async ({ where }: any) =>
          state.subscriptions.filter((s) => s.workspaceId === where.workspaceId)
        ),
      },
    },
  };
});

describe('Multi-workspace shared Stellar address fan-out (#1100)', () => {
  const sharedKey = Keypair.random().publicKey();
  const service = new WorkspaceWalletService();

  beforeEach(() => {
    state.monitored.clear();
    state.subscriptions = [];
  });

  it('allows two workspaces to subscribe to the same G... address, fans out isolated notifications, and unsubscribes independently', async () => {
    const subA = await service.subscribeAddress({
      workspaceId: 'ws-freelancer',
      publicKey: sharedKey,
      label: 'Client Treasury',
      tags: ['payouts'],
    });
    const subB = await service.subscribeAddress({
      workspaceId: 'ws-merchant',
      publicKey: sharedKey,
      label: 'Vendor Settlement',
      tags: ['invoices'],
    });

    expect(subA.monitoredAddressId).toBe(subB.monitoredAddressId);
    expect(state.monitored.size).toBe(1);

    const delivered: any[] = [];
    const fanout1 = await fanOutAddressEvent(
      {
        publicKey: sharedKey,
        pagingToken: 'cursor-101',
        txHash: 'tx-abc',
        amount: '250.00',
        assetCode: 'USDC',
      },
      async (notification) => {
        delivered.push(notification);
      }
    );

    expect(fanout1.deliveredCount).toBe(2);
    expect(delivered.map((d) => [d.workspaceId, d.label])).toEqual([
      ['ws-freelancer', 'Client Treasury'],
      ['ws-merchant', 'Vendor Settlement'],
    ]);
    expect(state.monitored.get(sharedKey).lastCursor).toBe('cursor-101');

    // Removing Workspace A keeps MonitoredAddress and Workspace B active
    const unsub = await service.unsubscribeAddress('ws-freelancer', sharedKey);
    expect(unsub).toEqual({ removed: true, remainingSubscriptions: 1 });
    expect(state.monitored.has(sharedKey)).toBe(true);

    const deliveredAfter = [];
    const fanout2 = await fanOutAddressEvent(
      {
        publicKey: sharedKey,
        pagingToken: 'cursor-102',
        txHash: 'tx-def',
        amount: '100.00',
        assetCode: 'USDC',
      },
      async (notification) => {
        deliveredAfter.push(notification);
      }
    );

    expect(fanout2.deliveredCount).toBe(1);
    expect(deliveredAfter[0].workspaceId).toBe('ws-merchant');
  });
});
