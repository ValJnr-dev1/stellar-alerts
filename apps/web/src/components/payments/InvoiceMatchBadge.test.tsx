import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { InvoiceMatchBadge } from './InvoiceMatchBadge';

describe('InvoiceMatchBadge', () => {
  it('renders the Missing Memo state for a blank memo', () => {
    render(<InvoiceMatchBadge memo="" />);
    expect(screen.getByTestId('invoice-match-badge')).toHaveAttribute('data-invoice-state', 'missing');
    expect(screen.getByText('Missing Memo')).toBeInTheDocument();
  });

  it('renders the Missing Memo state for a null memo', () => {
    render(<InvoiceMatchBadge memo={null} />);
    expect(screen.getByTestId('invoice-match-badge')).toHaveAttribute('data-invoice-state', 'missing');
  });

  it('renders an invoice reference pill and category pill when both are present', () => {
    render(<InvoiceMatchBadge memo="Retainer - INV #1042" />);
    expect(screen.getByTestId('invoice-match-badge')).toHaveAttribute('data-invoice-state', 'tagged');
    expect(screen.getByTestId('invoice-ref-pill')).toHaveTextContent('INV-1042');
    expect(screen.getByTestId('invoice-category-pill')).toHaveTextContent('Retainer');
  });

  it('renders only the category pill when no invoice reference is found', () => {
    render(<InvoiceMatchBadge memo="milestone delivery, no invoice number" />);
    expect(screen.queryByTestId('invoice-ref-pill')).not.toBeInTheDocument();
    expect(screen.getByTestId('invoice-category-pill')).toHaveTextContent('Milestone');
  });

  it('renders Untagged for a non-blank memo with no recognizable keyword or reference', () => {
    render(<InvoiceMatchBadge memo="thanks!" />);
    expect(screen.getByTestId('invoice-category-pill')).toHaveTextContent('Untagged');
    expect(screen.queryByTestId('invoice-ref-pill')).not.toBeInTheDocument();
  });
});
