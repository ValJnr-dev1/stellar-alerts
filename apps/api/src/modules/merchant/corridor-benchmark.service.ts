import { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { createLogger } from '../../lib/logger';
import { NotFoundError, ValidationError } from '../../lib/errors';

const log = createLogger({ module: 'CorridorBenchmarkService' });

const BPS_MULTIPLIER = new Prisma.Decimal(10_000);
const PCT_MULTIPLIER = new Prisma.Decimal(100);
const ZERO = new Prisma.Decimal(0);
const DEFAULT_TRADITIONAL_FEE_PCT = new Prisma.Decimal('3.50');

export type SettlementRail = 'path_payment' | 'sep38' | 'traditional_fx';
export type CorridorWindow = '7d' | '30d' | '90d';

const WINDOW_DAYS: Record<CorridorWindow, number> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
};

export interface SpreadMetrics {
  effectiveRate: Prisma.Decimal;
  midMarketRate: Prisma.Decimal;
  spreadBps: Prisma.Decimal;
  networkFeePct: Prisma.Decimal;
  anchorFeePct: Prisma.Decimal;
  totalFeePct: Prisma.Decimal;
  allInCostPct: Prisma.Decimal;
  savingsVsTraditionalPct: Prisma.Decimal;
}

export interface RecordSettlementInput {
  workspaceId?: string | null;
  merchantUserId: string;
  txHash: string;
  settlementRail: SettlementRail;
  anchorDomain?: string;
  sourceCurrency: string;
  destinationCurrency: string;
  sourceAmount: string | number | Prisma.Decimal;
  destinationAmount: string | number | Prisma.Decimal;
  networkFeeSource?: string | number | Prisma.Decimal;
  anchorFeeSource?: string | number | Prisma.Decimal;
  midMarketRate?: string | number | Prisma.Decimal;
  traditionalFeePct?: string | number | Prisma.Decimal;
  hopCount?: number;
  pathAssets?: string[];
  settledAt?: Date;
}

export interface CorridorAggregation {
  sourceCurrency: string;
  destinationCurrency: string;
  anchorDomain: string;
  window: CorridorWindow;
  settlementCount: number;
  totalVolumeSource: string;
  totalVolumeDestination: string;
  totalFeesSource: string;
  averageHopCount: string;
  volumeWeightedEffectiveRate: string;
  volumeWeightedMidRate: string;
  avgSpreadBps: string;
  minSpreadBps: string;
  maxSpreadBps: string;
  p95SpreadBps: string;
  avgTotalFeePct: string;
  avgAllInCostPct: string;
  avgSavingsVsTraditionalPct: string;
  railBreakdown: Record<
    string,
    {
      count: number;
      volumeSource: string;
      avgSpreadBps: string;
    }
  >;
}

export interface CreateSpreadAlertRuleInput {
  workspaceId?: string | null;
  merchantUserId: string;
  sourceCurrency: string;
  destinationCurrency: string;
  anchorDomain?: string | null;
  maxSpreadBps: string | number | Prisma.Decimal;
}

function toDecimal(value: string | number | Prisma.Decimal, label: string): Prisma.Decimal {
  try {
    const dec = value instanceof Prisma.Decimal ? value : new Prisma.Decimal(value);
    if (!dec.isFinite()) {
      throw new ValidationError(`${label} must be a finite decimal number`);
    }
    return dec;
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError(`${label} must be a valid decimal number`);
  }
}

function normalizeCurrency(code: string): string {
  return code.trim().toUpperCase();
}

/**
 * Computes realized effective FX rate, basis-point spread vs mid-market benchmark,
 * explicit fee percentages, and savings vs a traditional FX rail using high-precision Decimal math.
 *
 * Spread convention:
 *   spreadBps = ((midMarketRate - effectiveRate) / midMarketRate) * 10,000
 * A positive value means the realized rate was worse than mid-market (cost to merchant);
 * a negative value represents price improvement over mid-market.
 */
