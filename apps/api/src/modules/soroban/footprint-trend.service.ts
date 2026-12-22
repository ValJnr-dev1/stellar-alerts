export interface SorobanNetworkLimits {
  maxCpuInstructions: number;
  maxReadBytes: number;
  maxWriteBytes: number;
  maxReadLedgerEntries: number;
  maxWriteLedgerEntries: number;
}

export const DEFAULT_SOROBAN_LIMITS: SorobanNetworkLimits = {
  maxCpuInstructions: 100_000_000,
  maxReadBytes: 204_800,
  maxWriteBytes: 131_072,
  maxReadLedgerEntries: 40,
  maxWriteLedgerEntries: 25,
};

export interface SorobanResourceSample {
  workspaceId: string;
  contractId: string;
  fnName: string;
  txHash: string;
  timestamp: string;
  cpuInstructions: number;
  readBytes: number;
  writeBytes: number;
  readLedgerEntries: number;
  writeLedgerEntries: number;
  nonRefundableResourceFeeStroops: number;
  refundableResourceFeeStroops: number;
}

export interface FootprintUtilizationSummary {
  contractId: string;
  fnName: string;
  sampleCount: number;
  p50CpuPct: number;
  p95CpuPct: number;
  p50ReadBytesPct: number;
  p95ReadBytesPct: number;
  p50WriteBytesPct: number;
  p95WriteBytesPct: number;
  avgNonRefundableFeeStroops: number;
  avgRefundableFeeStroops: number;
  alertTriggered: boolean;
  exceededDimensions: Array<'cpu' | 'readBytes' | 'writeBytes'>;
}

export interface FootprintCapAlert {
  code: 'FOOTPRINT_CAP_WARNING';
  workspaceId: string;
  contractId: string;
  fnName: string;
  thresholdPct: number;
  exceededDimensions: Array<'cpu' | 'readBytes' | 'writeBytes'>;
  p95CpuPct: number;
  p95ReadBytesPct: number;
  p95WriteBytesPct: number;
  triggeredAt: string;
}

function toSafeNumber(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, val);
  if (typeof val === 'bigint') return Number(val < 0n ? 0n : val);
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  }
  return 0;
}

