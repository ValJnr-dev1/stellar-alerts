/**
 * wallet-security-timeline.service.ts  (#1217)
 *
 * Normalises Horizon account-configuration operations into a typed, queryable
 * security timeline per watched wallet.
 *
 * Supported event types
 * ─────────────────────
 *  Signer management  : SIGNER_ADDED | SIGNER_REMOVED | SIGNER_WEIGHT_CHANGED
 *  Account lifecycle  : ACCOUNT_MERGE | ACCOUNT_MERGE_SOURCE
 *  Trustline auth     : TRUSTLINE_AUTHORIZED | TRUSTLINE_DEAUTHORIZED | TRUSTLINE_CLAWBACK
 *  Sponsorship        : SPONSORSHIP_ESTABLISHED | SPONSORSHIP_REMOVED
 *  Manage data        : MANAGE_DATA_SET | MANAGE_DATA_REMOVED
 *  Options changes    : HOME_DOMAIN_CHANGED | THRESHOLDS_CHANGED | FLAGS_CHANGED
 *
 * Design
 * ──────
 * • Each event carries the txHash, ledgerSeq, operationIndex, and a JSON
 *   `detail` blob holding source-specific fields.
 * • A composite unique constraint on (txHash, ledgerSeq, operationIndex,
 *   eventType) makes ingest idempotent — replaying the same operation
 *   produces an upsert, not a duplicate.
 * • Workspace scoping: every query filters by userId so tenants can never
 *   read each other's timelines.
 */

import { prisma } from '../../lib/prisma';

// ── Event type constants ──────────────────────────────────────────────────

export const SECURITY_EVENT_TYPES = {
  SIGNER_ADDED:              'SIGNER_ADDED',
  SIGNER_REMOVED:            'SIGNER_REMOVED',
  SIGNER_WEIGHT_CHANGED:     'SIGNER_WEIGHT_CHANGED',
  ACCOUNT_MERGE:             'ACCOUNT_MERGE',
  ACCOUNT_MERGE_SOURCE:      'ACCOUNT_MERGE_SOURCE',
  TRUSTLINE_AUTHORIZED:      'TRUSTLINE_AUTHORIZED',
  TRUSTLINE_DEAUTHORIZED:    'TRUSTLINE_DEAUTHORIZED',
  TRUSTLINE_CLAWBACK:        'TRUSTLINE_CLAWBACK',
  SPONSORSHIP_ESTABLISHED:   'SPONSORSHIP_ESTABLISHED',
  SPONSORSHIP_REMOVED:       'SPONSORSHIP_REMOVED',
  MANAGE_DATA_SET:           'MANAGE_DATA_SET',
  MANAGE_DATA_REMOVED:       'MANAGE_DATA_REMOVED',
  HOME_DOMAIN_CHANGED:       'HOME_DOMAIN_CHANGED',
  THRESHOLDS_CHANGED:        'THRESHOLDS_CHANGED',
  FLAGS_CHANGED:             'FLAGS_CHANGED',
} as const;

export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[keyof typeof SECURITY_EVENT_TYPES];
export type Severity = 'info' | 'warning' | 'critical';

// ── Normaliser helpers ────────────────────────────────────────────────────

/**
 * Maps a raw Horizon operation object to one or more normalised security
 * event descriptors.  Returns an empty array for operations that have no
 * security-timeline relevance.
 */
export interface NormalisedEvent {
  eventType: SecurityEventType;
  sourceType: string;
  txHash: string;
  ledgerSeq: number;
  operationIndex: number;
  affectedAccount: string | null;
  detail: Record<string, unknown>;
  severity: Severity;
  recordedAt: Date;
}

/**
 * Derives severity from event type.  Clawback and deauthorisation are
 * critical; signer changes and merge are warnings; everything else is info.
 */