export function computeSpreadMetrics(params: {
  sourceAmount: string | number | Prisma.Decimal;
  destinationAmount: string | number | Prisma.Decimal;
  midMarketRate: string | number | Prisma.Decimal;
  networkFeeSource?: string | number | Prisma.Decimal;
  anchorFeeSource?: string | number | Prisma.Decimal;
  traditionalFeePct?: string | number | Prisma.Decimal;
}): SpreadMetrics {
  const sourceAmount = toDecimal(params.sourceAmount, 'sourceAmount');
  const destinationAmount = toDecimal(params.destinationAmount, 'destinationAmount');
  const midMarketRate = toDecimal(params.midMarketRate, 'midMarketRate');
  const networkFeeSource =
    params.networkFeeSource !== undefined
      ? toDecimal(params.networkFeeSource, 'networkFeeSource')
      : ZERO;
  const anchorFeeSource =
    params.anchorFeeSource !== undefined
      ? toDecimal(params.anchorFeeSource, 'anchorFeeSource')
      : ZERO;
  const traditionalFeePct =
    params.traditionalFeePct !== undefined
      ? toDecimal(params.traditionalFeePct, 'traditionalFeePct')
      : DEFAULT_TRADITIONAL_FEE_PCT;

  if (sourceAmount.lte(ZERO)) {
    throw new ValidationError('sourceAmount must be greater than zero');
  }
  if (destinationAmount.lte(ZERO)) {
    throw new ValidationError('destinationAmount must be greater than zero');
  }
  if (midMarketRate.lte(ZERO)) {
    throw new ValidationError('midMarketRate must be greater than zero');
  }
  if (networkFeeSource.lt(ZERO) || anchorFeeSource.lt(ZERO)) {
    throw new ValidationError('Fees cannot be negative');
  }

  const effectiveRate = destinationAmount.div(sourceAmount);
  const spreadBps = midMarketRate.sub(effectiveRate).div(midMarketRate).mul(BPS_MULTIPLIER);
  const networkFeePct = networkFeeSource.div(sourceAmount).mul(PCT_MULTIPLIER);
  const anchorFeePct = anchorFeeSource.div(sourceAmount).mul(PCT_MULTIPLIER);
  const totalFeePct = networkFeePct.add(anchorFeePct);
  const spreadPct = spreadBps.div(PCT_MULTIPLIER);
  const allInCostPct = totalFeePct.add(spreadPct);
  const savingsVsTraditionalPct = traditionalFeePct.sub(allInCostPct);

  return {
    effectiveRate,
    midMarketRate,
    spreadBps,
    networkFeePct,
    anchorFeePct,
    totalFeePct,
    allInCostPct,
    savingsVsTraditionalPct,
  };
}

function computePercentile(sortedValues: Prisma.Decimal[], percentile: number): Prisma.Decimal {
  if (sortedValues.length === 0) return ZERO;
  if (sortedValues.length === 1) return sortedValues[0];
  const rank = Math.ceil((percentile / 100) * sortedValues.length) - 1;
  const idx = Math.max(0, Math.min(sortedValues.length - 1, rank));
  return sortedValues[idx];
}

export class CorridorBenchmarkService {
  /**
   * Stores a mid-market FX reference snapshot for a currency pair.
   */
  async recordMidMarketSnapshot(input: {
    baseCurrency: string;
    quoteCurrency: string;
    midRate: string | number | Prisma.Decimal;
    source?: string;
    capturedAt?: Date;
  }) {
    const midRate = toDecimal(input.midRate, 'midRate');
    if (midRate.lte(ZERO)) {
      throw new ValidationError('midRate must be greater than zero');
    }

    return prisma.fxMidMarketSnapshot.create({
      data: {
        baseCurrency: normalizeCurrency(input.baseCurrency),
        quoteCurrency: normalizeCurrency(input.quoteCurrency),
        midRate,
        source: input.source ?? 'reference_feed',
        capturedAt: input.capturedAt ?? new Date(),
      },
    });
  }

