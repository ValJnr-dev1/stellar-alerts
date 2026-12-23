import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  normaliseOperation,
  deriveSeverity,
  WalletSecurityTimelineService,
  SECURITY_EVENT_TYPES,
} from '../wallet-security-timeline.service';

// ── deriveSeverity ─────────────────────────────────────────────────────────

describe('deriveSeverity()', () => {
  it('classifies TRUSTLINE_CLAWBACK as critical', () => {
    expect(deriveSeverity('TRUSTLINE_CLAWBACK')).toBe('critical');
  });
  it('classifies TRUSTLINE_DEAUTHORIZED as critical', () => {
    expect(deriveSeverity('TRUSTLINE_DEAUTHORIZED')).toBe('critical');
  });
  it('classifies ACCOUNT_MERGE as critical', () => {
    expect(deriveSeverity('ACCOUNT_MERGE')).toBe('critical');
  });
  it('classifies SIGNER_ADDED as warning', () => {
    expect(deriveSeverity('SIGNER_ADDED')).toBe('warning');
  });
  it('classifies SIGNER_REMOVED as warning', () => {
    expect(deriveSeverity('SIGNER_REMOVED')).toBe('warning');
  });
  it('classifies FLAGS_CHANGED as warning', () => {
    expect(deriveSeverity('FLAGS_CHANGED')).toBe('warning');
  });
  it('classifies MANAGE_DATA_SET as info', () => {
    expect(deriveSeverity('MANAGE_DATA_SET')).toBe('info');
  });
  it('classifies HOME_DOMAIN_CHANGED as info', () => {
    expect(deriveSeverity('HOME_DOMAIN_CHANGED')).toBe('info');
  });
});

// ── normaliseOperation fixtures ────────────────────────────────────────────

const WALLET = 'GABC1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const TX = 'deadbeef1234deadbeef1234deadbeef1234deadbeef1234deadbeef1234dead';
const LEDGER = 1000;

function base(type: string, extra: Record<string, unknown> = {}) {
  return { type, created_at: '2026-07-21T10:00:00Z', ...extra };
}

describe('normaliseOperation() — signer events', () => {
  it('emits SIGNER_ADDED for set_options with signer_weight > 0', () => {
    const events = normaliseOperation(
      base('set_options', { signer_key: 'GNEW1', signer_weight: 1 }),
      TX, LEDGER, 0, WALLET,
    );
    expect(events).toHaveLength(1);
    expect(events[0].eventType).toBe('SIGNER_ADDED');
    expect(events[0].detail.signerKey).toBe('GNEW1');
  });

  it('emits SIGNER_REMOVED for set_options with signer_weight = 0', () => {
    const events = normaliseOperation(
      base('set_options', { signer_key: 'GOLD1', signer_weight: 0 }),
      TX, LEDGER, 0, WALLET,
    );
    expect(events).toHaveLength(1);
    expect(events[0].eventType).toBe('SIGNER_REMOVED');
  });

  it('emits THRESHOLDS_CHANGED for set_options with threshold fields', () => {
    const events = normaliseOperation(
      base('set_options', { low_threshold: 1, med_threshold: 2, high_threshold: 3 }),
      TX, LEDGER, 0, WALLET,
    );
    const thresholds = events.find((e) => e.eventType === 'THRESHOLDS_CHANGED');
    expect(thresholds).toBeDefined();
  });

  it('emits FLAGS_CHANGED for set_options with set_flags_s', () => {
    const events = normaliseOperation(
      base('set_options', { set_flags_s: ['auth_required'] }),
      TX, LEDGER, 0, WALLET,
    );
    expect(events.some((e) => e.eventType === 'FLAGS_CHANGED')).toBe(true);
  });

  it('emits HOME_DOMAIN_CHANGED for set_options with home_domain', () => {
    const events = normaliseOperation(
      base('set_options', { home_domain: 'example.com' }),
      TX, LEDGER, 0, WALLET,
    );
    expect(events.some((e) => e.eventType === 'HOME_DOMAIN_CHANGED')).toBe(true);
  });

  it('can emit multiple events from one set_options op', () => {
    const events = normaliseOperation(
      base('set_options', {
        signer_key: 'GNEW', signer_weight: 1,
        home_domain: 'newdomain.com',
        low_threshold: 1,
      }),
      TX, LEDGER, 0, WALLET,
    );
    expect(events.length).toBeGreaterThanOrEqual(3);
  });
});

