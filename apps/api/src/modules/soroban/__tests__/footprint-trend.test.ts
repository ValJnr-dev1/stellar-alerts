import { describe, expect, it } from 'vitest';
import {
  extractSorobanResourceMeta,
  FootprintTrendService,
} from '../footprint-trend.service';

describe('Soroban Resource Footprint Telemetry Tracker (#1121)', () => {
  it('separates nonRefundableResourceFee and refundableResourceFee stroops from TransactionResultMeta', () => {
    const extracted = extractSorobanResourceMeta({
      sorobanMeta: {
        resources: {
          cpuInstructions: 45_000_000,
          readBytes: 51_200,
          writeBytes: 16_384,
          readLedgerEntries: 10,
          writeLedgerEntries: 4,
        },
        ext: {
          v1: {
            totalNonRefundableResourceFeeCharged: '125000',
            totalRefundableResourceFeeCharged: '84000',
          },
        },
      },
    });

    expect(extracted.cpuInstructions).toBe(45_000_000);
    expect(extracted.readBytes).toBe(51_200);
    expect(extracted.writeBytes).toBe(16_384);
    expect(extracted.nonRefundableResourceFeeStroops).toBe(125_000);
    expect(extracted.refundableResourceFeeStroops).toBe(84_000);
  });

  it('computes utilization % and fires FOOTPRINT_CAP_WARNING when p95 exceeds 80%', () => {
    const service = new FootprintTrendService();

    const safe = service.recordInvocation({
      workspaceId: 'ws-1',
      contractId: 'C123',
      fnName: 'transfer',
      txHash: 'tx-1',
      timestamp: '2026-12-01T00:00:00Z',
      cpuInstructions: 50_000_000,
      readBytes: 40_000,
      writeBytes: 20_000,
      readLedgerEntries: 5,
      writeLedgerEntries: 2,
      nonRefundableResourceFeeStroops: 1000,
      refundableResourceFeeStroops: 500,
    });
    expect(safe.alert).toBeUndefined();
    expect(safe.summary.p95CpuPct).toBe(50);

    const breach = service.recordInvocation({
      workspaceId: 'ws-1',
      contractId: 'C123',
      fnName: 'transfer',
      txHash: 'tx-2',
      timestamp: '2026-12-01T00:01:00Z',
      cpuInstructions: 85_000_000,
      readBytes: 180_000,
      writeBytes: 20_000,
      readLedgerEntries: 5,
      writeLedgerEntries: 2,
      nonRefundableResourceFeeStroops: 2000,
      refundableResourceFeeStroops: 1000,
    });
    expect(breach.alert).toBeDefined();
    expect(breach.alert?.code).toBe('FOOTPRINT_CAP_WARNING');
    expect(breach.alert?.exceededDimensions).toContain('cpu');
    expect(breach.alert?.exceededDimensions).toContain('readBytes');
  });
});
