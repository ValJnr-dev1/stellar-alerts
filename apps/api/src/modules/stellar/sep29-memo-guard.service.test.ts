import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('../../lib/stellar', () => ({
  stellar: { getAccountDataEntries: vi.fn() },
}));
vi.mock('../../lib/redis', () => ({
  redisCache: { get: vi.fn(), set: vi.fn() },
}));

import { stellar } from '../../lib/stellar';
import { redisCache } from '../../lib/redis';
import {
  checkIncomingPaymentMemo,
  decodeMemoRequiredFlag,
  isMemoRequired,
  MEMO_REQUIRED_VIOLATION_TAG,
} from './sep29-memo-guard.service';

describe('decodeMemoRequiredFlag', () => {
  it('decodes base64 "MQ==" ("1") as required', () => {
    expect(decodeMemoRequiredFlag(Buffer.from('1').toString('base64'))).toBe(true);
  });

  it('treats any other value, absence, or malformed base64 as not required', () => {
    expect(decodeMemoRequiredFlag(Buffer.from('0').toString('base64'))).toBe(false);
    expect(decodeMemoRequiredFlag(null)).toBe(false);
    expect(decodeMemoRequiredFlag(undefined)).toBe(false);
    expect(decodeMemoRequiredFlag('not-valid-base64!!!')).toBe(false);
  });
});

describe('isMemoRequired', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns the cached value without calling Horizon when present', async () => {
    vi.mocked(redisCache.get).mockResolvedValue('1');
    expect(await isMemoRequired('G123')).toBe(true);
    expect(stellar.getAccountDataEntries).not.toHaveBeenCalled();
  });

  it('fetches from Horizon and caches on a cache miss', async () => {
    vi.mocked(redisCache.get).mockResolvedValue(null);
    vi.mocked(stellar.getAccountDataEntries).mockResolvedValue({
      'config.memo_required': Buffer.from('1').toString('base64'),
    });
    expect(await isMemoRequired('G123')).toBe(true);
    expect(redisCache.set).toHaveBeenCalledWith(expect.stringContaining('G123'), '1', expect.any(Number));
  });

  it('is false when Horizon returns no data entries', async () => {
    vi.mocked(redisCache.get).mockResolvedValue(null);
    vi.mocked(stellar.getAccountDataEntries).mockResolvedValue(null);
    expect(await isMemoRequired('G123')).toBe(false);
  });
});

describe('checkIncomingPaymentMemo', () => {
  beforeEach(() => vi.clearAllMocks());

  it('never flags a payment that has a memo', async () => {
    const result = await checkIncomingPaymentMemo('G123', 'order-42');
    expect(result).toEqual({ violatesMemoRequired: false, tag: null });
    expect(redisCache.get).not.toHaveBeenCalled();
  });

  it('flags a memo-less payment to an account requiring one', async () => {
    vi.mocked(redisCache.get).mockResolvedValue('1');
    const result = await checkIncomingPaymentMemo('G123', null);
    expect(result).toEqual({ violatesMemoRequired: true, tag: MEMO_REQUIRED_VIOLATION_TAG });
  });

  it('does not flag a memo-less payment to an account not requiring one', async () => {
    vi.mocked(redisCache.get).mockResolvedValue('0');
    const result = await checkIncomingPaymentMemo('G123', null);
    expect(result).toEqual({ violatesMemoRequired: false, tag: null });
  });
});
