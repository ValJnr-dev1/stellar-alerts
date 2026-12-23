/**
 * pdf-report-export.ts
 *
 * Deterministic print/PDF export for the Executive Report Builder.
 *
 * Strategy: inject a hidden, fully-styled `<div id="executive-report-print">`
 * into the DOM and trigger `window.print()`. A `@media print` stylesheet
 * (injected once per page load) hides everything except that div.
 *
 * This keeps the implementation dependency-free (no jsPDF, no Puppeteer)
 * and renders all SVG charts crisply because the browser's print engine
 * handles vector content natively.
 *
 * For PNG export we use the Canvas API via an off-screen `<canvas>` and
 * the `drawImage` trick to rasterise the report at a user-specified DPI.
 */

export interface ReportBranding {
  /** Data-URL of the workspace logo (PNG/SVG). Empty string to skip. */
  logoDataUrl: string;
  /** CSS colour for accent lines and headings, e.g. "#7c3aed". */
  accentColor: string;
  /** Text shown in the document footer on every page. */
  footerText: string;
  /** Organisation/workspace name shown in the header. */
  workspaceName: string;
}

export interface KpiRow {
  label: string;
  value: string;
  change?: string; // e.g. "+12%" — optional trend indicator
}

export interface CounterpartyRow {
  address: string;
  label?: string;
  totalReceived: string;
  asset: string;
  txCount: number;
}

export interface SecurityEvent {
  timestamp: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  description: string;
}

export interface AssetBreakdownItem {
  asset: string;
  amount: string;
  percentage: number; // 0–100
}

export interface ReportSections {
  kpiSummary: boolean;
  assetBreakdown: boolean;
  counterpartyLeaderboard: boolean;
  securityEvents: boolean;
  volumeChart: boolean;
}

export interface ExecutiveReportData {
  branding: ReportBranding;
  sections: ReportSections;
  periodLabel: string; // e.g. "Week of 2026-07-14"
  generatedAt: string; // ISO string
  kpis: KpiRow[];
  assets: AssetBreakdownItem[];
  counterparties: CounterpartyRow[];
  securityEvents: SecurityEvent[];
  /** Serialised SVG markup for the volume chart (passed from VolumeChart). */
  volumeChartSvg: string;
  /** SHA-256 checksum of the report payload for the footer verification stamp. */
  checksum?: string;
}

// ── Checksum ────────────────────────────────────────────────────────────────

/**
 * Computes a deterministic SHA-256 hex digest of the report's data payload
 * (excluding the branding logo blob) for the transaction verification footer.
 */
