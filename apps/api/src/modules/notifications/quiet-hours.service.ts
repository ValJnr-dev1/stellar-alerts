/**
 * Quiet Hours
 *
 * Lets a workspace/user configure a timezone-aware quiet window (e.g. 22:00-07:00
 * local time) during which routine payment alerts are buffered in Redis instead of
 * delivered immediately, then flushed as one consolidated summary once the window
 * ends. A payment at or above the user's urgent threshold always bypasses the window.
 */

import { redisCache } from '../../lib/redis';
import { createLogger } from '../../lib/logger';

const log = createLogger({ module: 'QuietHoursService' });

export interface QuietHoursConfig {
  /** IANA timezone, e.g. "Africa/Lagos", "America/New_York", "UTC". */
  timezone: string;
  /** Local "HH:mm" window start. */
  startTime: string;
  /** Local "HH:mm" window end. May be numerically before `startTime` (overnight wrap). */
  endTime: string;
  /** Payments at or above this amount always bypass quiet hours. `null`/`undefined` disables bypass. */
  urgentAmountThreshold?: number | null;
}

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Whether `timezone` is a timezone `Intl` recognizes (rejects typos / invalid IANA names). */
export function isValidIanaTimezone(timezone: string): boolean {
  if (typeof timezone !== 'string' || timezone.length === 0) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** Whether `value` is a well-formed 24-hour "HH:mm" string. */
export function isValidClockTime(value: string): boolean {
  return TIME_PATTERN.test(value);
}

function timeToMinutes(value: string): number {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

/** The local wall-clock minutes-since-midnight for `instant` in `timezone`, DST-correct. */
export function localMinutesOfDay(instant: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return hour * 60 + minute;
}

/**
 * Whether `instant` falls inside the local quiet window described by `config`.
 * Handles the overnight case (`startTime` > `endTime`, e.g. 22:00 -> 07:00) by
 * wrapping across midnight, and is DST-safe because it reads the wall-clock time
 * `Intl` reports for `timezone` rather than doing manual UTC-offset arithmetic.
 */
export function isWithinQuietHours(instant: Date, config: QuietHoursConfig): boolean {
  if (!isValidIanaTimezone(config.timezone)) {
    throw new Error(`Invalid IANA timezone: "${config.timezone}"`);
  }
  if (!isValidClockTime(config.startTime) || !isValidClockTime(config.endTime)) {
    throw new Error('startTime/endTime must be "HH:mm" in 24-hour format');
  }

  const nowMinutes = localMinutesOfDay(instant, config.timezone);
  const start = timeToMinutes(config.startTime);
  const end = timeToMinutes(config.endTime);

  if (start === end) return false; // a zero-length window never holds anything back
  if (start < end) return nowMinutes >= start && nowMinutes < end;
  // Overnight wrap: e.g. 22:00 -> 07:00 covers [22:00, 24:00) U [00:00, 07:00).
  return nowMinutes >= start || nowMinutes < end;
}

/** Whether a payment of `amount` should bypass quiet hours per the configured urgent threshold. */
export function bypassesQuietHours(amount: number, config: QuietHoursConfig): boolean {
  const threshold = config.urgentAmountThreshold;
  if (threshold === null || threshold === undefined) return false;
  return amount >= threshold;
}

export interface BufferedAlert {
  [key: string]: unknown;
  amount?: number;
}

const BUFFER_KEY_PREFIX = 'quiet-hours:buffer:';
const BUFFER_TTL_SECONDS = 24 * 60 * 60;

/** Appends an alert to a user/workspace's quiet-hours digest buffer. */
export async function bufferAlert(bufferKey: string, alert: BufferedAlert): Promise<void> {
  const key = `${BUFFER_KEY_PREFIX}${bufferKey}`;
  const existingRaw = await redisCache.get(key);
  const existing: BufferedAlert[] = existingRaw ? (JSON.parse(existingRaw) as BufferedAlert[]) : [];
  existing.push(alert);
  await redisCache.set(key, JSON.stringify(existing), BUFFER_TTL_SECONDS);
}

/**
 * Reads and clears a buffer, returning every alert accumulated while quiet hours
 * were active so they can be delivered as a single consolidated summary. Returns
 * an empty array (never throws) when nothing was buffered.
 */
export async function flushBuffer(bufferKey: string): Promise<BufferedAlert[]> {
  const key = `${BUFFER_KEY_PREFIX}${bufferKey}`;
  const raw = await redisCache.get(key);
  if (!raw) return [];
  try {
    await redisCache.del(key);
  } catch (err: unknown) {
    log.warn(`Failed to clear quiet-hours buffer "${bufferKey}": ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return JSON.parse(raw) as BufferedAlert[];
  } catch {
    return [];
  }
}

export interface QuietHoursDecision {
  /** `true` when this payment should be buffered instead of delivered immediately. */
  shouldBuffer: boolean;
  reason: 'bypassed_urgent' | 'outside_quiet_hours' | 'buffered';
}

/** The quiet-hours routing decision for one incoming payment alert. */
export function evaluateQuietHours(
  instant: Date,
  amount: number,
  config: QuietHoursConfig,
): QuietHoursDecision {
  if (!isWithinQuietHours(instant, config)) {
    return { shouldBuffer: false, reason: 'outside_quiet_hours' };
  }
  if (bypassesQuietHours(amount, config)) {
    return { shouldBuffer: false, reason: 'bypassed_urgent' };
  }
  return { shouldBuffer: true, reason: 'buffered' };
}
