/**
 * Arbitrary-precision decimal & FIFO/LIFO cost-basis accounting engine (#1151).
 *
 * Uses BigInt scaled fixed-point arithmetic (18 fractional decimal places) so
 * multi-asset income and lot matching never suffer floating-point drift.
 */

const DECIMAL_SCALE_DIGITS = 18;
const DECIMAL_SCALE = 10n ** BigInt(DECIMAL_SCALE_DIGITS);

export class FixedDecimal {
  readonly raw: bigint;

  private constructor(raw: bigint) {
    this.raw = raw;
  }

  static readonly ZERO = new FixedDecimal(0n);

  static from(value: FixedDecimal | string | number | bigint | { toString(): string }): FixedDecimal {
    if (value instanceof FixedDecimal) return value;
    if (typeof value === 'bigint') return new FixedDecimal(value * DECIMAL_SCALE);

    const str = String(value ?? '0').trim();
    if (!str) return FixedDecimal.ZERO;

    // Expand scientific notation cleanly (e.g., 1e-7)
    const normalized = expandScientificNotation(str);
    const match = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(normalized);
    if (!match) {
      throw new Error(`Invalid decimal value: "${str}"`);
    }

    const negative = match[1] === '-';
    const intPart = match[2];
    const fracPart = match[3] ?? '';

    const padded = fracPart.slice(0, DECIMAL_SCALE_DIGITS).padEnd(DECIMAL_SCALE_DIGITS, '0');
    let raw = BigInt(intPart) * DECIMAL_SCALE + BigInt(padded);

    // Round half-up on digit 19 if present
    if (fracPart.length > DECIMAL_SCALE_DIGITS && fracPart.charCodeAt(DECIMAL_SCALE_DIGITS) >= 53) {
      raw += 1n;
    }

    return new FixedDecimal(negative ? -raw : raw);
  }

  add(other: FixedDecimal): FixedDecimal {
    return new FixedDecimal(this.raw + other.raw);
  }

  sub(other: FixedDecimal): FixedDecimal {
    return new FixedDecimal(this.raw - other.raw);
  }

  mul(other: FixedDecimal): FixedDecimal {
    const product = this.raw * other.raw;
    const negative = product < 0n;
    const abs = negative ? -product : product;
    const rounded = (abs + DECIMAL_SCALE / 2n) / DECIMAL_SCALE;
    return new FixedDecimal(negative ? -rounded : rounded);
  }

  div(other: FixedDecimal): FixedDecimal {
    if (other.raw === 0n) {
      throw new Error('Division by zero in FixedDecimal');
    }
    const negative = (this.raw < 0n) !== (other.raw < 0n);
    const absNum = (this.raw < 0n ? -this.raw : this.raw) * DECIMAL_SCALE;
    const absDen = other.raw < 0n ? -other.raw : other.raw;
    const rounded = (absNum + absDen / 2n) / absDen;
    return new FixedDecimal(negative ? -rounded : rounded);
  }

  cmp(other: FixedDecimal): -1 | 0 | 1 {
    if (this.raw < other.raw) return -1;
    if (this.raw > other.raw) return 1;
    return 0;
  }

  isPositive(): boolean {
    return this.raw > 0n;
  }

  isNegative(): boolean {
    return this.raw < 0n;
  }

  isZero(): boolean {
    return this.raw === 0n;
  }

  abs(): FixedDecimal {
    return this.raw < 0n ? new FixedDecimal(-this.raw) : this;
  }

  min(other: FixedDecimal): FixedDecimal {
    return this.raw <= other.raw ? this : other;
  }

  toFixed(decimals: number, trimTrailingZeros = false): string {
    const clamped = Math.max(0, Math.min(DECIMAL_SCALE_DIGITS, decimals));
    const negative = this.raw < 0n;
    const abs = negative ? -this.raw : this.raw;

    const factor = 10n ** BigInt(DECIMAL_SCALE_DIGITS - clamped);
    const rounded = clamped < DECIMAL_SCALE_DIGITS ? (abs + factor / 2n) / factor : abs;
    const scaledBase = 10n ** BigInt(clamped);

    const intPart = rounded / scaledBase;
    const fracRaw = clamped > 0 ? (rounded % scaledBase).toString().padStart(clamped, '0') : '';
    const frac = trimTrailingZeros ? fracRaw.replace(/0+$/, '') : fracRaw;

    const out = frac.length > 0 ? `${intPart}.${frac}` : `${intPart}`;
    if (negative && !/^0(\.0+)?$/.test(out)) {
      return `-${out}`;
    }
    return out;
  }

  toString(): string {
    return this.toFixed(DECIMAL_SCALE_DIGITS, true);
  }
}

