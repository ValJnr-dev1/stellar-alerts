import { describe, it, expect } from 'vitest';
import {
  buildReportHtml,
  computeReportChecksum,
  type ExecutiveReportData,
  type ReportBranding,
  type ReportSections,
} from '../pdf-report-export';

// ── Fixtures ───────────────────────────────────────────────────────────────

const BRANDING: ReportBranding = {
  logoDataUrl: '',
  accentColor: '#7c3aed',
  footerText: 'Confidential — Acme DAO',
  workspaceName: 'Acme DAO',
};

const ALL_SECTIONS: ReportSections = {
  kpiSummary: true,
  assetBreakdown: true,
  counterpartyLeaderboard: true,
  securityEvents: true,
  volumeChart: true,
};

const BASE_DATA: ExecutiveReportData = {
  branding: BRANDING,
  sections: ALL_SECTIONS,
  periodLabel: 'Week of 2026-07-14',
  generatedAt: '2026-07-21T09:00:00.000Z',
  kpis: [
    { label: 'Total Inflow', value: '10,000 XLM', change: '+12%' },
    { label: 'Transaction Count', value: '42', change: undefined },
  ],
  assets: [
    { asset: 'XLM', amount: '8,000', percentage: 80 },
    { asset: 'USDC', amount: '2,000', percentage: 20 },
  ],
  counterparties: [
    {
      address: 'GSENDER1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      label: 'Alice',
      totalReceived: '5,000',
      asset: 'XLM',
      txCount: 10,
    },
  ],
  securityEvents: [
    {
      timestamp: '2026-07-15T10:00:00Z',
      severity: 'high',
      description: 'Unauthorized API access attempt detected',
    },
  ],
  volumeChartSvg: '<svg><rect width="100" height="50"/></svg>',
};

// ── buildReportHtml ────────────────────────────────────────────────────────

describe('buildReportHtml()', () => {
  it('produces a valid HTML string', () => {
    const html = buildReportHtml(BASE_DATA);
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<html');
  });

  it('includes workspace name in header', () => {
    const html = buildReportHtml(BASE_DATA);
    expect(html).toContain('Acme DAO');
  });

  it('includes period label', () => {
    const html = buildReportHtml(BASE_DATA);
    expect(html).toContain('Week of 2026-07-14');
  });

  it('includes KPI rows when kpiSummary is enabled', () => {
    const html = buildReportHtml(BASE_DATA);
    expect(html).toContain('Total Inflow');
    expect(html).toContain('+12%');
  });

  it('omits KPI section when kpiSummary is disabled', () => {
    const html = buildReportHtml({ ...BASE_DATA, sections: { ...ALL_SECTIONS, kpiSummary: false } });
    expect(html).not.toContain('Total Inflow');
  });

  it('includes asset breakdown bars when enabled', () => {
    const html = buildReportHtml(BASE_DATA);
    expect(html).toContain('XLM');
    expect(html).toContain('80.0%');
  });

  it('includes counterparty table when enabled', () => {
    const html = buildReportHtml(BASE_DATA);
    expect(html).toContain('Alice');
    expect(html).toContain('GSENDER1');
  });

  it('limits counterparty table to 10 rows', () => {
    const many = Array.from({ length: 15 }, (_, i) => ({
      address: `GSENDER${i}${'A'.repeat(50)}`.slice(0, 56),
      totalReceived: '100',
      asset: 'XLM',
      txCount: 1,
    }));
    const html = buildReportHtml({ ...BASE_DATA, counterparties: many });
    // Count table rows — only 10 should appear
    const matches = html.match(/font-family:monospace/g) ?? [];
    expect(matches.length).toBeLessThanOrEqual(10);
  });

  it('includes security event with severity badge', () => {
    const html = buildReportHtml(BASE_DATA);
    expect(html).toContain('high');
    expect(html).toContain('Unauthorized API access attempt');
  });

  it('shows "No security events" message when list is empty', () => {
    const html = buildReportHtml({ ...BASE_DATA, securityEvents: [] });
    expect(html).toContain('No security events recorded this period');
  });

  it('includes volume chart SVG when enabled and present', () => {
    const html = buildReportHtml(BASE_DATA);
    expect(html).toContain('<svg>');
  });

  it('omits volume chart section when disabled', () => {
    const html = buildReportHtml({ ...BASE_DATA, sections: { ...ALL_SECTIONS, volumeChart: false } });
    // The chart SVG should not appear in an omitted section
    expect(html).not.toContain('30-Day Volume Chart');
  });

  it('applies accent color to section headings', () => {
    const html = buildReportHtml(BASE_DATA);
    expect(html).toContain('#7c3aed');
  });

  it('includes footer text', () => {
    const html = buildReportHtml(BASE_DATA);
    expect(html).toContain('Confidential — Acme DAO');
  });

  it('shows truncated checksum when provided', () => {
    const html = buildReportHtml({ ...BASE_DATA, checksum: 'a'.repeat(64) });
    expect(html).toContain('Checksum:');
  });

  it('includes logo img tag when logoDataUrl is provided', () => {
    const html = buildReportHtml({
      ...BASE_DATA,
      branding: { ...BRANDING, logoDataUrl: 'data:image/png;base64,abc123' },
    });
    expect(html).toContain('<img');
    expect(html).toContain('data:image/png;base64,abc123');
  });

  it('shows star fallback when no logoDataUrl', () => {
    const html = buildReportHtml({ ...BASE_DATA, branding: { ...BRANDING, logoDataUrl: '' } });
    expect(html).toContain('★');
  });
});

// ── computeReportChecksum ──────────────────────────────────────────────────

describe('computeReportChecksum()', () => {
  it('returns a 64-character hex string', async () => {
    const checksum = await computeReportChecksum(BASE_DATA);
    expect(checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic for identical data', async () => {
    const c1 = await computeReportChecksum(BASE_DATA);
    const c2 = await computeReportChecksum(BASE_DATA);
    expect(c1).toBe(c2);
  });

  it('changes when KPI data changes', async () => {
    const modified = { ...BASE_DATA, kpis: [{ label: 'Different', value: '999', change: undefined }] };
    const c1 = await computeReportChecksum(BASE_DATA);
    const c2 = await computeReportChecksum(modified);
    expect(c1).not.toBe(c2);
  });

  it('is not affected by branding logo changes (privacy)', async () => {
    const withLogo = { ...BASE_DATA, branding: { ...BRANDING, logoDataUrl: 'data:image/png;base64,BIG_BLOB' } };
    const c1 = await computeReportChecksum(BASE_DATA);
    const c2 = await computeReportChecksum(withLogo);
    // checksum excludes logoDataUrl — same data, same checksum
    expect(c1).toBe(c2);
  });
});