export async function computeReportChecksum(data: ExecutiveReportData): Promise<string> {
  const payload = JSON.stringify({
    periodLabel: data.periodLabel,
    generatedAt: data.generatedAt,
    kpis: data.kpis,
    assets: data.assets,
    counterparties: data.counterparties,
    securityEvents: data.securityEvents,
  });
  const encoded = new TextEncoder().encode(payload);
  const hashBuffer = await crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// ── HTML builder ─────────────────────────────────────────────────────────────

function severityBadge(severity: SecurityEvent['severity']): string {
  const colors: Record<SecurityEvent['severity'], string> = {
    low: '#22c55e',
    medium: '#f59e0b',
    high: '#f97316',
    critical: '#ef4444',
  };
  return `<span style="display:inline-block;padding:2px 8px;border-radius:9999px;background:${colors[severity]}22;color:${colors[severity]};font-size:10px;font-weight:700;text-transform:uppercase;border:1px solid ${colors[severity]}44;">${severity}</span>`;
}

function assetBar(item: AssetBreakdownItem, accentColor: string): string {
  return `
    <div style="margin-bottom:10px;">
      <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">
        <span style="font-weight:600;">${item.asset}</span>
        <span style="color:#64748b;">${item.amount} · ${item.percentage.toFixed(1)}%</span>
      </div>
      <div style="height:6px;background:#e2e8f0;border-radius:3px;overflow:hidden;">
        <div style="height:100%;width:${item.percentage.toFixed(1)}%;background:${accentColor};border-radius:3px;"></div>
      </div>
    </div>`;
}

export function buildReportHtml(data: ExecutiveReportData): string {
  const { branding, sections, kpis, assets, counterparties, securityEvents } = data;
  const accent = branding.accentColor || '#7c3aed';

  const logoHtml = branding.logoDataUrl
    ? `<img src="${branding.logoDataUrl}" alt="logo" style="height:48px;object-fit:contain;" />`
    : `<span style="font-size:22px;font-weight:800;color:${accent};">★</span>`;

  const kpiSection = sections.kpiSummary
    ? `<section style="margin-bottom:28px;">
        <h2 style="font-size:14px;font-weight:700;color:${accent};border-bottom:2px solid ${accent};padding-bottom:6px;margin-bottom:16px;text-transform:uppercase;letter-spacing:.05em;">KPI Summary</h2>
        <table style="width:100%;border-collapse:collapse;font-size:12px;">
          <thead>
            <tr style="background:#f8fafc;">
              <th style="text-align:left;padding:8px 10px;font-weight:600;color:#475569;">Metric</th>
              <th style="text-align:right;padding:8px 10px;font-weight:600;color:#475569;">Value</th>
              <th style="text-align:right;padding:8px 10px;font-weight:600;color:#475569;">Change</th>
            </tr>
          </thead>
          <tbody>
            ${kpis
              .map(
                (k, i) => `
              <tr style="background:${i % 2 === 0 ? '#fff' : '#f8fafc'};">
                <td style="padding:8px 10px;color:#334155;">${k.label}</td>
                <td style="padding:8px 10px;text-align:right;font-weight:600;color:#0f172a;">${k.value}</td>
                <td style="padding:8px 10px;text-align:right;color:${k.change?.startsWith('+') ? '#16a34a' : '#dc2626'};">${k.change ?? '—'}</td>
              </tr>`,
              )
              .join('')}
          </tbody>
        </table>
      </section>`
    : '';

  const assetSection = sections.assetBreakdown
    ? `<section style="margin-bottom:28px;">
        <h2 style="font-size:14px;font-weight:700;color:${accent};border-bottom:2px solid ${accent};padding-bottom:6px;margin-bottom:16px;text-transform:uppercase;letter-spacing:.05em;">Asset Breakdown</h2>
        ${assets.map((a) => assetBar(a, accent)).join('')}
      </section>`
    : '';

  const counterpartySection = sections.counterpartyLeaderboard
    ? `<section style="margin-bottom:28px;">
        <h2 style="font-size:14px;font-weight:700;color:${accent};border-bottom:2px solid ${accent};padding-bottom:6px;margin-bottom:16px;text-transform:uppercase;letter-spacing:.05em;">Top Counterparties</h2>
        <table style="width:100%;border-collapse:collapse;font-size:11px;">
          <thead>
            <tr style="background:#f8fafc;">
              <th style="text-align:left;padding:7px 10px;font-weight:600;color:#475569;">#</th>
              <th style="text-align:left;padding:7px 10px;font-weight:600;color:#475569;">Address / Label</th>
              <th style="text-align:right;padding:7px 10px;font-weight:600;color:#475569;">Received</th>
              <th style="text-align:right;padding:7px 10px;font-weight:600;color:#475569;">Txns</th>
            </tr>
          </thead>
          <tbody>
            ${counterparties
              .slice(0, 10)
              .map(
                (c, i) => `
              <tr style="background:${i % 2 === 0 ? '#fff' : '#f8fafc'};">
                <td style="padding:7px 10px;color:#94a3b8;">${i + 1}</td>
                <td style="padding:7px 10px;font-family:monospace;color:#334155;" title="${c.address}">
                  ${c.label ? `<span style="font-weight:600;">${c.label}</span><br/>` : ''}
                  ${c.address.slice(0, 8)}…${c.address.slice(-8)}
                </td>
                <td style="padding:7px 10px;text-align:right;font-weight:600;color:#0f172a;">${c.totalReceived} ${c.asset}</td>
                <td style="padding:7px 10px;text-align:right;color:#64748b;">${c.txCount}</td>
              </tr>`,
              )
              .join('')}
          </tbody>
        </table>
      </section>`
    : '';

  const securitySection = sections.securityEvents
    ? `<section style="margin-bottom:28px;">
        <h2 style="font-size:14px;font-weight:700;color:${accent};border-bottom:2px solid ${accent};padding-bottom:6px;margin-bottom:16px;text-transform:uppercase;letter-spacing:.05em;">Security Events</h2>
        ${
          securityEvents.length === 0
            ? `<p style="font-size:12px;color:#94a3b8;font-style:italic;">No security events recorded this period.</p>`
            : `<table style="width:100%;border-collapse:collapse;font-size:11px;">
            <thead>
              <tr style="background:#f8fafc;">
                <th style="text-align:left;padding:7px 10px;font-weight:600;color:#475569;">Time</th>
                <th style="text-align:left;padding:7px 10px;font-weight:600;color:#475569;">Severity</th>
                <th style="text-align:left;padding:7px 10px;font-weight:600;color:#475569;">Description</th>
              </tr>
            </thead>
            <tbody>
              ${securityEvents
                .map(
                  (e, i) => `
                <tr style="background:${i % 2 === 0 ? '#fff' : '#f8fafc'};">
                  <td style="padding:7px 10px;font-family:monospace;color:#64748b;white-space:nowrap;">${new Date(e.timestamp).toLocaleString()}</td>
                  <td style="padding:7px 10px;">${severityBadge(e.severity)}</td>
                  <td style="padding:7px 10px;color:#334155;">${e.description}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>`
        }
      </section>`
    : '';

  const chartSection =
    sections.volumeChart && data.volumeChartSvg
      ? `<section style="margin-bottom:28px;">
          <h2 style="font-size:14px;font-weight:700;color:${accent};border-bottom:2px solid ${accent};padding-bottom:6px;margin-bottom:16px;text-transform:uppercase;letter-spacing:.05em;">30-Day Volume Chart</h2>
          <div style="max-width:100%;overflow:hidden;">${data.volumeChartSvg}</div>
        </section>`
      : '';

  const checksum = data.checksum ?? '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<title>${branding.workspaceName} — Executive Report — ${data.periodLabel}</title>
<style>
  @page { size: A4; margin: 18mm 16mm; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #0f172a; background: #fff; font-size: 13px; line-height: 1.5; }
  section { page-break-inside: avoid; }
  table { width: 100%; }
  @media print {
    .no-print { display: none !important; }
    body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  }
</style>
</head>
<body>
  <!-- HEADER -->
  <header style="display:flex;align-items:center;justify-content:space-between;padding-bottom:16px;border-bottom:3px solid ${accent};margin-bottom:24px;">
    <div style="display:flex;align-items:center;gap:14px;">
      ${logoHtml}
      <div>
        <div style="font-size:18px;font-weight:800;color:#0f172a;">${branding.workspaceName}</div>
        <div style="font-size:11px;color:#64748b;">Executive Treasury Report · ${data.periodLabel}</div>
      </div>
    </div>
    <div style="text-align:right;font-size:10px;color:#94a3b8;">
      <div>Generated</div>
      <div style="font-weight:600;">${new Date(data.generatedAt).toLocaleString()}</div>
    </div>
  </header>

  <!-- BODY SECTIONS -->
  ${kpiSection}
  ${chartSection}
  ${assetSection}
  ${counterpartySection}
  ${securitySection}

  <!-- FOOTER -->
  <footer style="margin-top:32px;padding-top:12px;border-top:1px solid #e2e8f0;display:flex;justify-content:space-between;align-items:flex-end;font-size:9px;color:#94a3b8;">
    <div>${branding.footerText}</div>
    ${checksum ? `<div style="font-family:monospace;">Checksum: ${checksum.slice(0, 16)}…</div>` : ''}
  </footer>
</body>
</html>`;
}

// ── Print / PDF export ───────────────────────────────────────────────────────

const PRINT_STYLE_ID = 'exec-report-print-style';

function ensurePrintStyle(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(PRINT_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = PRINT_STYLE_ID;
  style.textContent = `
    @media print {
      body > *:not(#executive-report-print) { display: none !important; }
      #executive-report-print { display: block !important; position: static !important; }
    }
    #executive-report-print { display: none; }
  `;
  document.head.appendChild(style);
}

/**
 * Injects the report HTML into a hidden `<div>` and triggers the browser's
 * native print dialog, which lets the user save to PDF.
 */
export async function exportReportAsPdf(data: ExecutiveReportData): Promise<void> {
  if (typeof window === 'undefined') throw new Error('exportReportAsPdf requires a browser');

  ensurePrintStyle();

  const checksum = await computeReportChecksum(data);
  const html = buildReportHtml({ ...data, checksum });

  let container = document.getElementById('executive-report-print');
  if (!container) {
    container = document.createElement('div');
    container.id = 'executive-report-print';
    document.body.appendChild(container);
  }
  container.innerHTML = html;

  // Small delay so the DOM settles before the print dialog opens.
  await new Promise<void>((resolve) => setTimeout(resolve, 80));
  window.print();
}

/**
 * Rasterises the report at `dpi` (default 150) and triggers a PNG download.
 * Uses a hidden `<iframe>` to render the HTML, then `html2canvas`-style
 * SVG serialisation via a Blob URL to avoid cross-origin restrictions.
 */
export async function exportReportAsPng(
  data: ExecutiveReportData,
  dpi: number = 150,
): Promise<void> {
  if (typeof window === 'undefined') throw new Error('exportReportAsPng requires a browser');

  const checksum = await computeReportChecksum(data);
  const html = buildReportHtml({ ...data, checksum });

  // A4 at given DPI: 210mm × 297mm
  const mmToPx = (mm: number) => Math.round((mm / 25.4) * dpi);
  const W = mmToPx(210);
  const H = mmToPx(297);

  const blob = new Blob([html], { type: 'text/html' });
  const url = URL.createObjectURL(blob);

  const iframe = document.createElement('iframe');
  iframe.style.cssText = `position:fixed;left:-9999px;top:-9999px;width:${W}px;height:${H}px;border:0;visibility:hidden;`;
  document.body.appendChild(iframe);

  await new Promise<void>((resolve) => {
    iframe.onload = () => resolve();
    iframe.src = url;
  });

  // Serialise the iframe's rendered SVG elements into a canvas via foreignObject.
  const svgNs = 'http://www.w3.org/2000/svg';
  const svgEl = document.createElementNS(svgNs, 'svg');
  svgEl.setAttribute('xmlns', svgNs);
  svgEl.setAttribute('width', String(W));
  svgEl.setAttribute('height', String(H));

  const fo = document.createElementNS(svgNs, 'foreignObject');
  fo.setAttribute('width', String(W));
  fo.setAttribute('height', String(H));
  fo.appendChild(iframe.contentDocument!.documentElement.cloneNode(true));
  svgEl.appendChild(fo);

  const svgBlob = new Blob([new XMLSerializer().serializeToString(svgEl)], { type: 'image/svg+xml' });
  const svgUrl = URL.createObjectURL(svgBlob);

  const img = new Image();
  img.width = W;
  img.height = H;

  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = reject;
    img.src = svgUrl;
  });

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);
  ctx.drawImage(img, 0, 0);

  canvas.toBlob((pngBlob) => {
    if (!pngBlob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(pngBlob);
    a.download = `executive-report-${data.periodLabel.replace(/\s+/g, '-')}.png`;
    a.click();
    URL.revokeObjectURL(a.href);
  }, 'image/png');

  // Clean up.
  document.body.removeChild(iframe);
  URL.revokeObjectURL(url);
  URL.revokeObjectURL(svgUrl);
}