describe('normaliseOperation() — account merge', () => {
  it('emits ACCOUNT_MERGE_SOURCE when wallet is the source', () => {
    const events = normaliseOperation(
      base('account_merge', { account: WALLET, into: 'GDEST1' }),
      TX, LEDGER, 0, WALLET,
    );
    expect(events[0].eventType).toBe('ACCOUNT_MERGE_SOURCE');
    expect(events[0].severity).toBe('critical');
  });

  it('emits ACCOUNT_MERGE when wallet observes a merge from elsewhere', () => {
    const events = normaliseOperation(
      base('account_merge', { account: 'GOTHER1', into: WALLET }),
      TX, LEDGER, 0, WALLET,
    );
    expect(events[0].eventType).toBe('ACCOUNT_MERGE');
  });
});

describe('normaliseOperation() — trustline auth', () => {
  it('emits TRUSTLINE_DEAUTHORIZED when clear_flags_s contains authorized', () => {
    const events = normaliseOperation(
      base('set_trust_line_flags', {
        trustor: 'GTRUSTOR1', asset_code: 'USDC',
        asset_issuer: 'GISSUER1', clear_flags_s: 'authorized',
      }),
      TX, LEDGER, 0, WALLET,
    );
    expect(events[0].eventType).toBe('TRUSTLINE_DEAUTHORIZED');
    expect(events[0].severity).toBe('critical');
  });

  it('emits TRUSTLINE_AUTHORIZED when flags do not clear auth', () => {
    const events = normaliseOperation(
      base('set_trust_line_flags', {
        trustor: 'GTRUSTOR1', asset_code: 'USDC', set_flags_s: 'authorized',
      }),
      TX, LEDGER, 0, WALLET,
    );
    expect(events[0].eventType).toBe('TRUSTLINE_AUTHORIZED');
  });

  it('emits TRUSTLINE_CLAWBACK for clawback operation', () => {
    const events = normaliseOperation(
      base('clawback', { from: 'GVICTIM1', asset_code: 'USDC', amount: '100' }),
      TX, LEDGER, 0, WALLET,
    );
    expect(events[0].eventType).toBe('TRUSTLINE_CLAWBACK');
    expect(events[0].severity).toBe('critical');
    expect(events[0].detail.amount).toBe('100');
  });
});

describe('normaliseOperation() — sponsorship', () => {
  it('emits SPONSORSHIP_ESTABLISHED for begin_sponsoring_future_reserves', () => {
    const events = normaliseOperation(
      base('begin_sponsoring_future_reserves', { sponsored_id: 'GSPONSORED1' }),
      TX, LEDGER, 0, WALLET,
    );
    expect(events[0].eventType).toBe('SPONSORSHIP_ESTABLISHED');
  });

  it('emits SPONSORSHIP_REMOVED for end_sponsoring_future_reserves', () => {
    const events = normaliseOperation(
      base('end_sponsoring_future_reserves'),
      TX, LEDGER, 0, WALLET,
    );
    expect(events[0].eventType).toBe('SPONSORSHIP_REMOVED');
  });
});

describe('normaliseOperation() — manage data', () => {
  it('emits MANAGE_DATA_SET when value is present', () => {
    const events = normaliseOperation(
      base('manage_data', { name: 'kyc_level', value: '2' }),
      TX, LEDGER, 0, WALLET,
    );
    expect(events[0].eventType).toBe('MANAGE_DATA_SET');
  });

  it('emits MANAGE_DATA_REMOVED when value is null', () => {
    const events = normaliseOperation(
      base('manage_data', { name: 'kyc_level', value: null }),
      TX, LEDGER, 0, WALLET,
    );
    expect(events[0].eventType).toBe('MANAGE_DATA_REMOVED');
  });
});

describe('normaliseOperation() — unknown / irrelevant operations', () => {
  it('returns empty array for payment operations', () => {
    expect(normaliseOperation(base('payment'), TX, LEDGER, 0, WALLET)).toHaveLength(0);
  });
  it('returns empty array for create_account operations', () => {
    expect(normaliseOperation(base('create_account'), TX, LEDGER, 0, WALLET)).toHaveLength(0);
  });
  it('returns empty array for unknown operation type', () => {
    expect(normaliseOperation(base('some_future_op'), TX, LEDGER, 0, WALLET)).toHaveLength(0);
  });
});

describe('normaliseOperation() — idempotency fields', () => {
  it('populates txHash, ledgerSeq, operationIndex on every event', () => {
    const events = normaliseOperation(
      base('set_options', { signer_key: 'GNEW', signer_weight: 1 }),
      TX, LEDGER, 2, WALLET,
    );
    expect(events[0].txHash).toBe(TX);
    expect(events[0].ledgerSeq).toBe(LEDGER);
    expect(events[0].operationIndex).toBe(2);
  });
});

// ── WalletSecurityTimelineService — DB-mocked ──────────────────────────────

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));