  /**
   * Finds the closest mid-market FX snapshot at or before the target timestamp.
   */
  async getMidMarketRate(
    baseCurrency: string,
    quoteCurrency: string,
    asOf: Date = new Date()
  ): Promise<Prisma.Decimal | null> {
    const base = normalizeCurrency(baseCurrency);
    const quote = normalizeCurrency(quoteCurrency);

    const direct = await prisma.fxMidMarketSnapshot.findFirst({
      where: {
        baseCurrency: base,
        quoteCurrency: quote,
        capturedAt: { lte: asOf },
      },
      orderBy: { capturedAt: 'desc' },
    });
    if (direct) return direct.midRate;

    const inverse = await prisma.fxMidMarketSnapshot.findFirst({
      where: {
        baseCurrency: quote,
        quoteCurrency: base,
        capturedAt: { lte: asOf },
      },
      orderBy: { capturedAt: 'desc' },
    });
    if (inverse && inverse.midRate.gt(ZERO)) {
      return new Prisma.Decimal(1).div(inverse.midRate);
    }

    return null;
  }

  /**
   * Records a cross-border settlement, computes FX spread metrics against mid-market,
   * and evaluates any active treasury spread spike alert rules.
   */
  async recordSettlement(input: RecordSettlementInput) {
    const sourceCurrency = normalizeCurrency(input.sourceCurrency);
    const destinationCurrency = normalizeCurrency(input.destinationCurrency);
    const anchorDomain = (input.anchorDomain ?? 'direct-sdex').trim().toLowerCase();
    const settledAt = input.settledAt ?? new Date();

    const midMarketRate =
      input.midMarketRate !== undefined
        ? toDecimal(input.midMarketRate, 'midMarketRate')
        : await this.getMidMarketRate(sourceCurrency, destinationCurrency, settledAt);

    if (!midMarketRate) {
      throw new ValidationError(
        `No mid-market FX snapshot found for ${sourceCurrency}/${destinationCurrency}`
      );
    }

    const traditionalFeePct =
      input.traditionalFeePct !== undefined
        ? toDecimal(input.traditionalFeePct, 'traditionalFeePct')
        : DEFAULT_TRADITIONAL_FEE_PCT;

    const metrics = computeSpreadMetrics({
      sourceAmount: input.sourceAmount,
      destinationAmount: input.destinationAmount,
      midMarketRate,
      networkFeeSource: input.networkFeeSource,
      anchorFeeSource: input.anchorFeeSource,
      traditionalFeePct,
    });

    const sourceAmount = toDecimal(input.sourceAmount, 'sourceAmount');
    const destinationAmount = toDecimal(input.destinationAmount, 'destinationAmount');
    const networkFeeSource =
      input.networkFeeSource !== undefined
        ? toDecimal(input.networkFeeSource, 'networkFeeSource')
        : ZERO;
    const anchorFeeSource =
      input.anchorFeeSource !== undefined
        ? toDecimal(input.anchorFeeSource, 'anchorFeeSource')
        : ZERO;

    const hopCount = Math.max(1, input.hopCount ?? (input.pathAssets ? input.pathAssets.length + 1 : 1));

    const settlement = await prisma.corridorSettlement.upsert({
      where: { txHash: input.txHash },
      update: {
        effectiveRate: metrics.effectiveRate,
        midMarketRate: metrics.midMarketRate,
        spreadBps: metrics.spreadBps,
        totalFeePct: metrics.totalFeePct,
        savingsVsTraditionalPct: metrics.savingsVsTraditionalPct,
      },
      create: {
        workspaceId: input.workspaceId ?? null,
        merchantUserId: input.merchantUserId,
        txHash: input.txHash,
        settlementRail: input.settlementRail,
        anchorDomain,
        sourceCurrency,
        destinationCurrency,
        sourceAmount,
        destinationAmount,
        networkFeeSource,
        anchorFeeSource,
        traditionalFeePct,
        hopCount,
        pathAssets: input.pathAssets ?? undefined,
        effectiveRate: metrics.effectiveRate,
        midMarketRate: metrics.midMarketRate,
        spreadBps: metrics.spreadBps,
        totalFeePct: metrics.totalFeePct,
        savingsVsTraditionalPct: metrics.savingsVsTraditionalPct,
        settledAt,
      },
    });

    const triggeredAlerts = await this.evaluateSpreadAlertRules(settlement);

    return {
      settlement,
      metrics: {
        effectiveRate: metrics.effectiveRate.toFixed(8),
        midMarketRate: metrics.midMarketRate.toFixed(8),
        spreadBps: metrics.spreadBps.toFixed(2),
        networkFeePct: metrics.networkFeePct.toFixed(4),
        anchorFeePct: metrics.anchorFeePct.toFixed(4),
        totalFeePct: metrics.totalFeePct.toFixed(4),
        allInCostPct: metrics.allInCostPct.toFixed(4),
        savingsVsTraditionalPct: metrics.savingsVsTraditionalPct.toFixed(4),
      },
      triggeredAlerts,
    };
  }

