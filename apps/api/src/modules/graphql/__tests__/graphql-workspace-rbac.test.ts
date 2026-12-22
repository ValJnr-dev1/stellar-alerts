import { ApolloServer } from '@apollo/server';
import { parse } from 'graphql';
import { describe, expect, it, vi } from 'vitest';
import { createResolvers } from '../graphql.resolvers';
import { typeDefs } from '../graphql.schema';
import {
  createWalletPaymentsLoader,
  GraphqlContext,
  resolveGraphqlWorkspaceContext,
  validateQueryLimits,
} from '../workspace-graphql-context';

describe('GraphQL workspace isolation, RBAC, query limits & DataLoader (#1115)', () => {
  it('enforces Role x Experience field permissions and rejects unauthorized soroban:read', async () => {
    const fakeRedis = { duplicate: vi.fn() } as any;
    const fakePrisma = {
      wallet: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      sorobanEvent: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'ev-1', contractId: 'C123', ledgerSeq: 100, topics: '["transfer"]', txHash: '0x1' },
        ]),
      },
    };

    const server = new ApolloServer<GraphqlContext>({
      typeDefs,
      resolvers: createResolvers(fakeRedis, { prismaClient: fakePrisma }),
    });

    const viewerCtx: GraphqlContext = {
      workspaceContext: resolveGraphqlWorkspaceContext({
        workspaceId: 'ws-1',
        userId: 'user-1',
        role: 'viewer',
        experience: 'developer',
      }),
    };

    const deniedRes = await server.executeOperation(
      { query: `query { sorobanEvents { id contractId } }` },
      { contextValue: viewerCtx },
    );
    expect(deniedRes.body.kind).toBe('single');
    if (deniedRes.body.kind === 'single') {
      expect(deniedRes.body.singleResult.errors?.[0].extensions?.code).toBe('FORBIDDEN');
    }

    const devCtx: GraphqlContext = {
      workspaceContext: resolveGraphqlWorkspaceContext({
        workspaceId: 'ws-1',
        userId: 'user-1',
        role: 'developer',
        experience: 'developer',
      }),
    };

    const okRes = await server.executeOperation(
      { query: `query { sorobanEvents { id contractId } }` },
      { contextValue: devCtx },
    );
    expect(okRes.body.kind).toBe('single');
    if (okRes.body.kind === 'single') {
      expect(okRes.body.singleResult.errors).toBeUndefined();
      expect(okRes.body.singleResult.data?.sorobanEvents).toHaveLength(1);
    }
    expect(fakePrisma.sorobanEvent.findMany).toHaveBeenCalledWith({
      where: { workspaceId: 'ws-1' },
    });
  });

  it('blocks queries exceeding maxDepth (6) or maxComplexity (250)', () => {
    const deepDoc = parse(`
      query Deep {
        a { b { c { d { e { f { g } } } } } }
      }
    `);
    expect(() => validateQueryLimits(deepDoc, { maxDepth: 6, maxComplexity: 250 })).toThrow(
      /exceeds maximum allowed depth/,
    );

    const wideFields = Array.from({ length: 30 }, (_, i) => `w${i}: wallets { id }`).join('\n');
    const complexDoc = parse(`query Wide { ${wideFields} }`);
    expect(() => validateQueryLimits(complexDoc, { maxDepth: 6, maxComplexity: 250 })).toThrow(
      /exceeds maximum allowed complexity/,
    );
  });

  it('batches nested wallets { payments } into <= 2 queries via per-request DataLoader', async () => {
    const fakeRedis = { duplicate: vi.fn() } as any;
    const walletFindMany = vi.fn().mockResolvedValue([
      { id: 'w1', address: 'G1', label: 'Primary', workspaceId: 'ws-1' },
      { id: 'w2', address: 'G2', label: 'Secondary', workspaceId: 'ws-1' },
      { id: 'w3', address: 'G3', label: 'Reserve', workspaceId: 'ws-1' },
    ]);
    const paymentFindMany = vi.fn().mockResolvedValue([
      {
        id: 'p1',
        walletId: 'w1',
        txHash: 'tx1',
        fromAddress: 'GA',
        amount: '10',
        asset: 'XLM',
        receivedAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'p2',
        walletId: 'w3',
        txHash: 'tx2',
        fromAddress: 'GB',
        amount: '25',
        asset: 'USDC',
        receivedAt: '2026-01-01T00:01:00Z',
      },
    ]);

    const server = new ApolloServer<GraphqlContext>({
      typeDefs,
      resolvers: createResolvers(fakeRedis, {
        prismaClient: { wallet: { findMany: walletFindMany } },
      }),
    });

    const wsCtx = resolveGraphqlWorkspaceContext({
      workspaceId: 'ws-1',
      userId: 'user-1',
      role: 'admin',
      experience: 'developer',
    })!;

    const res = await server.executeOperation(
      {
        query: `
          query {
            wallets {
              id
              payments {
                id
                amount
              }
            }
          }
        `,
      },
      {
        contextValue: {
          workspaceContext: wsCtx,
          loaders: {
            paymentsByWalletId: createWalletPaymentsLoader(
              async (walletIds) => paymentFindMany({ where: { walletId: { in: [...walletIds] } } }),
              wsCtx.workspaceId,
            ),
          },
        },
      },
    );

    expect(res.body.kind).toBe('single');
    if (res.body.kind === 'single') {
      expect(res.body.singleResult.errors).toBeUndefined();
      const wallets = res.body.singleResult.data?.wallets as any[];
      expect(wallets).toHaveLength(3);
      expect(wallets[0].payments).toHaveLength(1);
      expect(wallets[1].payments).toHaveLength(0);
      expect(wallets[2].payments).toHaveLength(1);
    }

    // 1 query for wallets + 1 batched query for all 3 wallets' payments = 2 queries total
    expect(walletFindMany).toHaveBeenCalledTimes(1);
    expect(paymentFindMany).toHaveBeenCalledTimes(1);
  });
});