describe('WalletSecurityTimelineService', () => {
  beforeEach(() => vi.clearAllMocks());

  describe('ingestOperation()', () => {
    it('calls upsert for each normalised event and returns count', async () => {
      const { prisma: p } = require('../../../lib/prisma');
      const upsertMock = vi.fn().mockResolvedValue({});
      (p as any).walletSecurityEvent = { upsert: upsertMock };

      const svc = new WalletSecurityTimelineService();
      // set_options with signer + home_domain → 2 events
      const count = await svc.ingestOperation(
        'wlt-1', 'usr-1',
        base('set_options', { signer_key: 'GNEW', signer_weight: 1, home_domain: 'x.com' }),
        TX, LEDGER, 0, WALLET,
      );
      expect(count).toBe(2);
      expect(upsertMock).toHaveBeenCalledTimes(2);
    });

    it('returns 0 for irrelevant operations (no DB calls)', async () => {
      const { prisma: p } = require('../../../lib/prisma');
      (p as any).walletSecurityEvent = { upsert: vi.fn() };
      const svc = new WalletSecurityTimelineService();
      const count = await svc.ingestOperation('wlt-1', 'usr-1', base('payment'), TX, LEDGER, 0, WALLET);
      expect(count).toBe(0);
      expect((p as any).walletSecurityEvent.upsert).not.toHaveBeenCalled();
    });

    it('passes idempotency compound key to upsert where clause', async () => {
      const { prisma: p } = require('../../../lib/prisma');
      const upsertMock = vi.fn().mockResolvedValue({});
      (p as any).walletSecurityEvent = { upsert: upsertMock };

      const svc = new WalletSecurityTimelineService();
      await svc.ingestOperation('wlt-1', 'usr-1', base('set_options', { signer_key: 'G', signer_weight: 1 }), TX, LEDGER, 3, WALLET);

      const call = upsertMock.mock.calls[0][0];
      expect(call.where.txHash_ledgerSeq_operationIndex_eventType).toMatchObject({
        txHash: TX, ledgerSeq: LEDGER, operationIndex: 3, eventType: 'SIGNER_ADDED',
      });
      // update is empty for idempotency
      expect(call.update).toEqual({});
    });
  });

  describe('getTimeline()', () => {
    it('scopes query to userId', async () => {
      const { prisma: p } = require('../../../lib/prisma');
      const findManyMock = vi.fn().mockResolvedValue([]);
      const countMock = vi.fn().mockResolvedValue(0);
      (p as any).walletSecurityEvent = { findMany: findManyMock, count: countMock };

      const svc = new WalletSecurityTimelineService();
      await svc.getTimeline('usr-99');

      const whereArg = findManyMock.mock.calls[0][0].where;
      expect(whereArg.userId).toBe('usr-99');
    });

    it('applies eventType filter', async () => {
      const { prisma: p } = require('../../../lib/prisma');
      const findManyMock = vi.fn().mockResolvedValue([]);
      const countMock = vi.fn().mockResolvedValue(0);
      (p as any).walletSecurityEvent = { findMany: findManyMock, count: countMock };

      const svc = new WalletSecurityTimelineService();
      await svc.getTimeline('usr-1', { eventType: 'SIGNER_ADDED' });

      const where = findManyMock.mock.calls[0][0].where;
      expect(where.eventType).toBe('SIGNER_ADDED');
    });

    it('enforces max limit of 200', async () => {
      const { prisma: p } = require('../../../lib/prisma');
      const findManyMock = vi.fn().mockResolvedValue([]);
      (p as any).walletSecurityEvent = { findMany: findManyMock, count: vi.fn().mockResolvedValue(0) };

      const svc = new WalletSecurityTimelineService();
      await svc.getTimeline('usr-1', { limit: 9999 });

      expect(findManyMock.mock.calls[0][0].take).toBe(200);
    });

    it('returns null nextCursor when results < limit', async () => {
      const { prisma: p } = require('../../../lib/prisma');
      (p as any).walletSecurityEvent = {
        findMany: vi.fn().mockResolvedValue([{ id: 'evt-1' }, { id: 'evt-2' }]),
        count: vi.fn().mockResolvedValue(2),
      };
      const svc = new WalletSecurityTimelineService();
      const page = await svc.getTimeline('usr-1', { limit: 50 });
      expect(page.nextCursor).toBeNull();
    });

    it('denies cross-workspace access (getEvent returns null for wrong userId)', async () => {
      const { prisma: p } = require('../../../lib/prisma');
      (p as any).walletSecurityEvent = {
        findUnique: vi.fn().mockResolvedValue({ id: 'evt-x', userId: 'usr-owner' }),
      };
      const svc = new WalletSecurityTimelineService();
      const result = await svc.getEvent('usr-other', 'evt-x');
      expect(result).toBeNull();
    });
  });
});
