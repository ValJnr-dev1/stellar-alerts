'use client';

import React from 'react';

export interface FootprintBudgetSummaryProps {
  summary: {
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
  } | null;
}

function UtilizationBar({ label, pct }: { label: string; pct: number }) {
  const clamped = Math.min(100, Math.max(0, pct));
  const barColor =
    clamped > 80 ? 'bg-red-500' : clamped > 60 ? 'bg-amber-500' : 'bg-emerald-500';

  return (
    <div className="space-y-1">
      <div className="flex justify-between text-xs">
        <span>{label}</span>
        <span>{clamped.toFixed(1)}%</span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuenow={clamped}
        aria-valuemin={0}
        aria-valuemax={100}
        className="h-2 w-full overflow-hidden rounded bg-slate-800"
      >
        <div className={`h-full ${barColor}`} style={{ width: `${clamped}%` }} />
      </div>
    </div>
  );
}

export function FootprintBudgetChart({ summary }: FootprintBudgetSummaryProps) {
  if (!summary || summary.sampleCount === 0) {
    return (
      <div
        role="region"
        aria-label="Soroban Footprint Budget"
        className="rounded-lg border border-slate-800 p-4 text-sm text-slate-400"
      >
        No Soroban resource footprint telemetry recorded yet.
      </div>
    );
  }

  return (
    <section
      role="region"
      aria-label={`Soroban Footprint Budget for ${summary.fnName}`}
      className="space-y-3 rounded-lg border border-slate-800 p-4"
    >
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold">{summary.fnName}</h3>
          <p className="text-xs text-slate-400">{summary.contractId}</p>
        </div>
        {summary.alertTriggered && (
          <span className="rounded bg-red-500/20 px-2 py-0.5 text-xs font-medium text-red-400">
            FOOTPRINT_CAP_WARNING
          </span>
        )}
      </div>

      <div className="space-y-2">
        <UtilizationBar label="p95 CPU Instructions" pct={summary.p95CpuPct} />
        <UtilizationBar label="p95 Read Bytes" pct={summary.p95ReadBytesPct} />
        <UtilizationBar label="p95 Write Bytes" pct={summary.p95WriteBytesPct} />
      </div>

      <div className="flex justify-between border-t border-slate-800 pt-2 text-xs text-slate-400">
        <span>Non-refundable fee: {summary.avgNonRefundableFeeStroops} stroops</span>
        <span>Refundable rent fee: {summary.avgRefundableFeeStroops} stroops</span>
      </div>
    </section>
  );
}