  /**
   * Evaluates active spread threshold rules and emits treasury alerts + outbox events on spikes.
   */
  async evaluateSpreadAlertRules(settlement: {
    id: string;
    workspaceId: string | null;
    merchantUserId: string;
    txHash: string;
    sourceCurrency: string;
    destinationCurrency: string;
    anchorDomain: string;
    spreadBps: Prisma.Decimal;
  }) {
    const rules = await prisma.corridorSpreadAlertRule.findMany({
      where: {
        merchantUserId: settlement.merchantUserId,
        sourceCurrency: settlement.sourceCurrency,
        destinationCurrency: settlement.destinationCurrency,
        isActive: true,
        OR: [{ anchorDomain: null }, { anchorDomain: settlement.anchorDomain }],
      },
    });

    const alerts = [];

    for (const rule of rules) {
      if (settlement.spreadBps.gt(rule.maxSpreadBps)) {
        const excessBps = settlement.spreadBps.sub(rule.maxSpreadBps);
        const severity = excessBps.gte(50) ? 'CRITICAL' : 'HIGH';
        const message =
          `Corridor spread spike on ${settlement.sourceCurrency}->${settlement.destinationCurrency} ` +
          `via ${settlement.anchorDomain}: observed ${settlement.spreadBps.toFixed(2)} bps ` +
          `(threshold ${rule.maxSpreadBps.toFixed(2)} bps)`;

        const alert = await prisma.corridorSpreadAlert.create({
          data: {
            ruleId: rule.id,
            workspaceId: settlement.workspaceId,
            merchantUserId: settlement.merchantUserId,
            txHash: settlement.txHash,
            sourceCurrency: settlement.sourceCurrency,
            destinationCurrency: settlement.destinationCurrency,
            anchorDomain: settlement.anchorDomain,
            observedSpreadBps: settlement.spreadBps,
            thresholdSpreadBps: rule.maxSpreadBps,
            severity,
            message,
          },
        });

        await prisma.outboxEvent.create({
          data: {
            eventType: 'corridor.spread_spike',
            aggregateId: settlement.id,
            idempotencyKey: `corridor-spread-alert:${rule.id}:${settlement.txHash}`,
            payload: {
              alertId: alert.id,
              ruleId: rule.id,
              merchantUserId: settlement.merchantUserId,
              workspaceId: settlement.workspaceId,
              txHash: settlement.txHash,
              corridor: `${settlement.sourceCurrency}/${settlement.destinationCurrency}`,
              anchorDomain: settlement.anchorDomain,
              observedSpreadBps: settlement.spreadBps.toFixed(2),
              thresholdSpreadBps: rule.maxSpreadBps.toFixed(2),
              severity,
              message,
            },
          },
        });

        log.warn(
          { alertId: alert.id, txHash: settlement.txHash, spreadBps: settlement.spreadBps.toFixed(2) },
          message
        );

        alerts.push(alert);
      }
    }

    return alerts;
  }

