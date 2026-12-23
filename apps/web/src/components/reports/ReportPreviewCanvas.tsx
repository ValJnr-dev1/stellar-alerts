'use client';

import React, { useMemo } from 'react';
import type {
  ExecutiveReportData,
  KpiRow,
  AssetBreakdownItem,
  CounterpartyRow,
  SecurityEvent,
} from '../../utils/pdf-report-export';

interface ReportPreviewCanvasProps {
  data: ExecutiveReportData;
}

// ── Sub-components ───────────────────────────────────────────────────────────

function KpiTable({ kpis, accent }: { kpis: KpiRow[]; accent: string }) {
  return (
    <section className="mb-6">
      <h3 className="text-xs font-bold uppercase tracking-widest mb-3" style={{ color: accent }}>
        KPI Summary
      </h3>
      <table className="w-full text-xs border-collapse">
        <thead>
          <tr className="border-b border-slate-200 text-slate-500">
            <th className="text-left py-2 pr-4 font-semibold">Metric</th>
            <th className="text-right py-2 px-2 font-semibold">Value</th>
            <th className="text-right py-2 pl-2 font-semibold">Change</th>
          </tr>
        </thead>
        <tbody>
          {kpis.map((k, i) => (
            <tr key={i} className="border-b border-slate-100">
              <td className="py-2 pr-4 text-slate-600">{k.label}</td>
              <td className="py-2 px-2 text-right font-semibold text-slate-800">{k.value}</td>
              <td
                className="py-2 pl-2 text-right font-semibold"
                style={{ color: k.change?.startsWith('+') ? '#16a34a' : '#dc2626' }}
              >
                {k.change ?? '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function AssetBars({ assets, accent }: { assets: AssetBreakdownItem[]; accent: string }) {
  return (
    <section className="mb-6">
      <h3 className="text-xs font-bold uppercase tracking-widest mb-3" style={{ color: accent }}>
        Asset Breakdown
      </h3>
      {assets.map((item) => (
        <div key={item.asset} className="mb-3">
          <div className="flex justify-between text-xs mb-1">
            <span className="font-semibold text-slate-700">{item.asset}</span>
            <span className="text-slate-500">
              {item.amount} · {item.percentage.toFixed(1)}%
            </span>
          </div>
          <div className="h-1.5 bg-slate-200 rounded-full overflow-hidden">
            <div
              className="h-full rounded-full transition-all duration-500"
              style={{ width: `${item.percentage}%`, backgroundColor: accent }}
            />
          </div>
        </div>
      ))}
    </section>
  );
}

function CounterpartyTable({
  counterparties,
  accent,
}: {
  counterparties: CounterpartyRow[];
  accent: string;
}) {
  return (
    <section className="mb-6">
      <h3 className="text-xs font-bold uppercase tracking-widest mb-3" style={{ color: accent }}>
        Top Counterparties
      </h3>
      <table className="w-full text-xs border-collapse">
        <thead>
          <tr className="border-b border-slate-200 text-slate-500">
            <th className="text-left py-2 pr-2 font-semibold w-6">#</th>
            <th className="text-left py-2 pr-4 font-semibold">Address</th>
            <th className="text-right py-2 px-2 font-semibold">Received</th>
            <th className="text-right py-2 pl-2 font-semibold">Txns</th>
          </tr>
        </thead>
        <tbody>
          {counterparties.slice(0, 10).map((c, i) => (
            <tr key={i} className="border-b border-slate-100">
              <td className="py-1.5 pr-2 text-slate-400">{i + 1}</td>
              <td className="py-1.5 pr-4 font-mono text-slate-600" title={c.address}>
                {c.label && (
                  <span className="block font-sans font-semibold text-slate-700">{c.label}</span>
                )}
                {c.address.slice(0, 8)}…{c.address.slice(-8)}
              </td>
              <td className="py-1.5 px-2 text-right font-semibold text-slate-800">
                {c.totalReceived} {c.asset}
              </td>
              <td className="py-1.5 pl-2 text-right text-slate-500">{c.txCount}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

const SEVERITY_STYLES: Record<SecurityEvent['severity'], string> = {
  low: 'bg-green-100 text-green-700 border-green-200',
  medium: 'bg-amber-100 text-amber-700 border-amber-200',
  high: 'bg-orange-100 text-orange-700 border-orange-200',
  critical: 'bg-red-100 text-red-700 border-red-200',
};

function SecurityTable({
  events,
  accent,
}: {
  events: SecurityEvent[];
  accent: string;
}) {
  return (
    <section className="mb-6">
      <h3 className="text-xs font-bold uppercase tracking-widest mb-3" style={{ color: accent }}>
        Security Events
      </h3>
      {events.length === 0 ? (
        <p className="text-xs text-slate-400 italic">No security events this period.</p>
      ) : (
        <table className="w-full text-xs border-collapse">
          <thead>
            <tr className="border-b border-slate-200 text-slate-500">
              <th className="text-left py-2 pr-4 font-semibold">Time</th>
              <th className="text-left py-2 pr-4 font-semibold">Severity</th>
              <th className="text-left py-2 font-semibold">Description</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e, i) => (
              <tr key={i} className="border-b border-slate-100">
                <td className="py-1.5 pr-4 font-mono text-slate-500 whitespace-nowrap">
                  {new Date(e.timestamp).toLocaleString()}
                </td>
                <td className="py-1.5 pr-4">
                  <span
                    className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border ${SEVERITY_STYLES[e.severity]}`}
                  >
                    {e.severity}
                  </span>
                </td>
                <td className="py-1.5 text-slate-600">{e.description}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

// ── Main canvas ───────────────────────────────────────────────────────────────

export const ReportPreviewCanvas: React.FC<ReportPreviewCanvasProps> = ({ data }) => {
  const { branding, sections, kpis, assets, counterparties, securityEvents } = data;
  const accent = branding.accentColor || '#7c3aed';

  const headerBorder = useMemo(() => `3px solid ${accent}`, [accent]);

  return (
    <div
      data-testid="report-preview-canvas"
      className="bg-white rounded-xl shadow-2xl overflow-hidden"
      style={{ fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif', color: '#0f172a' }}
    >
      {/* ── Header ── */}
      <header
        className="flex items-center justify-between px-8 py-5"
        style={{ borderBottom: headerBorder }}
      >
        <div className="flex items-center gap-4">
          {branding.logoDataUrl ? (
            <img src={branding.logoDataUrl} alt="logo" className="h-10 object-contain" />
          ) : (
            <span className="text-2xl font-black" style={{ color: accent }}>★</span>
          )}
          <div>
            <div className="text-base font-extrabold text-slate-900">{branding.workspaceName}</div>
            <div className="text-[11px] text-slate-400">
              Executive Treasury Report · {data.periodLabel}
            </div>
          </div>
        </div>
        <div className="text-right text-[10px] text-slate-400">
          <div>Generated</div>
          <div className="font-semibold">{new Date(data.generatedAt).toLocaleString()}</div>
        </div>
      </header>

      {/* ── Sections ── */}
      <div className="px-8 py-6 space-y-2">
        {sections.kpiSummary && <KpiTable kpis={kpis} accent={accent} />}

        {sections.volumeChart && data.volumeChartSvg && (
          <section className="mb-6">
            <h3
              className="text-xs font-bold uppercase tracking-widest mb-3"
              style={{ color: accent }}
            >
              30-Day Volume Chart
            </h3>
            <div
              className="overflow-hidden rounded-lg"
              dangerouslySetInnerHTML={{ __html: data.volumeChartSvg }}
            />
          </section>
        )}

        {sections.assetBreakdown && <AssetBars assets={assets} accent={accent} />}
        {sections.counterpartyLeaderboard && (
          <CounterpartyTable counterparties={counterparties} accent={accent} />
        )}
        {sections.securityEvents && <SecurityTable events={securityEvents} accent={accent} />}
      </div>

      {/* ── Footer ── */}
      <footer className="px-8 py-4 border-t border-slate-100 flex justify-between items-end text-[9px] text-slate-400">
        <span>{branding.footerText}</span>
        <span className="font-mono">Stellar Alerts · Confidential</span>
      </footer>
    </div>
  );
};
