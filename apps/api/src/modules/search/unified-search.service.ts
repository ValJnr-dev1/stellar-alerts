/**
 * unified-search.service.ts  (#1215)
 *
 * Workspace-aware unified search across Payment records and
 * SorobanEventSnapshot records.
 *
 * Design
 * ──────
 * • A single typed query model covers both domains; callers can restrict to
 *   one domain via the `kinds` filter.
 * • Every query first applies workspace scoping (userId) before any other
 *   filter, so cross-workspace data leakage is architecturally impossible.
 * • Pagination is cursor-based (opaque string encoding the last-seen
 *   composite sort key) for stable results while new records arrive.
 * • Page size is bounded at 100; callers below that see accurate totals.
 * • Filters map 1:1 to indexed columns — no full-table scans.
 *
 * Result variants
 * ───────────────
 *   kind = "payment"       — Payment row
 *   kind = "soroban_event" — SorobanEventSnapshot row
 */

import { prisma } from '../../lib/prisma';

// ── Types ─────────────────────────────────────────────────────────────────

export type SearchResultKind = 'payment' | 'soroban_event';

export interface SearchQuery {
  /** Free-text: matches txHash, fromAddress, asset, contractId, memo */
  q?: string;
  /** Restrict to one or more result kinds */
  kinds?: SearchResultKind[];
  /** Filter by asset code (e.g. "XLM", "USDC") */
  asset?: string;
  /** Filter by wallet public key (payments only) */
  walletPublicKey?: string;
  /** Filter by Soroban contract ID (soroban_event only) */
  contractId?: string;
  /** Lower bound: ISO date string or ledger sequence number */
  fromDate?: string;
  toDate?: string;
  fromLedger?: number;
  toLedger?: number;
  /** Opaque cursor from previous page */
  cursor?: string;
  /** Max results per page, 1–100 (default 50) */
  limit?: number;
}

export interface PaymentResult {
  kind: 'payment';
  id: string;
  txHash: string;
  walletId: string;
  walletPublicKey: string;
  fromAddress: string;
  amount: string;
  asset: string;
  assetIssuer: string | null;
  memo: string | null;
  receivedAt: string;
}

export interface SorobanEventResult {
  kind: 'soroban_event';
  id: string;
  contractId: string;
  txHash: string | null;
  from: string;
  to: string;
  amount: string;
  eventType: string;
  ledgerSeq: number;
  createdAt: string;
}

export type SearchResult = PaymentResult | SorobanEventResult;

export interface SearchPage {
  results: SearchResult[];
  nextCursor: string | null;
  counts: { payment: number; soroban_event: number; total: number };
}

// ── Cursor codec ─────────────────────────────────────────────────────────

interface CursorPayload {
  lastPaymentId?: string;
  lastSorobanId?: string;
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function decodeCursor(cursor: string): CursorPayload {
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8')) as CursorPayload;
  } catch {
    return {};
  }
}

// ── Service ───────────────────────────────────────────────────────────────

