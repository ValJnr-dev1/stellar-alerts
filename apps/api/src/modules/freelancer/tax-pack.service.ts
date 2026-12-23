import PDFDocument from 'pdfkit';
import { prisma } from '../../lib/prisma';
import { clientDirectoryService } from './client-directory.service';
import {
  buildSafeCsvRow,
  computeCostBasisLots,
  CostBasisLedgerResult,
  CostBasisMethod,
  FixedDecimal,
  LedgerTaxEvent,
} from './cost-basis';

export type TaxJurisdiction = 'US_IRS' | 'UK_HMRC' | 'EU_DAC8' | 'CA_CRA' | 'AU_ATO' | 'GLOBAL';
export type TaxCurrency = 'USD' | 'EUR' | 'GBP' | 'CAD' | 'AUD';

export interface TaxPackOptions {
  userId?: string;
  workspaceId?: string;
  taxYear: number;
  jurisdiction?: TaxJurisdiction;
  currency?: TaxCurrency;
  method?: CostBasisMethod;
  /** Optional explicit FX rates per asset code -> quote currency unit price. */
  fxRates?: Record<string, string | number>;
  /** Optional pre-loaded ledger events (disposals, trades, or fixture overrides). */
  additionalEvents?: LedgerTaxEvent[];
}

export interface TaxIncomeLineItem {
  txHash: string;
  receivedAt: string;
  quarter: 'Q1' | 'Q2' | 'Q3' | 'Q4';
  asset: string;
  quantity: string;
  unitRate: string;
  fiatValue: string;
  currency: TaxCurrency;
  fxSource: 'snapshot' | 'override' | 'stable_peg' | 'unpriced';
  fromAddress: string;
  clientTag: string;
  clientName: string | null;
  memo: string | null;
}

export interface TaxPackBreakdownEntry {
  key: string;
  paymentCount: number;
  totalFiatIncome: string;
  nativeQuantity?: string;
}

export interface TaxPackSummary {
  metadata: {
    generatedAt: string;
    taxYear: number;
    jurisdiction: TaxJurisdiction;
    jurisdictionFormHint: string;
    currency: TaxCurrency;
    costBasisMethod: CostBasisMethod;
    workspaceId: string | null;
    userId: string | null;
    totalTransactions: number;
  };
  totals: {
    grossIncome: string;
    disposalProceeds: string;
    disposalCostBasis: string;
    netCapitalGainLoss: string;
    shortTermGainLoss: string;
    longTermGainLoss: string;
    estimatedTaxableIncome: string;
  };
  byAsset: TaxPackBreakdownEntry[];
  byClientTag: TaxPackBreakdownEntry[];
  byQuarter: TaxPackBreakdownEntry[];
  incomeLines: TaxIncomeLineItem[];
  costBasisReport: CostBasisLedgerResult;
}

const JURISDICTION_FORM_HINTS: Record<TaxJurisdiction, string> = {
  US_IRS: 'IRS Form 1099-DA / Schedule C / Form 8949',
  UK_HMRC: 'HMRC Self Assessment (SA103 / SA108)',
  EU_DAC8: 'EU DAC8 Digital Asset Income Summary',
  CA_CRA: 'CRA Form T2125 / Schedule 3',
  AU_ATO: 'ATO MyTax Business & CGT Schedule',
  GLOBAL: 'Multi-Jurisdiction Freelancer Income & Cost-Basis Summary',
};

const DEFAULT_STABLE_PEGS: Record<string, string> = {
  USDC: '1',
  USDS: '1',
  USD: '1',
  EURC: '1',
  EUR: '1',
};

function quarterOf(date: Date): 'Q1' | 'Q2' | 'Q3' | 'Q4' {
  const month = date.getUTCMonth(); // 0..11
  if (month <= 2) return 'Q1';
  if (month <= 5) return 'Q2';
  if (month <= 8) return 'Q3';
  return 'Q4';
}

export class TaxPackGeneratorService {
  private readonly prismaClient = prisma as any;

