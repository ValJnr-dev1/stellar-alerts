import { stellar } from '../../lib/stellar';
import { redisCache } from '../../lib/redis';
import { createLogger } from '../../lib/logger';

const log = createLogger({ module: 'Sep29MemoGuard' });

/** SEP-0029 data entry key for an account that requires a memo on incoming payments. */
export const MEMO_REQUIRED_KEY = 'config.memo_required';

/** Alert tag attached to an incoming payment missing a required memo. */
export const MEMO_REQUIRED_VIOLATION_TAG = 'unrouted_missing_memo';

const STATUS_CACHE_PREFIX = 'sep29-memo-guard:status:';
const STATUS_CACHE_TTL_SECONDS = 5 * 60;

/**
 * Decodes a Horizon `data_attr` base64 value and reports whether it marks the
 * account as requiring a memo per SEP-0029 (`"1"` after decoding; anything else,
 * including a malformed/non-base64 value, is treated as not required).
 */
export function decodeMemoRequiredFlag(base64Value: string | null | undefined): boolean {
  if (!base64Value) return false;
  try {
    return Buffer.from(base64Value, 'base64').toString('utf-8') === '1';
  } catch {
    return false;
  }
}

/**
 * Whether `publicKey` currently has SEP-0029 `config.memo_required` set, with a
 * short Redis TTL cache so the memo guard doesn't add a Horizon round-trip to
 * every incoming payment.
 */
export async function isMemoRequired(publicKey: string): Promise<boolean> {
  const cacheKey = `${STATUS_CACHE_PREFIX}${publicKey}`;
  const cached = await redisCache.get(cacheKey);
  if (cached !== null) return cached === '1';

  const dataEntries = await stellar.getAccountDataEntries(publicKey);
  const required = dataEntries ? decodeMemoRequiredFlag(dataEntries[MEMO_REQUIRED_KEY]) : false;

  try {
    await redisCache.set(cacheKey, required ? '1' : '0', STATUS_CACHE_TTL_SECONDS);
  } catch (err: unknown) {
    log.warn(`Failed to cache SEP-0029 status for ${publicKey}: ${err instanceof Error ? err.message : String(err)}`);
  }

  return required;
}

/**
 * Whether an incoming payment to `destination` violates SEP-0029: the destination
 * requires a memo and this payment arrived without one.
 */
export async function checkIncomingPaymentMemo(
  destination: string,
  memo: string | null | undefined,
): Promise<{ violatesMemoRequired: boolean; tag: string | null }> {
  if (memo) return { violatesMemoRequired: false, tag: null };
  const required = await isMemoRequired(destination);
  return required
    ? { violatesMemoRequired: true, tag: MEMO_REQUIRED_VIOLATION_TAG }
    : { violatesMemoRequired: false, tag: null };
}
