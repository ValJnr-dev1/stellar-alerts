import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { ExecutiveReportBuilder } from '../ExecutiveReportBuilder';
import type { PaymentDTO, WalletDTO } from '@stellar-alerts/shared';

// ── Mocks ──────────────────────────────────────────────────────────────────

vi.mock('../../../utils/pdf-report-export', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/pdf-report-export')>();
  return {
    ...actual,
    exportReportAsPdf: vi.fn().mockResolvedValue(undefined),
    exportReportAsPng: vi.fn().mockResolvedValue(undefined),
  };
});

// ── Fixtures ───────────────────────────────────────────────────────────────

const MOCK_PAYMENTS: PaymentDTO[] = [
  {
    id: 'pay-1',
    walletId: 'wlt-1',
    txHash: 'abc123',
    fromAddress: 'GSENDER1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    amount: 500,
    asset: 'XLM',
    receivedAt: new Date().toISOString(),
  },
  {
    id: 'pay-2',
    walletId: 'wlt-1',
    txHash: 'def456',
    fromAddress: 'GSENDER2BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    amount: 200,
    asset: 'USDC',
    receivedAt: new Date().toISOString(),
  },
];

const MOCK_WALLETS: WalletDTO[] = [
  {
    id: 'wlt-1',
    userId: 'usr-1',
    publicKey: 'GABC123AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    label: 'Treasury',
    createdAt: new Date().toISOString(),
  },
];

// ── Tests ──────────────────────────────────────────────────────────────────

describe('ExecutiveReportBuilder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the builder panel and preview canvas', () => {
    render(<ExecutiveReportBuilder payments={MOCK_PAYMENTS} wallets={MOCK_WALLETS} />);
    expect(screen.getByTestId('executive-report-builder')).toBeInTheDocument();
    expect(screen.getByTestId('report-preview-canvas')).toBeInTheDocument();
  });

  it('renders section toggle switches for all 5 report sections', () => {
    render(<ExecutiveReportBuilder />);
    const sections = ['kpiSummary', 'assetBreakdown', 'counterpartyLeaderboard', 'securityEvents', 'volumeChart'];
    sections.forEach((key) => {
      expect(screen.getByTestId(`toggle-${key}`)).toBeInTheDocument();
    });
  });

  it('toggling a section hides it from the preview', () => {
    render(<ExecutiveReportBuilder payments={MOCK_PAYMENTS} />);
    // KPI Summary is on by default — toggling it off should remove its heading
    const toggle = screen.getByTestId('toggle-kpiSummary');
    fireEvent.click(toggle);
    // After toggle the KPI Summary heading should not appear in preview
    expect(screen.queryByText(/KPI Summary/i)).not.toBeInTheDocument();
  });

  it('renders wallet filter when wallets are provided', () => {
    render(<ExecutiveReportBuilder wallets={MOCK_WALLETS} />);
    expect(screen.getByTestId('wallet-filter')).toBeInTheDocument();
  });

  it('does not render wallet filter when no wallets are provided', () => {
    render(<ExecutiveReportBuilder wallets={[]} />);
    expect(screen.queryByTestId('wallet-filter')).not.toBeInTheDocument();
  });

  it('renders date range inputs', () => {
    render(<ExecutiveReportBuilder />);
    expect(screen.getByTestId('date-start')).toBeInTheDocument();
    expect(screen.getByTestId('date-end')).toBeInTheDocument();
  });

  it('renders branding inputs', () => {
    render(<ExecutiveReportBuilder />);
    expect(screen.getByTestId('branding-workspace-name')).toBeInTheDocument();
    expect(screen.getByTestId('branding-accent-color')).toBeInTheDocument();
    expect(screen.getByTestId('branding-footer-text')).toBeInTheDocument();
  });

  it('renders export PDF and PNG buttons', () => {
    render(<ExecutiveReportBuilder />);
    expect(screen.getByTestId('export-pdf-btn')).toBeInTheDocument();
    expect(screen.getByTestId('export-png-btn')).toBeInTheDocument();
  });

  it('calls exportReportAsPdf when Export PDF is clicked', async () => {
    const { exportReportAsPdf } = await import('../../../utils/pdf-report-export');
    render(<ExecutiveReportBuilder payments={MOCK_PAYMENTS} />);
    fireEvent.click(screen.getByTestId('export-pdf-btn'));
    // Allow async handler to settle
    await new Promise((r) => setTimeout(r, 50));
    expect(exportReportAsPdf).toHaveBeenCalledOnce();
  });

  it('calls exportReportAsPng when Export PNG is clicked', async () => {
    const { exportReportAsPng } = await import('../../../utils/pdf-report-export');
    render(<ExecutiveReportBuilder payments={MOCK_PAYMENTS} />);
    fireEvent.click(screen.getByTestId('export-png-btn'));
    await new Promise((r) => setTimeout(r, 50));
    expect(exportReportAsPng).toHaveBeenCalledOnce();
  });

  it('updating workspace name reflects in the preview canvas header', () => {
    render(<ExecutiveReportBuilder />);
    const nameInput = screen.getByTestId('branding-workspace-name') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: 'Acme DAO' } });
    expect(screen.getAllByText('Acme DAO').length).toBeGreaterThan(0);
  });

  it('shows payment count in the preview area', () => {
    render(<ExecutiveReportBuilder payments={MOCK_PAYMENTS} />);
    expect(screen.getByText(/2 payment/i)).toBeInTheDocument();
  });
});

// ── KPI aggregation unit tests ─────────────────────────────────────────────

describe('KPI aggregation (deriveKpis via snapshot)', () => {
  it('shows KPI section with Total Inflow when kpiSummary is on', () => {
    render(<ExecutiveReportBuilder payments={MOCK_PAYMENTS} />);
    expect(screen.getByText(/Total Inflow/i)).toBeInTheDocument();
  });

  it('shows asset breakdown section heading', () => {
    render(<ExecutiveReportBuilder payments={MOCK_PAYMENTS} />);
    expect(screen.getAllByText(/Asset Breakdown/i).length).toBeGreaterThan(0);
  });
});