  async generateSummary(options: TaxPackOptions): Promise<TaxPackSummary> {
    const jurisdiction: TaxJurisdiction = options.jurisdiction ?? 'US_IRS';
    const currency: TaxCurrency = options.currency ?? 'USD';
    const method: CostBasisMethod = options.method ?? 'FIFO';
    const yearStart = new Date(Date.UTC(options.taxYear, 0, 1, 0, 0, 0, 0));
    const yearEnd = new Date(Date.UTC(options.taxYear + 1, 0, 1, 0, 0, 0, 0));

    const payments = await this.loadPaymentsForScope(options, yearStart, yearEnd);
    const paymentIds = payments.map((p: any) => p.id).filter(Boolean);

    const snapshots = paymentIds.length
      ? await this.prismaClient.paymentFxSnapshot.findMany({
          where: { paymentId: { in: paymentIds }, quoteCurrency: currency },
        })
      : [];
    const snapshotByPaymentId = new Map<string, any>(
      snapshots.map((s: any) => [s.paymentId, s]),
    );

    const incomeLines: TaxIncomeLineItem[] = [];
    const ledgerEvents: LedgerTaxEvent[] = [];

    for (const payment of payments) {
      const receivedDate = new Date(payment.receivedAt);
      const asset = String(payment.asset || 'XLM').toUpperCase();
      const qty = FixedDecimal.from(String(payment.amount)).abs();

      const snapshot = snapshotByPaymentId.get(payment.id);
      let unitRate = FixedDecimal.ZERO;
      let fiatValue = FixedDecimal.ZERO;
      let fxSource: TaxIncomeLineItem['fxSource'] = 'unpriced';

      if (snapshot) {
        unitRate = FixedDecimal.from(String(snapshot.rate));
        fiatValue = FixedDecimal.from(String(snapshot.fiatValue));
        fxSource = 'snapshot';
      } else if (options.fxRates && options.fxRates[asset] !== undefined) {
        unitRate = FixedDecimal.from(options.fxRates[asset]);
        fiatValue = qty.mul(unitRate);
        fxSource = 'override';
      } else if (
        (asset === 'USDC' && currency === 'USD') ||
        (asset === 'EURC' && currency === 'EUR') ||
        (DEFAULT_STABLE_PEGS[asset] && asset === currency)
      ) {
        unitRate = FixedDecimal.from(DEFAULT_STABLE_PEGS[asset] ?? '1');
        fiatValue = qty.mul(unitRate);
        fxSource = 'stable_peg';
      }

      let clientTag = 'unassigned';
      let clientName: string | null = null;
      if (options.workspaceId) {
        const resolved = await clientDirectoryService.resolveCounterparty(
          options.workspaceId,
          payment.fromAddress,
          payment.memo ?? null,
        );
        if (resolved) {
          clientTag = resolved.tag;
          clientName = resolved.name;
        }
      }

      const line: TaxIncomeLineItem = {
        txHash: payment.txHash,
        receivedAt: receivedDate.toISOString(),
        quarter: quarterOf(receivedDate),
        asset,
        quantity: qty.toFixed(7, true),
        unitRate: unitRate.toFixed(6, true),
        fiatValue: fiatValue.toFixed(2),
        currency,
        fxSource,
        fromAddress: payment.fromAddress,
        clientTag,
        clientName,
        memo: payment.memo ?? null,
      };
      incomeLines.push(line);

      ledgerEvents.push({
        id: payment.id,
        txHash: payment.txHash,
        asset,
        kind: 'income',
        quantity: line.quantity,
        fiatValue: line.fiatValue,
        timestamp: receivedDate,
        clientTag,
        clientName,
        fromAddress: payment.fromAddress,
        memo: payment.memo ?? null,
      });
    }

    if (options.additionalEvents?.length) {
      for (const extra of options.additionalEvents) {
        ledgerEvents.push(extra);
      }
    }

    const costBasisReport = computeCostBasisLots(ledgerEvents, method);
    return this.assembleSummaryFromLines({
      incomeLines,
      costBasisReport,
      taxYear: options.taxYear,
      jurisdiction,
      currency,
      method,
      workspaceId: options.workspaceId ?? null,
      userId: options.userId ?? null,
    });
  }

