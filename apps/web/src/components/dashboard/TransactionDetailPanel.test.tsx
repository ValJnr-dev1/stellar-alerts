import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TransactionDetailPanel, type InspectedTransaction } from './TransactionDetailPanel';

vi.mock('next/link', () => ({ default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a> }));

const transaction: InspectedTransaction = {
  txHash: 'a'.repeat(64), workspaceId: 'workspace-1', ledger: 123, closeTime: '2026-12-20T10:00:00Z',
  sourceAccount: 'GTRANSACTION', feePayer: 'GFEEPAYER', feeCharged: '200', operationCount: 2,
  operations: [
    { operationIndex: 0, type: 'payment', sourceAccount: 'GOPERATION', from: 'GOPERATION', to: 'GDEST', amount: '2.5', assetCode: 'XLM', assetIssuer: null, rawMetadata: { type: 'payment' } },
    { operationIndex: 1, type: 'future_operation', sourceAccount: null, from: null, to: null, amount: null, assetCode: null, assetIssuer: null, rawMetadata: { custom: 'visible metadata' } },
  ],
  alerts: [{ id: 'rule-1', name: 'Treasury alert', href: '/settings?alertRuleId=rule-1' }],
  payment: { amount: '2.5', asset: 'XLM', assetIssuer: null, fromAddress: 'GOPERATION', toAddress: 'GDEST' },
};

describe('TransactionDetailPanel', () => {
  it('shows an accessible loading state', () => {
    render(<TransactionDetailPanel transaction={null} isLoading error={null} onRetry={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('Loading transaction details')).toBeInTheDocument();
  });

  it('shows a retryable accessible error state', () => {
    const onRetry = vi.fn();
    render(<TransactionDetailPanel transaction={null} isLoading={false} error="Workspace denied" onRetry={onRetry} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Workspace denied');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('renders ordered operations, distinct transaction and fee-payer accounts, unknown metadata, and related alerts', () => {
    render(<TransactionDetailPanel transaction={transaction} isLoading={false} error={null} onRetry={vi.fn()} />);
    expect(screen.getByText('GTRANSACTION')).toBeInTheDocument();
    expect(screen.getByText('GFEEPAYER')).toBeInTheDocument();
    expect(screen.getAllByText('GOPERATION')).toHaveLength(2);
    expect(screen.getByRole('heading', { name: 'future operation' })).toBeInTheDocument();
    expect(screen.getByText(/visible metadata/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Treasury alert' })).toHaveAttribute('href', '/settings?alertRuleId=rule-1');
  });

  it('keeps operation cards accessible when metadata is absent', () => {
    render(<TransactionDetailPanel transaction={{ ...transaction, operations: [{ ...transaction.operations[0], sourceAccount: null, amount: null }] }} isLoading={false} error={null} onRetry={vi.fn()} />);
    expect(screen.getAllByText('Unavailable')).toHaveLength(2);
    expect(screen.getByText('Raw operation metadata')).toBeInTheDocument();
  });
});
