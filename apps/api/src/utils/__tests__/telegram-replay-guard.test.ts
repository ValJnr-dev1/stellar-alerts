import { describe, expect, it } from 'vitest';
import { TelegramInitDataReplayGuard, TMA_INIT_DATA_MAX_AGE_SECONDS } from '../telegram-replay-guard';

describe('TelegramInitDataReplayGuard', () => {
  it('uses a 15 minute window', () => {
    expect(TMA_INIT_DATA_MAX_AGE_SECONDS).toBe(900);
  });

  it('accepts a string once and refuses the replay', () => {
    const guard = new TelegramInitDataReplayGuard(() => 1_000_000);
    expect(guard.accept('auth_date=1000&hash=abc', 1000)).toBe(true);
    expect(guard.accept('auth_date=1000&hash=abc', 1000)).toBe(false);
  });

  it('forgets a string once its window has closed', () => {
    let now = 0;
    const guard = new TelegramInitDataReplayGuard(() => now);
    expect(guard.accept('x', 100, 60)).toBe(true);
    now = 200_000; // past auth_date + 60s, which is 160s
    expect(guard.accept('x', 100, 60)).toBe(true);
    expect(guard.size).toBe(1);
  });
});