export function deriveSeverity(eventType: SecurityEventType): Severity {
  const critical: SecurityEventType[] = [
    'TRUSTLINE_CLAWBACK',
    'TRUSTLINE_DEAUTHORIZED',
    'ACCOUNT_MERGE',
    'ACCOUNT_MERGE_SOURCE',
  ];
  const warning: SecurityEventType[] = [
    'SIGNER_ADDED',
    'SIGNER_REMOVED',
    'SIGNER_WEIGHT_CHANGED',
    'FLAGS_CHANGED',
    'THRESHOLDS_CHANGED',
  ];
  if ((critical as string[]).includes(eventType)) return 'critical';
  if ((warning as string[]).includes(eventType)) return 'warning';
  return 'info';
}

/**
 * Normalises a raw Horizon operation record into zero or more typed events.
 *
 * @param op          Raw Horizon operation object (from getOperationsForTransaction / streaming).
 * @param txHash      Transaction hash this operation belongs to.
 * @param ledgerSeq   Ledger sequence number.
 * @param opIndex     Zero-based index of the operation within the transaction.
 * @param walletKey   The watched wallet's public key (used to scope source operations).
 */
export function normaliseOperation(
  op: Record<string, unknown>,
  txHash: string,
  ledgerSeq: number,
  opIndex: number,
  walletKey: string,
): NormalisedEvent[] {
  const type = (op.type as string) ?? '';
  const recordedAt = op.created_at ? new Date(op.created_at as string) : new Date();
  const events: NormalisedEvent[] = [];

  const base = { txHash, ledgerSeq, operationIndex: opIndex, recordedAt };

  switch (type) {
    case 'set_options': {
      const signerKey = op.signer_key as string | undefined;
      const signerWeight = op.signer_weight as number | undefined;

      if (signerKey !== undefined && signerWeight !== undefined) {
        if (signerWeight === 0) {
          events.push({ ...base, eventType: 'SIGNER_REMOVED', sourceType: type, affectedAccount: signerKey, severity: deriveSeverity('SIGNER_REMOVED'), detail: { signerKey, signerWeight } });
        } else {
          // Try to distinguish added vs weight-changed by weight value alone
          const isNewSigner = signerWeight > 0;
          const eventType: SecurityEventType = isNewSigner ? 'SIGNER_ADDED' : 'SIGNER_WEIGHT_CHANGED';
          events.push({ ...base, eventType, sourceType: type, affectedAccount: signerKey, severity: deriveSeverity(eventType), detail: { signerKey, signerWeight } });
        }
      }

      if (op.home_domain !== undefined) {
        events.push({ ...base, eventType: 'HOME_DOMAIN_CHANGED', sourceType: type, affectedAccount: walletKey, severity: deriveSeverity('HOME_DOMAIN_CHANGED'), detail: { homeDomain: op.home_domain } });
      }

      const hasThresholds = ['low_threshold', 'med_threshold', 'high_threshold'].some((k) => op[k] !== undefined);
      if (hasThresholds) {
        events.push({ ...base, eventType: 'THRESHOLDS_CHANGED', sourceType: type, affectedAccount: walletKey, severity: deriveSeverity('THRESHOLDS_CHANGED'), detail: { lowThreshold: op.low_threshold, medThreshold: op.med_threshold, highThreshold: op.high_threshold } });
      }

      const setFlags = op.set_flags_s as string[] | undefined;
      const clearFlags = op.clear_flags_s as string[] | undefined;
      if ((setFlags && setFlags.length > 0) || (clearFlags && clearFlags.length > 0)) {
        events.push({ ...base, eventType: 'FLAGS_CHANGED', sourceType: type, affectedAccount: walletKey, severity: deriveSeverity('FLAGS_CHANGED'), detail: { setFlags: setFlags ?? [], clearFlags: clearFlags ?? [] } });
      }
      break;
    }

    case 'account_merge': {
      // The watched wallet is the source being merged
      if (walletKey === (op.source_account ?? op.account)) {
        events.push({ ...base, eventType: 'ACCOUNT_MERGE_SOURCE', sourceType: type, affectedAccount: op.into as string ?? null, severity: deriveSeverity('ACCOUNT_MERGE_SOURCE'), detail: { mergedInto: op.into } });
      } else {
        events.push({ ...base, eventType: 'ACCOUNT_MERGE', sourceType: type, affectedAccount: op.account as string ?? null, severity: deriveSeverity('ACCOUNT_MERGE'), detail: { mergedAccount: op.account, receivingAccount: op.into } });
      }
      break;
    }

    case 'set_trust_line_flags': {
      const clearFlagsS = (op.clear_flags_s as string ?? '').toLowerCase();
      const setFlagsS = (op.set_flags_s as string ?? '').toLowerCase();
      if (clearFlagsS.includes('authorized')) {
        events.push({ ...base, eventType: 'TRUSTLINE_DEAUTHORIZED', sourceType: type, affectedAccount: op.trustor as string ?? null, severity: deriveSeverity('TRUSTLINE_DEAUTHORIZED'), detail: { asset: op.asset_code, issuer: op.asset_issuer, trustor: op.trustor, clearFlags: op.clear_flags_s, setFlags: op.set_flags_s } });
      } else {
        events.push({ ...base, eventType: 'TRUSTLINE_AUTHORIZED', sourceType: type, affectedAccount: op.trustor as string ?? null, severity: deriveSeverity('TRUSTLINE_AUTHORIZED'), detail: { asset: op.asset_code, issuer: op.asset_issuer, trustor: op.trustor, setFlags: op.set_flags_s } });
      }
      break;
    }

    case 'allow_trust': {
      const authorized = op.authorize as boolean;
      events.push({ ...base, eventType: authorized ? 'TRUSTLINE_AUTHORIZED' : 'TRUSTLINE_DEAUTHORIZED', sourceType: type, affectedAccount: op.trustee as string ?? null, severity: deriveSeverity(authorized ? 'TRUSTLINE_AUTHORIZED' : 'TRUSTLINE_DEAUTHORIZED'), detail: { asset: op.asset_code, trustee: op.trustee, authorized } });
      break;
    }

    case 'clawback': {
      events.push({ ...base, eventType: 'TRUSTLINE_CLAWBACK', sourceType: type, affectedAccount: op.from as string ?? null, severity: deriveSeverity('TRUSTLINE_CLAWBACK'), detail: { asset: op.asset_code, issuer: op.asset_issuer, from: op.from, amount: op.amount } });
      break;
    }

    case 'begin_sponsoring_future_reserves': {
      events.push({ ...base, eventType: 'SPONSORSHIP_ESTABLISHED', sourceType: type, affectedAccount: op.sponsored_id as string ?? null, severity: deriveSeverity('SPONSORSHIP_ESTABLISHED'), detail: { sponsor: op.source_account ?? op.account, sponsoredId: op.sponsored_id } });
      break;
    }

    case 'end_sponsoring_future_reserves': {
      events.push({ ...base, eventType: 'SPONSORSHIP_REMOVED', sourceType: type, affectedAccount: walletKey, severity: deriveSeverity('SPONSORSHIP_REMOVED'), detail: { account: walletKey } });
      break;
    }

    case 'manage_data': {
      const hasValue = op.value !== null && op.value !== undefined && op.value !== '';
      events.push({ ...base, eventType: hasValue ? 'MANAGE_DATA_SET' : 'MANAGE_DATA_REMOVED', sourceType: type, affectedAccount: walletKey, severity: deriveSeverity(hasValue ? 'MANAGE_DATA_SET' : 'MANAGE_DATA_REMOVED'), detail: { name: op.name, hasValue } });
      break;
    }
  }

  return events;
}