  /**
   * Generates a complete summary directly from in-memory events (useful for
   * deterministic golden fixture processing or custom imports).
   */
  generateSummaryFromEvents(
    events: LedgerTaxEvent[],
    options: {
      taxYear: number;
      jurisdiction?: TaxJurisdiction;
      currency?: TaxCurrency;
      method?: CostBasisMethod;
      workspaceId?: string | null;
      userId?: string | null;
    },
  ): TaxPackSummary {
    const jurisdiction: TaxJurisdiction = options.jurisdiction ?? 'US_IRS';
    const currency: TaxCurrency = options.currency ?? 'USD';
    const method: CostBasisMethod = options.method ?? 'FIFO';

    const incomeLines: TaxIncomeLineItem[] = events
      .filter((e) => e.kind === 'income' || e.kind === 'receive')
      .map((e) => {
        const dt = new Date(e.timestamp);
        const qty = FixedDecimal.from(e.quantity).abs();
        const fiat = FixedDecimal.from(e.fiatValue).abs();
        const unit = qty.isPositive() ? fiat.div(qty) : FixedDecimal.ZERO;
        return {
          txHash: e.txHash,
          receivedAt: dt.toISOString(),
          quarter: quarterOf(dt),
          asset: e.asset.trim().toUpperCase(),
          quantity: qty.toFixed(7, true),
          unitRate: unit.toFixed(6, true),
          fiatValue: fiat.toFixed(2),
          currency,
          fxSource: 'snapshot' as const,
          fromAddress: e.fromAddress ?? '',
          clientTag: e.clientTag ?? 'unassigned',
          clientName: e.clientName ?? null,
          memo: e.memo ?? null,
        };
      });

    const costBasisReport = computeCostBasisLots(events, method);
    return this.assembleSummaryFromLines({
      incomeLines,
      costBasisReport,
      taxYear: options.taxYear,
      jurisdiction,
      currency,
      method,
      workspaceId: options.workspaceId ?? null,
      userId: options.userId ?? null,
    });
  }

  /**
   * Exports formula-injection-safe income ledger CSV with full txHash provenance.
   */
  generateIncomeCsv(summary: TaxPackSummary): string {
    const header = [
      'Tax Year',
      'Quarter',
      'Date Received (UTC)',
      'Asset',
      'Quantity',
      `Unit Rate (${summary.metadata.currency})`,
      `Fiat Value (${summary.metadata.currency})`,
      'FX Source',
      'Client Tag',
      'Client Name',
      'From Address',
      'Memo',
      'Transaction Hash',
    ];

    const rows = summary.incomeLines.map((line) => [
      summary.metadata.taxYear,
      line.quarter,
      line.receivedAt,
      line.asset,
      line.quantity,
      line.unitRate,
      line.fiatValue,
      line.fxSource,
      line.clientTag,
      line.clientName ?? '',
      line.fromAddress,
      line.memo ?? '',
      line.txHash,
    ]);

    return [buildSafeCsvRow(header), ...rows.map(buildSafeCsvRow)].join('\n');
  }

  /**
   * Exports IRS Form 1099-DA mapped CSV for digital asset disposals & cost basis.
   */
  generateForm1099DaCsv(summary: TaxPackSummary): string {
    const header = [
      'Tax Year',
      'Digital Asset Code',
      'Units Disposed',
      'Date Acquired (Box 1a)',
      'Date Sold or Disposed (Box 1b)',
      `Gross Proceeds ${summary.metadata.currency} (Box 1f)`,
      `Cost or Other Basis ${summary.metadata.currency} (Box 1g)`,
      'Gain or Loss',
      'Holding Term',
      'Accounting Method',
      'Disposal Tx Hash',
      'Acquired Lot Tx Hashes',
    ];

    const rows = summary.costBasisReport.disposals.map((d) => [
      summary.metadata.taxYear,
      d.asset,
      d.quantityDisposed,
      d.earliestAcquiredAt ? d.earliestAcquiredAt.slice(0, 10) : 'VARIOUS',
      d.disposedAt.slice(0, 10),
      d.proceeds,
      d.costBasis,
      d.realizedGainLoss,
      d.holdingTerm,
      summary.metadata.costBasisMethod,
      d.disposalTxHash,
      d.matchedLots.map((l) => l.acquisitionTxHash).join(';'),
    ]);

    return [buildSafeCsvRow(header), ...rows.map(buildSafeCsvRow)].join('\n');
  }

