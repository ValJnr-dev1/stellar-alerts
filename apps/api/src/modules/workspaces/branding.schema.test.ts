import { describe, expect, it } from 'vitest';
import { businessBrandingSchema, normalizeBranding } from './branding.schema';

describe('businessBrandingSchema', () => {
  it('accepts a fully populated, valid branding payload', () => {
    const result = businessBrandingSchema.safeParse({
      displayName: 'Acme Payments',
      logoUrl: 'https://cdn.acme.test/logo.png',
      supportEmail: 'support@acme.test',
      taxId: 'VAT-123456',
      receiptFooter: 'Thank you for your business!',
    });
    expect(result.success).toBe(true);
  });

  it('accepts a minimal payload with optional fields omitted', () => {
    const result = businessBrandingSchema.safeParse({ displayName: 'Acme Payments' });
    expect(result.success).toBe(true);
  });

  it('rejects a blank display name', () => {
    const result = businessBrandingSchema.safeParse({ displayName: '   ' });
    expect(result.success).toBe(false);
  });

  it('rejects a display name over the length limit', () => {
    const result = businessBrandingSchema.safeParse({ displayName: 'a'.repeat(121) });
    expect(result.success).toBe(false);
  });

  it('rejects a non-https logo URL', () => {
    const result = businessBrandingSchema.safeParse({
      displayName: 'Acme',
      logoUrl: 'http://cdn.acme.test/logo.png',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a malformed logo URL', () => {
    const result = businessBrandingSchema.safeParse({
      displayName: 'Acme',
      logoUrl: 'not-a-url',
    });
    expect(result.success).toBe(false);
  });

  it('accepts an explicit null logo URL', () => {
    const result = businessBrandingSchema.safeParse({ displayName: 'Acme', logoUrl: null });
    expect(result.success).toBe(true);
  });

  it('rejects an invalid support email', () => {
    const result = businessBrandingSchema.safeParse({
      displayName: 'Acme',
      supportEmail: 'not-an-email',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a receipt footer over the length limit', () => {
    const result = businessBrandingSchema.safeParse({
      displayName: 'Acme',
      receiptFooter: 'a'.repeat(281),
    });
    expect(result.success).toBe(false);
  });

  it('rejects a tax id over the length limit', () => {
    const result = businessBrandingSchema.safeParse({
      displayName: 'Acme',
      taxId: 'a'.repeat(65),
    });
    expect(result.success).toBe(false);
  });
});

describe('normalizeBranding', () => {
  it('fills omitted optional fields with null', () => {
    const normalized = normalizeBranding({ displayName: 'Acme' });
    expect(normalized).toEqual({
      displayName: 'Acme',
      logoUrl: null,
      supportEmail: null,
      taxId: null,
      receiptFooter: null,
    });
  });

  it('preserves provided optional fields', () => {
    const normalized = normalizeBranding({
      displayName: 'Acme',
      logoUrl: 'https://cdn.acme.test/logo.png',
      supportEmail: 'support@acme.test',
      taxId: 'VAT-1',
      receiptFooter: 'Thanks!',
    });
    expect(normalized.logoUrl).toBe('https://cdn.acme.test/logo.png');
    expect(normalized.supportEmail).toBe('support@acme.test');
    expect(normalized.taxId).toBe('VAT-1');
    expect(normalized.receiptFooter).toBe('Thanks!');
  });
});