// ── Service ───────────────────────────────────────────────────────────────

export interface TimelineFilter {
  eventType?: SecurityEventType | SecurityEventType[];
  severity?: Severity | Severity[];
  fromLedger?: number;
  toLedger?: number;
  fromDate?: Date;
  toDate?: Date;
  walletId?: string;
  /** Cursor-based pagination: ID of the last seen record */
  afterId?: string;
  limit?: number;
}

export interface TimelinePage {
  events: any[];
  nextCursor: string | null;
  total: number;
}

export class WalletSecurityTimelineService {
  /**
   * Ingests a raw Horizon operation and persists any normalised security
   * events produced by the normaliser.  Idempotent: existing records for
   * the same (txHash, ledgerSeq, operationIndex, eventType) tuple are
   * skipped via upsert.
   */
  async ingestOperation(
    walletId: string,
    userId: string,
    op: Record<string, unknown>,
    txHash: string,
    ledgerSeq: number,
    opIndex: number,
    walletKey: string,
  ): Promise<number> {
    const normalised = normaliseOperation(op, txHash, ledgerSeq, opIndex, walletKey);
    if (normalised.length === 0) return 0;

    let inserted = 0;
    for (const event of normalised) {
      await (prisma as any).walletSecurityEvent.upsert({
        where: {
          txHash_ledgerSeq_operationIndex_eventType: {
            txHash: event.txHash,
            ledgerSeq: event.ledgerSeq,
            operationIndex: event.operationIndex,
            eventType: event.eventType,
          },
        },
        create: {
          walletId,
          userId,
          eventType: event.eventType,
          sourceType: event.sourceType,
          txHash: event.txHash,
          ledgerSeq: event.ledgerSeq,
          operationIndex: event.operationIndex,
          affectedAccount: event.affectedAccount,
          detail: event.detail,
          severity: event.severity,
          recordedAt: event.recordedAt,
        },
        update: {}, // idempotent — no field overwrites on conflict
      });
      inserted++;
    }
    return inserted;
  }