  /**
   * Aggregates corridor FX performance grouped by source/destination pair and anchor domain
   * over a 7d, 30d, or 90d rolling window.
   */
  async aggregateCorridors(params: {
    merchantUserId: string;
    workspaceId?: string;
    window?: CorridorWindow;
    sourceCurrency?: string;
    destinationCurrency?: string;
    anchorDomain?: string;
  }): Promise<CorridorAggregation[]> {
    const window = params.window ?? '30d';
    const since = new Date(Date.now() - WINDOW_DAYS[window] * 24 * 60 * 60 * 1000);

    const rows = await prisma.corridorSettlement.findMany({
      where: {
        merchantUserId: params.merchantUserId,
        ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
        ...(params.sourceCurrency ? { sourceCurrency: normalizeCurrency(params.sourceCurrency) } : {}),
        ...(params.destinationCurrency
          ? { destinationCurrency: normalizeCurrency(params.destinationCurrency) }
          : {}),
        ...(params.anchorDomain ? { anchorDomain: params.anchorDomain.trim().toLowerCase() } : {}),
        settledAt: { gte: since },
      },
      orderBy: { settledAt: 'asc' },
    });

    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      const key = `${row.sourceCurrency}|${row.destinationCurrency}|${row.anchorDomain}`;
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }

    const aggregations: CorridorAggregation[] = [];

    for (const [key, items] of groups.entries()) {
      const [sourceCurrency, destinationCurrency, anchorDomain] = key.split('|');

      let totalVolumeSource = ZERO;
      let totalVolumeDestination = ZERO;
      let totalFeesSource = ZERO;
      let totalMidWeighted = ZERO;
      let totalSpreadBps = ZERO;
      let totalFeePct = ZERO;
      let totalAllInCostPct = ZERO;
      let totalSavingsPct = ZERO;
      let savingsCount = 0;
      let totalHops = 0;

      const spreads: Prisma.Decimal[] = [];
      const railMap = new Map<
        string,
        { count: number; volumeSource: Prisma.Decimal; spreadSum: Prisma.Decimal }
      >();

      for (const item of items) {
        totalVolumeSource = totalVolumeSource.add(item.sourceAmount);
        totalVolumeDestination = totalVolumeDestination.add(item.destinationAmount);
        totalFeesSource = totalFeesSource.add(item.networkFeeSource).add(item.anchorFeeSource);
        totalMidWeighted = totalMidWeighted.add(item.midMarketRate.mul(item.sourceAmount));
        totalSpreadBps = totalSpreadBps.add(item.spreadBps);
        totalFeePct = totalFeePct.add(item.totalFeePct);
        totalAllInCostPct = totalAllInCostPct.add(item.totalFeePct.add(item.spreadBps.div(PCT_MULTIPLIER)));
        totalHops += item.hopCount;
        spreads.push(item.spreadBps);

        if (item.savingsVsTraditionalPct !== null) {
          totalSavingsPct = totalSavingsPct.add(item.savingsVsTraditionalPct);
          savingsCount += 1;
        }

        const railBucket = railMap.get(item.settlementRail) ?? {
          count: 0,
          volumeSource: ZERO,
          spreadSum: ZERO,
        };
        railBucket.count += 1;
        railBucket.volumeSource = railBucket.volumeSource.add(item.sourceAmount);
        railBucket.spreadSum = railBucket.spreadSum.add(item.spreadBps);
        railMap.set(item.settlementRail, railBucket);
      }

      spreads.sort((a, b) => a.cmp(b));
      const countDec = new Prisma.Decimal(items.length);

      const railBreakdown: CorridorAggregation['railBreakdown'] = {};
      for (const [rail, bucket] of railMap.entries()) {
        railBreakdown[rail] = {
          count: bucket.count,
          volumeSource: bucket.volumeSource.toFixed(7),
          avgSpreadBps: bucket.spreadSum.div(bucket.count).toFixed(2),
        };
      }

      aggregations.push({
        sourceCurrency,
        destinationCurrency,
        anchorDomain,
        window,
        settlementCount: items.length,
        totalVolumeSource: totalVolumeSource.toFixed(7),
        totalVolumeDestination: totalVolumeDestination.toFixed(7),
        totalFeesSource: totalFeesSource.toFixed(7),
        averageHopCount: new Prisma.Decimal(totalHops).div(countDec).toFixed(2),
        volumeWeightedEffectiveRate: totalVolumeSource.gt(ZERO)
          ? totalVolumeDestination.div(totalVolumeSource).toFixed(8)
          : '0',
        volumeWeightedMidRate: totalVolumeSource.gt(ZERO)
          ? totalMidWeighted.div(totalVolumeSource).toFixed(8)
          : '0',
        avgSpreadBps: totalSpreadBps.div(countDec).toFixed(2),
        minSpreadBps: spreads[0].toFixed(2),
        maxSpreadBps: spreads[spreads.length - 1].toFixed(2),
        p95SpreadBps: computePercentile(spreads, 95).toFixed(2),
        avgTotalFeePct: totalFeePct.div(countDec).toFixed(4),
        avgAllInCostPct: totalAllInCostPct.div(countDec).toFixed(4),
        avgSavingsVsTraditionalPct:
          savingsCount > 0 ? totalSavingsPct.div(savingsCount).toFixed(4) : '0.0000',
        railBreakdown,
      });
    }

