import { describe, it, expect } from 'vitest';
import { classifyMemo, extractInvoiceRef, categorizeMemo, isMissingMemo } from './memo-classifier';

describe('extractInvoiceRef', () => {
  it('extracts "INV #1042" as INV-1042', () => {
    expect(extractInvoiceRef('INV #1042')).toBe('INV-1042');
  });

  it('extracts "INV-104" as INV-104', () => {
    expect(extractInvoiceRef('Payment for INV-104')).toBe('INV-104');
  });

  it('extracts "Invoice #88" as INV-88', () => {
    expect(extractInvoiceRef('Invoice #88 paid')).toBe('INV-88');
  });

  it('extracts "Invoice 88" (no hash) as INV-88', () => {
    expect(extractInvoiceRef('Invoice 88')).toBe('INV-88');
  });

  it('is case-insensitive', () => {
    expect(extractInvoiceRef('inv#55')).toBe('INV-55');
    expect(extractInvoiceRef('invoice#66')).toBe('INV-66');
  });

  it('returns null for a memo with no invoice reference', () => {
    expect(extractInvoiceRef('thanks for the coffee')).toBeNull();
  });

  it('returns null for null, undefined, and empty/whitespace memos', () => {
    expect(extractInvoiceRef(null)).toBeNull();
    expect(extractInvoiceRef(undefined)).toBeNull();
    expect(extractInvoiceRef('')).toBeNull();
    expect(extractInvoiceRef('   ')).toBeNull();
  });

  it('handles UTF-8 content around the reference without breaking the match', () => {
    expect(extractInvoiceRef('договір INV #777 оплата ✅')).toBe('INV-777');
  });

  it('does not match an unrelated number with no INV/Invoice token', () => {
    expect(extractInvoiceRef('order 1042')).toBeNull();
  });
});

describe('categorizeMemo', () => {
  it('categorizes a retainer memo', () => {
    expect(categorizeMemo('March retainer payment')).toBe('Retainer');
  });

  it('categorizes a milestone memo', () => {
    expect(categorizeMemo('Milestone 2 complete')).toBe('Milestone');
  });

  it('is case-insensitive for keywords', () => {
    expect(categorizeMemo('RETAINER fee')).toBe('Retainer');
    expect(categorizeMemo('MILESTONE delivery')).toBe('Milestone');
  });

  it('categorizes a memo with neither keyword as Untagged, even with an invoice ref', () => {
    expect(categorizeMemo('INV #1042')).toBe('Untagged');
  });

  it('categorizes null/undefined/empty memos as Untagged', () => {
    expect(categorizeMemo(null)).toBe('Untagged');
    expect(categorizeMemo(undefined)).toBe('Untagged');
    expect(categorizeMemo('')).toBe('Untagged');
  });
});

describe('classifyMemo', () => {
  it('combines the invoice reference and category independently', () => {
    expect(classifyMemo('Retainer - INV #1042')).toEqual({ invoiceRef: 'INV-1042', category: 'Retainer' });
    expect(classifyMemo('Milestone 2, Invoice #88')).toEqual({ invoiceRef: 'INV-88', category: 'Milestone' });
    expect(classifyMemo('thanks!')).toEqual({ invoiceRef: null, category: 'Untagged' });
  });
});

describe('isMissingMemo', () => {
  it('is true for null, undefined, empty, and whitespace-only memos', () => {
    expect(isMissingMemo(null)).toBe(true);
    expect(isMissingMemo(undefined)).toBe(true);
    expect(isMissingMemo('')).toBe(true);
    expect(isMissingMemo('   ')).toBe(true);
  });

  it('is false for any non-blank memo', () => {
    expect(isMissingMemo('hi')).toBe(false);
    expect(isMissingMemo('INV #1')).toBe(false);
  });
});