  /**
   * Returns a paginated, workspace-scoped timeline for the authenticated user.
   * All filters are applied server-side using indexed columns.
   */
  async getTimeline(userId: string, filter: TimelineFilter = {}): Promise<TimelinePage> {
    const limit = Math.min(filter.limit ?? 50, 200);

    const where: Record<string, unknown> = { userId };

    if (filter.walletId) where.walletId = filter.walletId;

    if (filter.eventType) {
      where.eventType = Array.isArray(filter.eventType)
        ? { in: filter.eventType }
        : filter.eventType;
    }

    if (filter.severity) {
      where.severity = Array.isArray(filter.severity)
        ? { in: filter.severity }
        : filter.severity;
    }

    if (filter.fromLedger !== undefined || filter.toLedger !== undefined) {
      where.ledgerSeq = {};
      if (filter.fromLedger !== undefined) (where.ledgerSeq as any).gte = filter.fromLedger;
      if (filter.toLedger !== undefined) (where.ledgerSeq as any).lte = filter.toLedger;
    }

    if (filter.fromDate !== undefined || filter.toDate !== undefined) {
      where.recordedAt = {};
      if (filter.fromDate !== undefined) (where.recordedAt as any).gte = filter.fromDate;
      if (filter.toDate !== undefined) (where.recordedAt as any).lte = filter.toDate;
    }

    if (filter.afterId) {
      where.id = { gt: filter.afterId };
    }

    const [events, total] = await Promise.all([
      (prisma as any).walletSecurityEvent.findMany({
        where,
        orderBy: [{ ledgerSeq: 'desc' }, { operationIndex: 'desc' }],
        take: limit,
        include: { wallet: { select: { publicKey: true, label: true } } },
      }),
      (prisma as any).walletSecurityEvent.count({ where }),
    ]);

    const nextCursor = events.length === limit ? events[events.length - 1].id : null;
    return { events, nextCursor, total };
  }

  async getEvent(userId: string, eventId: string) {
    const event = await (prisma as any).walletSecurityEvent.findUnique({ where: { id: eventId } });
    if (!event || event.userId !== userId) return null;
    return event;
  }
}

export const walletSecurityTimelineService = new WalletSecurityTimelineService();
