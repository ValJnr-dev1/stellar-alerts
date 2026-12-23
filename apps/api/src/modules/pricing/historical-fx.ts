/**
 * Settlement-time USD valuation for a payment (issue #1108).
 *
 * Source order: a stablecoin peg (USDC = 1 USD), then an external FX feed with
 * a timeout, then the SDEX XLM/USDC order book mid-price. The first source that
 * answers wins, and the result records which one did.
 */

export type FxSource = 'peg' | 'external' | 'sdex_mid';

export interface SdexBook {
  bid: string | null;
  ask: string | null;
}

export interface FxProviders {
  /** External USD rate for the asset, or null if the feed has no value. */
  external?: (asset: string) => Promise<number | null>;
  /** Horizon order book for XLM/USDC. */
  sdexBook?: () => Promise<SdexBook | null>;
  /** Max time to wait on the external feed before falling back. */
  externalTimeoutMs?: number;
}

export interface UsdValuation {
  usdRate: number;
  source: FxSource;
  settledAt: Date;
}

const PEGGED_TO_USD: Record<string, number> = { USDC: 1 };

/** Mid price of a bid/ask pair. Null unless both sides are present and positive. */
export function sdexMidPrice(book: SdexBook | null): number | null {
  if (!book || book.bid === null || book.ask === null) return null;
  const bid = Number(book.bid);
  const ask = Number(book.ask);
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) return null;
  return (bid + ask) / 2;
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Resolve the USD rate for an asset at settlement. Returns null when no source
 * answers; the caller should retry later rather than store a guessed value.
 */
export async function resolveUsdValuation(
  asset: string,
  settledAt: Date,
  providers: FxProviders,
): Promise<UsdValuation | null> {
  const code = asset.toUpperCase();
  if (code in PEGGED_TO_USD) {
    return { usdRate: PEGGED_TO_USD[code], source: 'peg', settledAt };
  }

  if (providers.external) {
    const rate = await withTimeout(
      providers.external(code).catch(() => null),
      providers.externalTimeoutMs ?? 3000,
    );
    if (rate !== null && Number.isFinite(rate) && rate > 0) {
      return { usdRate: rate, source: 'external', settledAt };
    }
  }

  if (code === 'XLM' && providers.sdexBook) {
    const book = await providers.sdexBook().catch(() => null);
    const mid = sdexMidPrice(book);
    if (mid !== null) return { usdRate: mid, source: 'sdex_mid', settledAt };
  }

  return null;
}

/** USD value of an amount at a resolved rate, rounded to 7 decimals. */
export function usdValueAtSettlement(amount: string, valuation: UsdValuation): string {
  const value = Number(amount) * valuation.usdRate;
  return value.toFixed(7);
}