export function extractSorobanResourceMeta(meta: Record<string, any>): {
  cpuInstructions: number;
  readBytes: number;
  writeBytes: number;
  readLedgerEntries: number;
  writeLedgerEntries: number;
  nonRefundableResourceFeeStroops: number;
  refundableResourceFeeStroops: number;
} {
  const sorobanMeta = meta?.sorobanMeta ?? meta?.v3?.sorobanMeta ?? meta ?? {};
  const ext = sorobanMeta?.ext?.v1 ?? sorobanMeta?.feeBreakdown ?? {};
  const resources = sorobanMeta?.resources ?? meta?.resources ?? {};

  return {
    cpuInstructions: toSafeNumber(
      resources.cpuInstructions ?? sorobanMeta.cpuInstructions ?? meta.cpuInstructions,
    ),
    readBytes: toSafeNumber(
      resources.readBytes ?? sorobanMeta.readBytes ?? meta.readBytes,
    ),
    writeBytes: toSafeNumber(
      resources.writeBytes ?? sorobanMeta.writeBytes ?? meta.writeBytes,
    ),
    readLedgerEntries: toSafeNumber(
      resources.readLedgerEntries ?? sorobanMeta.readLedgerEntries,
    ),
    writeLedgerEntries: toSafeNumber(
      resources.writeLedgerEntries ?? sorobanMeta.writeLedgerEntries,
    ),
    nonRefundableResourceFeeStroops: toSafeNumber(
      ext.totalNonRefundableResourceFeeCharged ??
        sorobanMeta.nonRefundableResourceFee ??
        meta.nonRefundableResourceFee,
    ),
    refundableResourceFeeStroops: toSafeNumber(
      ext.totalRefundableResourceFeeCharged ??
        sorobanMeta.refundableResourceFee ??
        meta.refundableResourceFee,
    ),
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function toPct(val: number, max: number): number {
  if (max <= 0) return 0;
  return Math.round((val / max) * 10000) / 100;
}

export class FootprintTrendService {
  private readonly samples = new Map<string, SorobanResourceSample[]>();
  private readonly limits: SorobanNetworkLimits;
  private readonly warningThresholdPct: number;

  constructor(options?: {
    limits?: Partial<SorobanNetworkLimits>;
    warningThresholdPct?: number;
  }) {
    this.limits = { ...DEFAULT_SOROBAN_LIMITS, ...options?.limits };
    this.warningThresholdPct = options?.warningThresholdPct ?? 80;
  }

  recordInvocation(
    sample: SorobanResourceSample,
  ): { summary: FootprintUtilizationSummary; alert?: FootprintCapAlert } {
    const key = `${sample.workspaceId}:${sample.contractId}:${sample.fnName}`;
    const list = this.samples.get(key) ?? [];
    list.push(sample);
    this.samples.set(key, list);

    const summary = this.getSummary(sample.workspaceId, sample.contractId, sample.fnName);
    if (!summary.alertTriggered) {
      return { summary };
    }

    return {
      summary,
      alert: {
        code: 'FOOTPRINT_CAP_WARNING',
        workspaceId: sample.workspaceId,
        contractId: sample.contractId,
        fnName: sample.fnName,
        thresholdPct: this.warningThresholdPct,
        exceededDimensions: summary.exceededDimensions,
        p95CpuPct: summary.p95CpuPct,
        p95ReadBytesPct: summary.p95ReadBytesPct,
        p95WriteBytesPct: summary.p95WriteBytesPct,
        triggeredAt: sample.timestamp,
      },
    };
  }

  getSummary(workspaceId: string, contractId: string, fnName: string): FootprintUtilizationSummary {
    const key = `${workspaceId}:${contractId}:${fnName}`;
    const list = this.samples.get(key) ?? [];

    const cpus = list.map((s) => s.cpuInstructions);
    const reads = list.map((s) => s.readBytes);
    const writes = list.map((s) => s.writeBytes);

    const p50CpuPct = toPct(percentile(cpus, 50), this.limits.maxCpuInstructions);
    const p95CpuPct = toPct(percentile(cpus, 95), this.limits.maxCpuInstructions);
    const p50ReadBytesPct = toPct(percentile(reads, 50), this.limits.maxReadBytes);
    const p95ReadBytesPct = toPct(percentile(reads, 95), this.limits.maxReadBytes);
    const p50WriteBytesPct = toPct(percentile(writes, 50), this.limits.maxWriteBytes);
    const p95WriteBytesPct = toPct(percentile(writes, 95), this.limits.maxWriteBytes);

    const exceededDimensions: Array<'cpu' | 'readBytes' | 'writeBytes'> = [];
    if (p95CpuPct > this.warningThresholdPct) exceededDimensions.push('cpu');
    if (p95ReadBytesPct > this.warningThresholdPct) exceededDimensions.push('readBytes');
    if (p95WriteBytesPct > this.warningThresholdPct) exceededDimensions.push('writeBytes');

    const count = list.length || 1;
    const avgNonRefundableFeeStroops = Math.round(
      list.reduce((acc, s) => acc + s.nonRefundableResourceFeeStroops, 0) / count,
    );
    const avgRefundableFeeStroops = Math.round(
      list.reduce((acc, s) => acc + s.refundableResourceFeeStroops, 0) / count,
    );

    return {
      contractId,
      fnName,
      sampleCount: list.length,
      p50CpuPct,
      p95CpuPct,
      p50ReadBytesPct,
      p95ReadBytesPct,
      p50WriteBytesPct,
      p95WriteBytesPct,
      avgNonRefundableFeeStroops,
      avgRefundableFeeStroops,
      alertTriggered: exceededDimensions.length > 0,
      exceededDimensions,
    };
  }
}