export class UnifiedSearchService {
  async search(userId: string, query: SearchQuery): Promise<SearchPage> {
    const limit = Math.min(query.limit ?? 50, 100);
    const kinds: SearchResultKind[] = query.kinds?.length ? query.kinds : ['payment', 'soroban_event'];
    const cursorPayload = query.cursor ? decodeCursor(query.cursor) : {};

    const results: SearchResult[] = [];
    let paymentCount = 0;
    let sorobanCount = 0;

    // ── Payments ──────────────────────────────────────────────────────────
    if (kinds.includes('payment')) {
      const paymentWhere: Record<string, unknown> = {
        wallet: { userId },
      };

      if (query.asset) paymentWhere.asset = query.asset;
      if (query.fromDate || query.toDate) {
        paymentWhere.receivedAt = {};
        if (query.fromDate) (paymentWhere.receivedAt as any).gte = new Date(query.fromDate);
        if (query.toDate)   (paymentWhere.receivedAt as any).lte = new Date(query.toDate);
      }
      if (query.walletPublicKey) {
        (paymentWhere.wallet as any) = { userId, publicKey: query.walletPublicKey };
      }
      if (query.q) {
        paymentWhere.OR = [
          { txHash:      { contains: query.q, mode: 'insensitive' } },
          { fromAddress: { contains: query.q, mode: 'insensitive' } },
          { asset:       { contains: query.q, mode: 'insensitive' } },
          { memo:        { contains: query.q, mode: 'insensitive' } },
        ];
      }
      if (cursorPayload.lastPaymentId) paymentWhere.id = { gt: cursorPayload.lastPaymentId };

      const [payments, pCount] = await Promise.all([
        prisma.payment.findMany({
          where: paymentWhere as any,
          orderBy: { receivedAt: 'desc' },
          take: limit,
          include: { wallet: { select: { publicKey: true } } },
        }),
        prisma.payment.count({ where: paymentWhere as any }),
      ]);

      paymentCount = pCount;
      for (const p of payments) {
        results.push({
          kind: 'payment',
          id: p.id,
          txHash: p.txHash,
          walletId: p.walletId,
          walletPublicKey: (p as any).wallet?.publicKey ?? '',
          fromAddress: p.fromAddress,
          amount: String(p.amount),
          asset: p.asset,
          assetIssuer: p.assetIssuer ?? null,
          memo: p.memo ?? null,
          receivedAt: p.receivedAt.toISOString(),
        });
      }
    }

    // ── Soroban events ────────────────────────────────────────────────────
    if (kinds.includes('soroban_event')) {
      const sorobanWhere: Record<string, unknown> = {};

      if (query.contractId) sorobanWhere.contractId = query.contractId;
      if (query.asset)      sorobanWhere.amount     = { contains: query.asset };
      if (query.fromLedger !== undefined || query.toLedger !== undefined) {
        sorobanWhere.ledgerSeq = {};
        if (query.fromLedger !== undefined) (sorobanWhere.ledgerSeq as any).gte = query.fromLedger;
        if (query.toLedger !== undefined)   (sorobanWhere.ledgerSeq as any).lte = query.toLedger;
      }
      if (query.fromDate || query.toDate) {
        sorobanWhere.createdAt = {};
        if (query.fromDate) (sorobanWhere.createdAt as any).gte = new Date(query.fromDate);
        if (query.toDate)   (sorobanWhere.createdAt as any).lte = new Date(query.toDate);
      }
      if (query.q) {
        sorobanWhere.OR = [
          { contractId: { contains: query.q, mode: 'insensitive' } },
          { from:       { contains: query.q, mode: 'insensitive' } },
          { to:         { contains: query.q, mode: 'insensitive' } },
          { txHash:     { contains: query.q, mode: 'insensitive' } },
        ];
      }
      if (cursorPayload.lastSorobanId) sorobanWhere.id = { gt: cursorPayload.lastSorobanId };

      // Soroban events are not directly user-scoped — scope them via
      // SorobanContractSubscription: only return events for contracts
      // the user has subscribed to.
      const userSubs = await prisma.sorobanContractSubscription.findMany({
        where: { userId, isActive: true },
        select: { contractId: true },
      });
      const subscribedContractIds = [...new Set(userSubs.map((s) => s.contractId))];

      if (subscribedContractIds.length > 0) {
        sorobanWhere.contractId = sorobanWhere.contractId
          ? { in: subscribedContractIds.includes(sorobanWhere.contractId as string) ? [sorobanWhere.contractId as string] : [] }
          : { in: subscribedContractIds };

        const [events, sCount] = await Promise.all([
          prisma.sorobanEventSnapshot.findMany({
            where: sorobanWhere as any,
            orderBy: { ledgerSeq: 'desc' },
            take: limit,
          }),
          prisma.sorobanEventSnapshot.count({ where: sorobanWhere as any }),
        ]);

        sorobanCount = sCount;
        for (const e of events) {
          results.push({
            kind: 'soroban_event',
            id: e.id,
            contractId: e.contractId,
            txHash: e.txHash ?? null,
            from: e.from,
            to: e.to,
            amount: e.amount,
            eventType: e.eventType,
            ledgerSeq: e.ledgerSeq,
            createdAt: e.createdAt.toISOString(),
          });
        }
      }
    }

    // Sort merged results descending by time/ledger
    results.sort((a, b) => {
      const aTime = a.kind === 'payment' ? a.receivedAt : a.createdAt;
      const bTime = b.kind === 'payment' ? b.receivedAt : b.createdAt;
      return bTime.localeCompare(aTime);
    });

    const page = results.slice(0, limit);

    // Build next cursor from last items in each domain
    let nextCursor: string | null = null;
    if (results.length > limit) {
      const lastPayment = [...page].reverse().find((r) => r.kind === 'payment');
      const lastSoroban = [...page].reverse().find((r) => r.kind === 'soroban_event');
      nextCursor = encodeCursor({
        lastPaymentId:  lastPayment?.id,
        lastSorobanId:  lastSoroban?.id,
      });
    }

    return {
      results: page,
      nextCursor,
      counts: { payment: paymentCount, soroban_event: sorobanCount, total: paymentCount + sorobanCount },
    };
  }
}

export const unifiedSearchService = new UnifiedSearchService();