function expandScientificNotation(input: string): string {
  if (!/[eE]/.test(input)) return input;
  const match = /^([+-])?(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(input);
  if (!match) return input;
  const sign = match[1] === '-' ? '-' : '';
  const intPart = match[2];
  const fracPart = match[3] ?? '';
  const exp = parseInt(match[4], 10);
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;

  if (decimalPos <= 0) {
    return `${sign}0.${'0'.repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${sign}${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

export type CostBasisMethod = 'FIFO' | 'LIFO';
export type TaxEventKind = 'income' | 'buy' | 'receive' | 'sell' | 'send' | 'swap_out';
export type HoldingTerm = 'short_term' | 'long_term' | 'mixed';

export interface LedgerTaxEvent {
  id?: string;
  txHash: string;
  asset: string;
  kind: TaxEventKind;
  quantity: string | number;
  fiatValue: string | number;
  timestamp: Date | string;
  clientTag?: string | null;
  clientName?: string | null;
  fromAddress?: string;
  memo?: string | null;
}

export interface CostBasisLot {
  lotId: string;
  asset: string;
  txHash: string;
  acquiredAt: string;
  originalQuantity: string;
  remainingQuantity: string;
  originalCostBasis: string;
  remainingCostBasis: string;
  unitCostBasis: string;
}

export interface MatchedLotSlice {
  lotId: string;
  acquisitionTxHash: string;
  acquiredAt: string;
  quantityMatched: string;
  costBasisAllocated: string;
  holdingDays: number;
  term: 'short_term' | 'long_term';
}

export interface DisposalResult {
  disposalTxHash: string;
  asset: string;
  disposedAt: string;
  quantityDisposed: string;
  unmatchedQuantity: string;
  proceeds: string;
  costBasis: string;
  realizedGainLoss: string;
  shortTermGainLoss: string;
  longTermGainLoss: string;
  holdingTerm: HoldingTerm;
  earliestAcquiredAt: string | null;
  matchedLots: MatchedLotSlice[];
}

export interface CostBasisLedgerResult {
  method: CostBasisMethod;
  disposals: DisposalResult[];
  remainingLots: CostBasisLot[];
  totalProceeds: string;
  totalCostBasis: string;
  totalRealizedGainLoss: string;
  totalShortTermGainLoss: string;
  totalLongTermGainLoss: string;
}

interface InternalLot {
  lotId: string;
  asset: string;
  txHash: string;
  acquiredAt: Date;
  originalQuantity: FixedDecimal;
  remainingQuantity: FixedDecimal;
  originalCostBasis: FixedDecimal;
  remainingCostBasis: FixedDecimal;
}

const MS_PER_DAY = 86_400_000;
const LONG_TERM_DAYS = 365;

function isDisposalEvent(kind: TaxEventKind): boolean {
  return kind === 'sell' || kind === 'send' || kind === 'swap_out';
}

/**
 * Deterministic FIFO / LIFO cost-basis lot engine.
 */
export function computeCostBasisLots(
  events: LedgerTaxEvent[],
  method: CostBasisMethod = 'FIFO',
): CostBasisLedgerResult {
  const sorted = [...events]
    .map((e, idx) => ({
      ...e,
      asset: e.asset.trim().toUpperCase(),
      parsedDate: new Date(e.timestamp),
      order: idx,
    }))
    .sort((a, b) => {
      const timeDiff = a.parsedDate.getTime() - b.parsedDate.getTime();
      if (timeDiff !== 0) return timeDiff;
      return a.order - b.order;
    });

  const lotsByAsset = new Map<string, InternalLot[]>();
  const disposals: DisposalResult[] = [];

  let totalProceeds = FixedDecimal.ZERO;
  let totalCostBasis = FixedDecimal.ZERO;
  let totalGainLoss = FixedDecimal.ZERO;
  let totalShortTerm = FixedDecimal.ZERO;
  let totalLongTerm = FixedDecimal.ZERO;

  let lotCounter = 1;

  for (const event of sorted) {
    const qty = FixedDecimal.from(event.quantity).abs();
    const fiat = FixedDecimal.from(event.fiatValue).abs();
    if (qty.isZero()) continue;

    if (!isDisposalEvent(event.kind)) {
      const assetLots = lotsByAsset.get(event.asset) ?? [];
      assetLots.push({
        lotId: `LOT-${lotCounter++}`,
        asset: event.asset,
        txHash: event.txHash,
        acquiredAt: event.parsedDate,
        originalQuantity: qty,
        remainingQuantity: qty,
        originalCostBasis: fiat,
        remainingCostBasis: fiat,
      });
      lotsByAsset.set(event.asset, assetLots);
      continue;
    }

    const assetLots = lotsByAsset.get(event.asset) ?? [];
    let remainingToDispose = qty;
    let allocatedCostBasis = FixedDecimal.ZERO;
    let shortTermQty = FixedDecimal.ZERO;
    let longTermQty = FixedDecimal.ZERO;
    let shortTermGain = FixedDecimal.ZERO;
    let longTermGain = FixedDecimal.ZERO;
    let earliestAcquiredAt: Date | null = null;
    const matchedLots: MatchedLotSlice[] = [];

    const unitProceeds = fiat.div(qty);

    while (remainingToDispose.isPositive() && assetLots.length > 0) {
      const index = method === 'LIFO' ? assetLots.length - 1 : 0;
      const lot = assetLots[index];
      const matched = lot.remainingQuantity.min(remainingToDispose);

      // Proportional cost basis; avoid rounding remainder drift when consuming entire lot
      const sliceBasis =
        matched.cmp(lot.remainingQuantity) === 0
          ? lot.remainingCostBasis
          : lot.remainingCostBasis.mul(matched).div(lot.remainingQuantity);

      const sliceProceeds = matched.mul(unitProceeds);
      const sliceGain = sliceProceeds.sub(sliceBasis);

      const holdingDays = Math.max(
        0,
        Math.floor((event.parsedDate.getTime() - lot.acquiredAt.getTime()) / MS_PER_DAY),
      );
      const term: 'short_term' | 'long_term' = holdingDays > LONG_TERM_DAYS ? 'long_term' : 'short_term';

      if (term === 'long_term') {
        longTermQty = longTermQty.add(matched);
        longTermGain = longTermGain.add(sliceGain);
      } else {
        shortTermQty = shortTermQty.add(matched);
        shortTermGain = shortTermGain.add(sliceGain);
      }

      if (!earliestAcquiredAt || lot.acquiredAt < earliestAcquiredAt) {
        earliestAcquiredAt = lot.acquiredAt;
      }

      lot.remainingQuantity = lot.remainingQuantity.sub(matched);
      lot.remainingCostBasis = lot.remainingCostBasis.sub(sliceBasis);
      remainingToDispose = remainingToDispose.sub(matched);
      allocatedCostBasis = allocatedCostBasis.add(sliceBasis);

      matchedLots.push({
        lotId: lot.lotId,
        acquisitionTxHash: lot.txHash,
        acquiredAt: lot.acquiredAt.toISOString(),
        quantityMatched: matched.toFixed(7, true),
        costBasisAllocated: sliceBasis.toFixed(2),
        holdingDays,
        term,
      });

      if (lot.remainingQuantity.isZero()) {
        assetLots.splice(index, 1);
      }
    }

    // If unmatched quantity exceeds recorded lots, zero basis applies to unmatched remainder
    if (remainingToDispose.isPositive()) {
      const unmatchedProceeds = remainingToDispose.mul(unitProceeds);
      shortTermGain = shortTermGain.add(unmatchedProceeds);
      shortTermQty = shortTermQty.add(remainingToDispose);
    }

    const realizedGain = fiat.sub(allocatedCostBasis);
    const holdingTerm: HoldingTerm =
      shortTermQty.isPositive() && longTermQty.isPositive()
        ? 'mixed'
        : longTermQty.isPositive()
          ? 'long_term'
          : 'short_term';

    totalProceeds = totalProceeds.add(fiat);
    totalCostBasis = totalCostBasis.add(allocatedCostBasis);
    totalGainLoss = totalGainLoss.add(realizedGain);
    totalShortTerm = totalShortTerm.add(shortTermGain);
    totalLongTerm = totalLongTerm.add(longTermGain);

    disposals.push({
      disposalTxHash: event.txHash,
      asset: event.asset,
      disposedAt: event.parsedDate.toISOString(),
      quantityDisposed: qty.toFixed(7, true),
      unmatchedQuantity: remainingToDispose.toFixed(7, true),
      proceeds: fiat.toFixed(2),
      costBasis: allocatedCostBasis.toFixed(2),
      realizedGainLoss: realizedGain.toFixed(2),
      shortTermGainLoss: shortTermGain.toFixed(2),
      longTermGainLoss: longTermGain.toFixed(2),
      holdingTerm,
      earliestAcquiredAt: earliestAcquiredAt ? earliestAcquiredAt.toISOString() : null,
      matchedLots,
    });

    lotsByAsset.set(event.asset, assetLots);
  }

  const remainingLots: CostBasisLot[] = [];
  for (const lots of lotsByAsset.values()) {
    for (const lot of lots) {
      remainingLots.push({
        lotId: lot.lotId,
        asset: lot.asset,
        txHash: lot.txHash,
        acquiredAt: lot.acquiredAt.toISOString(),
        originalQuantity: lot.originalQuantity.toFixed(7, true),
        remainingQuantity: lot.remainingQuantity.toFixed(7, true),
        originalCostBasis: lot.originalCostBasis.toFixed(2),
        remainingCostBasis: lot.remainingCostBasis.toFixed(2),
        unitCostBasis: lot.remainingQuantity.isPositive()
          ? lot.remainingCostBasis.div(lot.remainingQuantity).toFixed(6, true)
          : '0',
      });
    }
  }

  return {
    method,
    disposals,
    remainingLots,
    totalProceeds: totalProceeds.toFixed(2),
    totalCostBasis: totalCostBasis.toFixed(2),
    totalRealizedGainLoss: totalGainLoss.toFixed(2),
    totalShortTermGainLoss: totalShortTerm.toFixed(2),
    totalLongTermGainLoss: totalLongTerm.toFixed(2),
  };
}

/**
 * Escapes a single CSV cell against spreadsheet formula injection (CWE-1236)
 * and standard RFC 4180 quoting rules.
 */
export function csvEscapeCell(value: string | number | null | undefined): string {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function buildSafeCsvRow(values: Array<string | number | null | undefined>): string {
  return values.map(csvEscapeCell).join(',');
}
