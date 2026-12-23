import { createHash } from 'node:crypto';

/**
 * Replay guard for Telegram Mini App initData (issue #1130).
 *
 * A signed initData string is valid until its auth_date window closes, so a
 * captured string could be replayed inside that window. This guard records
 * each accepted string's hash until the window ends and refuses a second use.
 *
 * In-memory: it covers one API process. Several replicas need a shared store
 * (for example Redis SET NX with a TTL) before the guard holds across them.
 */

export const TMA_INIT_DATA_MAX_AGE_SECONDS = 15 * 60;

export class TelegramInitDataReplayGuard {
  private readonly seen = new Map<string, number>(); // hash -> expiry (ms)

  constructor(private readonly now: () => number = Date.now) {}

  /** Returns true if this initData is new and is now recorded; false if replayed. */
  accept(initData: string, authDateSeconds: number, windowSeconds = TMA_INIT_DATA_MAX_AGE_SECONDS): boolean {
    this.prune();
    const key = createHash('sha256').update(initData).digest('hex');
    if (this.seen.has(key)) return false;
    this.seen.set(key, (authDateSeconds + windowSeconds) * 1000);
    return true;
  }

  get size(): number {
    return this.seen.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [key, expiry] of this.seen) {
      if (expiry <= now) this.seen.delete(key);
    }
  }
}

export const telegramInitDataReplayGuard = new TelegramInitDataReplayGuard();
