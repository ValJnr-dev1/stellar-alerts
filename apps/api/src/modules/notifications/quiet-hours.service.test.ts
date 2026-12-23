import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('../../lib/redis', () => ({
  redisCache: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
}));

import { redisCache } from '../../lib/redis';
import {
  bufferAlert,
  bypassesQuietHours,
  evaluateQuietHours,
  flushBuffer,
  isValidClockTime,
  isValidIanaTimezone,
  isWithinQuietHours,
} from './quiet-hours.service';

describe('isValidIanaTimezone', () => {
  it('accepts real IANA timezones', () => {
    expect(isValidIanaTimezone('Africa/Lagos')).toBe(true);
    expect(isValidIanaTimezone('America/New_York')).toBe(true);
    expect(isValidIanaTimezone('UTC')).toBe(true);
  });

  it('rejects garbage timezone strings', () => {
    expect(isValidIanaTimezone('Not/A_Zone')).toBe(false);
    expect(isValidIanaTimezone('')).toBe(false);
  });
});

describe('isValidClockTime', () => {
  it('accepts well-formed 24-hour HH:mm', () => {
    expect(isValidClockTime('00:00')).toBe(true);
    expect(isValidClockTime('23:59')).toBe(true);
    expect(isValidClockTime('07:00')).toBe(true);
  });

  it('rejects malformed times', () => {
    expect(isValidClockTime('24:00')).toBe(false);
    expect(isValidClockTime('7:00')).toBe(false);
    expect(isValidClockTime('10:60')).toBe(false);
  });
});

describe('isWithinQuietHours', () => {
  const overnight = { timezone: 'UTC', startTime: '22:00', endTime: '07:00' };
  const daytime = { timezone: 'UTC', startTime: '09:00', endTime: '17:00' };

  it('handles an overnight wrap-around window', () => {
    expect(isWithinQuietHours(new Date('2026-01-01T23:30:00Z'), overnight)).toBe(true);
    expect(isWithinQuietHours(new Date('2026-01-02T03:00:00Z'), overnight)).toBe(true);
    expect(isWithinQuietHours(new Date('2026-01-02T06:59:00Z'), overnight)).toBe(true);
    expect(isWithinQuietHours(new Date('2026-01-02T07:00:00Z'), overnight)).toBe(false);
    expect(isWithinQuietHours(new Date('2026-01-02T12:00:00Z'), overnight)).toBe(false);
  });

  it('handles a same-day window', () => {
    expect(isWithinQuietHours(new Date('2026-01-01T12:00:00Z'), daytime)).toBe(true);
    expect(isWithinQuietHours(new Date('2026-01-01T08:59:00Z'), daytime)).toBe(false);
    expect(isWithinQuietHours(new Date('2026-01-01T17:00:00Z'), daytime)).toBe(false);
  });

  it('is timezone-aware, not UTC-only', () => {
    // 23:30 Lagos (UTC+1) is 22:30 UTC -- still inside a 22:00-07:00 Lagos-local window.
    const lagos = { timezone: 'Africa/Lagos', startTime: '22:00', endTime: '07:00' };
    expect(isWithinQuietHours(new Date('2026-01-01T22:30:00Z'), lagos)).toBe(true);
  });

  it('rejects invalid timezone or time format', () => {
    expect(() => isWithinQuietHours(new Date(), { timezone: 'Not/Real', startTime: '22:00', endTime: '07:00' })).toThrow();
    expect(() => isWithinQuietHours(new Date(), { timezone: 'UTC', startTime: '25:00', endTime: '07:00' })).toThrow();
  });
});

describe('bypassesQuietHours', () => {
  it('bypasses when amount meets or exceeds the urgent threshold', () => {
    const config = { timezone: 'UTC', startTime: '22:00', endTime: '07:00', urgentAmountThreshold: 500 };
    expect(bypassesQuietHours(500, config)).toBe(true);
    expect(bypassesQuietHours(600, config)).toBe(true);
    expect(bypassesQuietHours(499, config)).toBe(false);
  });

  it('never bypasses when no threshold is configured', () => {
    const config = { timezone: 'UTC', startTime: '22:00', endTime: '07:00' };
    expect(bypassesQuietHours(1_000_000, config)).toBe(false);
  });
});

describe('evaluateQuietHours', () => {
  const config = { timezone: 'UTC', startTime: '22:00', endTime: '07:00', urgentAmountThreshold: 500 };

  it('does not buffer outside the quiet window', () => {
    expect(evaluateQuietHours(new Date('2026-01-01T12:00:00Z'), 10, config)).toEqual({
      shouldBuffer: false,
      reason: 'outside_quiet_hours',
    });
  });

  it('does not buffer an urgent payment inside the window', () => {
    expect(evaluateQuietHours(new Date('2026-01-01T23:00:00Z'), 1000, config)).toEqual({
      shouldBuffer: false,
      reason: 'bypassed_urgent',
    });
  });

  it('buffers a routine payment inside the window', () => {
    expect(evaluateQuietHours(new Date('2026-01-01T23:00:00Z'), 10, config)).toEqual({
      shouldBuffer: true,
      reason: 'buffered',
    });
  });
});

describe('bufferAlert / flushBuffer', () => {
  beforeEach(() => vi.clearAllMocks());

  it('accumulates alerts across calls and flushes them all without loss', async () => {
    let stored: string | null = null;
    vi.mocked(redisCache.get).mockImplementation(async () => stored);
    vi.mocked(redisCache.set).mockImplementation(async (_key, value) => {
      stored = value;
      return 'OK';
    });

    await bufferAlert('user-1', { amount: 10, asset: 'XLM' });
    await bufferAlert('user-1', { amount: 20, asset: 'XLM' });

    const flushed = await flushBuffer('user-1');
    expect(flushed).toEqual([
      { amount: 10, asset: 'XLM' },
      { amount: 20, asset: 'XLM' },
    ]);
    expect(redisCache.del).toHaveBeenCalled();
  });

  it('flushing an empty buffer returns an empty array', async () => {
    vi.mocked(redisCache.get).mockResolvedValue(null);
    expect(await flushBuffer('user-2')).toEqual([]);
  });
});