  /**
   * Renders a printable annual PDF tax summary pack with income breakdown,
   * cost-basis totals, and transaction hash provenance.
   */
  async generatePdfBuffer(summary: TaxPackSummary): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 48, size: 'A4' });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const { metadata, totals } = summary;

      doc.fontSize(18).text(`Stellar Alerts — Tax-Year Income Pack (${metadata.taxYear})`);
      doc.moveDown(0.3);
      doc
        .fontSize(10)
        .fillColor('#555555')
        .text(`Jurisdiction: ${metadata.jurisdiction} (${metadata.jurisdictionFormHint})`)
        .text(`Reporting Currency: ${metadata.currency} | Cost-Basis Method: ${metadata.costBasisMethod}`)
        .text(`Generated: ${metadata.generatedAt} | Transactions: ${metadata.totalTransactions}`);

      doc.moveDown(1);
      doc.fillColor('#000000').fontSize(13).text('Executive Summary');
      doc.moveDown(0.4);
      doc.fontSize(10);
      doc.text(`Gross Ordinary Income: ${totals.grossIncome} ${metadata.currency}`);
      doc.text(`Disposal Proceeds: ${totals.disposalProceeds} ${metadata.currency}`);
      doc.text(`Disposal Cost Basis: ${totals.disposalCostBasis} ${metadata.currency}`);
      doc.text(`Net Capital Gain/Loss: ${totals.netCapitalGainLoss} ${metadata.currency}`);
      doc.text(`  Short-Term Gain/Loss: ${totals.shortTermGainLoss} ${metadata.currency}`);
      doc.text(`  Long-Term Gain/Loss: ${totals.longTermGainLoss} ${metadata.currency}`);
      doc.text(`Estimated Total Taxable Income: ${totals.estimatedTaxableIncome} ${metadata.currency}`);

      doc.moveDown(1);
      doc.fontSize(13).text('Income by Asset');
      doc.moveDown(0.3).fontSize(9);
      for (const entry of summary.byAsset) {
        doc.text(
          `${entry.key}: ${entry.totalFiatIncome} ${metadata.currency} (${entry.nativeQuantity ?? '-'} units, ${entry.paymentCount} receipts)`,
        );
      }

      doc.moveDown(0.8);
      doc.fontSize(13).text('Income by Client Tag');
      doc.moveDown(0.3).fontSize(9);
      for (const entry of summary.byClientTag) {
        doc.text(`${entry.key}: ${entry.totalFiatIncome} ${metadata.currency} (${entry.paymentCount} receipts)`);
      }

      doc.moveDown(0.8);
      doc.fontSize(13).text('Income by Calendar Quarter');
      doc.moveDown(0.3).fontSize(9);
      for (const entry of summary.byQuarter) {
        doc.text(`${entry.key}: ${entry.totalFiatIncome} ${metadata.currency} (${entry.paymentCount} receipts)`);
      }

      doc.addPage();
      doc.fontSize(13).text('Transaction Hash Provenance Ledger');
      doc.moveDown(0.4).fontSize(8);
      for (const line of summary.incomeLines.slice(0, 200)) {
        doc.text(
          `${line.receivedAt.slice(0, 10)} | ${line.quarter} | ${line.asset} ${line.quantity} | ${line.fiatValue} ${line.currency} | ${line.clientTag} | ${line.txHash}`,
        );
      }

      if (summary.costBasisReport.disposals.length > 0) {
        doc.moveDown(1);
        doc.fontSize(13).text(`Disposals (${metadata.costBasisMethod})`);
        doc.moveDown(0.3).fontSize(8);
        for (const d of summary.costBasisReport.disposals.slice(0, 200)) {
          doc.text(
            `${d.disposedAt.slice(0, 10)} | ${d.asset} ${d.quantityDisposed} | Proceeds ${d.proceeds} | Basis ${d.costBasis} | G/L ${d.realizedGainLoss} (${d.holdingTerm}) | ${d.disposalTxHash}`,
          );
        }
      }

      doc.end();
    });
  }

  private assembleSummaryFromLines(params: {
    incomeLines: TaxIncomeLineItem[];
    costBasisReport: CostBasisLedgerResult;
    taxYear: number;
    jurisdiction: TaxJurisdiction;
    currency: TaxCurrency;
    method: CostBasisMethod;
    workspaceId: string | null;
    userId: string | null;
  }): TaxPackSummary {
    const assetMap = new Map<string, { qty: FixedDecimal; fiat: FixedDecimal; count: number }>();
    const clientMap = new Map<string, { fiat: FixedDecimal; count: number }>();
    const quarterMap = new Map<string, { fiat: FixedDecimal; count: number }>([
      ['Q1', { fiat: FixedDecimal.ZERO, count: 0 }],
      ['Q2', { fiat: FixedDecimal.ZERO, count: 0 }],
      ['Q3', { fiat: FixedDecimal.ZERO, count: 0 }],
      ['Q4', { fiat: FixedDecimal.ZERO, count: 0 }],
    ]);

    let grossIncome = FixedDecimal.ZERO;

    for (const line of params.incomeLines) {
      const fiat = FixedDecimal.from(line.fiatValue);
      const qty = FixedDecimal.from(line.quantity);
      grossIncome = grossIncome.add(fiat);

      const a = assetMap.get(line.asset) ?? { qty: FixedDecimal.ZERO, fiat: FixedDecimal.ZERO, count: 0 };
      assetMap.set(line.asset, { qty: a.qty.add(qty), fiat: a.fiat.add(fiat), count: a.count + 1 });

      const c = clientMap.get(line.clientTag) ?? { fiat: FixedDecimal.ZERO, count: 0 };
      clientMap.set(line.clientTag, { fiat: c.fiat.add(fiat), count: c.count + 1 });

      const q = quarterMap.get(line.quarter) ?? { fiat: FixedDecimal.ZERO, count: 0 };
      quarterMap.set(line.quarter, { fiat: q.fiat.add(fiat), count: q.count + 1 });
    }

    const netGain = FixedDecimal.from(params.costBasisReport.totalRealizedGainLoss);
    const estimatedTaxable = grossIncome.add(netGain);

    return {
      metadata: {
        generatedAt: new Date().toISOString(),
        taxYear: params.taxYear,
        jurisdiction: params.jurisdiction,
        jurisdictionFormHint: JURISDICTION_FORM_HINTS[params.jurisdiction],
        currency: params.currency,
        costBasisMethod: params.method,
        workspaceId: params.workspaceId,
        userId: params.userId,
        totalTransactions: params.incomeLines.length + params.costBasisReport.disposals.length,
      },
      totals: {
        grossIncome: grossIncome.toFixed(2),
        disposalProceeds: params.costBasisReport.totalProceeds,
        disposalCostBasis: params.costBasisReport.totalCostBasis,
        netCapitalGainLoss: params.costBasisReport.totalRealizedGainLoss,
        shortTermGainLoss: params.costBasisReport.totalShortTermGainLoss,
        longTermGainLoss: params.costBasisReport.totalLongTermGainLoss,
        estimatedTaxableIncome: estimatedTaxable.toFixed(2),
      },
      byAsset: Array.from(assetMap.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, v]) => ({
          key,
          paymentCount: v.count,
          nativeQuantity: v.qty.toFixed(7, true),
          totalFiatIncome: v.fiat.toFixed(2),
        })),
      byClientTag: Array.from(clientMap.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, v]) => ({
          key,
          paymentCount: v.count,
          totalFiatIncome: v.fiat.toFixed(2),
        })),
      byQuarter: ['Q1', 'Q2', 'Q3', 'Q4'].map((key) => {
        const v = quarterMap.get(key) ?? { fiat: FixedDecimal.ZERO, count: 0 };
        return {
          key,
          paymentCount: v.count,
          totalFiatIncome: v.fiat.toFixed(2),
        };
      }),
      incomeLines: params.incomeLines,
      costBasisReport: params.costBasisReport,
    };
  }

  private async loadPaymentsForScope(
    options: TaxPackOptions,
    yearStart: Date,
    yearEnd: Date,
  ): Promise<any[]> {
    let userIds: string[] = [];

    if (options.workspaceId) {
      const ws = await this.prismaClient.workspace.findUnique({
        where: { id: options.workspaceId },
        select: { ownerId: true, members: { select: { userId: true } } },
      });
      if (ws) {
        userIds = Array.from(
          new Set<string>([ws.ownerId, ...(ws.members ?? []).map((m: { userId: string }) => m.userId)]),
        );
      }
    } else if (options.userId) {
      userIds = [options.userId];
    }

    if (userIds.length === 0) return [];

    const wallets = await this.prismaClient.wallet.findMany({
      where: { userId: { in: userIds }, deletedAt: null },
      select: { id: true },
    });
    if (wallets.length === 0) return [];

    return this.prismaClient.payment.findMany({
      where: {
        walletId: { in: wallets.map((w: { id: string }) => w.id) },
        receivedAt: { gte: yearStart, lt: yearEnd },
      },
      orderBy: { receivedAt: 'asc' },
    });
  }
}

export const taxPackGeneratorService = new TaxPackGeneratorService();
