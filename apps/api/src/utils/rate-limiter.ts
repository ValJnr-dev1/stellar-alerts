export const DEFAULT_BACKOFF_MS = 60_000;
export const MAX_BACKOFF_MS = 5 * 60_000;

export type HeaderReader = Pick<Headers, "get"> | Record<string, string | number | null | undefined>;

export function readHeader(headers: HeaderReader | undefined, name: string): string | null {
  if (!headers) return null;

  if (typeof (headers as Pick<Headers, "get">).get === "function") {
    return (headers as Pick<Headers, "get">).get(name);
  }

  const record = headers as Record<string, string | number | null | undefined>;
  const lowerName = name.toLowerCase();

  for (const [key, val] of Object.entries(record)) {
    if (key.toLowerCase() === lowerName && val !== null && val !== undefined) {
      return String(val);
    }
  }

  return null;
}

export function clampDelay(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_BACKOFF_MS;
  return Math.min(Math.ceil(ms), MAX_BACKOFF_MS);
}

export function parseRetryAfterMs(value: string | null, nowMs = Date.now()): number | null {
  if (!value) return null;

  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return clampDelay(seconds * 1000);
  }

  const retryAt = Date.parse(value);
  if (Number.isNaN(retryAt)) return null;
  return clampDelay(retryAt - nowMs);
}

export function parseRateLimitResetMs(value: string | null, nowMs = Date.now()): number | null {
  if (!value) return null;

  const reset = Number(value);
  if (!Number.isFinite(reset)) return null;

  const resetMs = reset > 10_000_000_000 ? reset : reset * 1000;
  return clampDelay(resetMs - nowMs);
}

export function getAdaptiveBackoffMs(headers: HeaderReader | undefined, nowMs = Date.now()): number {
  const retryAfterMs = parseRetryAfterMs(readHeader(headers, "retry-after"), nowMs);
  if (retryAfterMs !== null) return retryAfterMs;

  const resetAfterMs = parseRetryAfterMs(readHeader(headers, "x-ratelimit-reset-after"), nowMs);
  if (resetAfterMs !== null) return resetAfterMs;

  const resetMs = parseRateLimitResetMs(readHeader(headers, "x-ratelimit-reset"), nowMs);
  const remaining = readHeader(headers, "x-ratelimit-remaining");
  if (resetMs !== null && (remaining === "0" || remaining === null)) return resetMs;

  return DEFAULT_BACKOFF_MS;
}

export function getRateLimitDomain(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

export class AdaptiveWebhookRateLimiter {
  private readonly blockedUntil = new Map<string, number>();

  recordRateLimit(url: string, headers: HeaderReader | undefined, nowMs = Date.now()): number {
    const delayMs = getAdaptiveBackoffMs(headers, nowMs);
    this.blockedUntil.set(getRateLimitDomain(url), nowMs + delayMs);
    return delayMs;
  }

  getDelayMs(url: string, nowMs = Date.now()): number {
    const until = this.blockedUntil.get(getRateLimitDomain(url));
    if (until === undefined) return 0;
    const remaining = until - nowMs;
    return remaining > 0 ? remaining : 0;
  }

  clear(url: string): void {
    this.blockedUntil.delete(getRateLimitDomain(url));
  }
}

export async function waitForAdaptiveBackoff(delayMs: number): Promise<void> {
  if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}

export const adaptiveWebhookRateLimiter = new AdaptiveWebhookRateLimiter();
export const adaptiveRateLimiter = adaptiveWebhookRateLimiter;
