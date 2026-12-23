import { z } from 'zod';

const MAX_DISPLAY_NAME_LENGTH = 120;
const MAX_TAX_ID_LENGTH = 64;
const MAX_FOOTER_LENGTH = 280;

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

export const businessBrandingSchema = z.object({
  displayName: z.string().trim().min(1).max(MAX_DISPLAY_NAME_LENGTH),
  logoUrl: z
    .string()
    .trim()
    .url()
    .refine(isHttpsUrl, { message: 'logoUrl must use https' })
    .nullable()
    .optional(),
  supportEmail: z.string().trim().email().nullable().optional(),
  taxId: z.string().trim().max(MAX_TAX_ID_LENGTH).nullable().optional(),
  receiptFooter: z.string().trim().max(MAX_FOOTER_LENGTH).nullable().optional(),
});

export type BusinessBrandingInput = z.infer<typeof businessBrandingSchema>;

export interface WorkspaceBranding {
  [key: string]: string | null;
  displayName: string;
  logoUrl: string | null;
  supportEmail: string | null;
  taxId: string | null;
  receiptFooter: string | null;
}

export function normalizeBranding(input: BusinessBrandingInput): WorkspaceBranding {
  return {
    displayName: input.displayName,
    logoUrl: input.logoUrl ?? null,
    supportEmail: input.supportEmail ?? null,
    taxId: input.taxId ?? null,
    receiptFooter: input.receiptFooter ?? null,
  };
}