    return aggregations;
  }

  async createAlertRule(input: CreateSpreadAlertRuleInput) {
    const maxSpreadBps = toDecimal(input.maxSpreadBps, 'maxSpreadBps');
    if (maxSpreadBps.lt(ZERO)) {
      throw new ValidationError('maxSpreadBps cannot be negative');
    }

    return prisma.corridorSpreadAlertRule.create({
      data: {
        workspaceId: input.workspaceId ?? null,
        merchantUserId: input.merchantUserId,
        sourceCurrency: normalizeCurrency(input.sourceCurrency),
        destinationCurrency: normalizeCurrency(input.destinationCurrency),
        anchorDomain: input.anchorDomain ? input.anchorDomain.trim().toLowerCase() : null,
        maxSpreadBps,
      },
    });
  }

  async listAlertRules(merchantUserId: string) {
    return prisma.corridorSpreadAlertRule.findMany({
      where: { merchantUserId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async deleteAlertRule(merchantUserId: string, ruleId: string) {
    const existing = await prisma.corridorSpreadAlertRule.findFirst({
      where: { id: ruleId, merchantUserId },
    });
    if (!existing) {
      throw new NotFoundError('Corridor spread alert rule not found');
    }
    await prisma.corridorSpreadAlertRule.delete({ where: { id: ruleId } });
    return { deleted: true, id: ruleId };
  }

  async listAlerts(merchantUserId: string, acknowledged?: boolean) {
    return prisma.corridorSpreadAlert.findMany({
      where: {
        merchantUserId,
        ...(acknowledged !== undefined ? { acknowledged } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async acknowledgeAlert(merchantUserId: string, alertId: string) {
    const existing = await prisma.corridorSpreadAlert.findFirst({
      where: { id: alertId, merchantUserId },
    });
    if (!existing) {
      throw new NotFoundError('Corridor spread alert not found');
    }
    return prisma.corridorSpreadAlert.update({
      where: { id: alertId },
      data: { acknowledged: true },
    });
  }
}

export const corridorBenchmarkService = new CorridorBenchmarkService();
