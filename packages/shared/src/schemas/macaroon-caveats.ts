import { z } from 'zod';

export const MacaroonOpsSchema = z.enum(['read', 'write']);
export type MacaroonOps = z.infer<typeof MacaroonOpsSchema>;

export const MacaroonCaveatSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('workspace_id'), value: z.string().min(1) }),
  z.object({ type: z.literal('experiences'), value: z.array(z.string().min(1)).min(1) }),
  z.object({ type: z.literal('ops'), value: MacaroonOpsSchema }),
  z.object({ type: z.literal('expires'), value: z.number().int().positive() }),
  z.object({ type: z.literal('wallet_id'), value: z.array(z.string().min(1)).min(1) }),
]);

export type MacaroonCaveat = z.infer<typeof MacaroonCaveatSchema>;

/**
 * Serialize a structured caveat into canonical `key = value` string form.
 */
export function serializeCaveat(caveat: MacaroonCaveat): string {
  switch (caveat.type) {
    case 'workspace_id':
      return `workspace_id = ${caveat.value}`;
    case 'ops':
      return `ops = ${caveat.value}`;
    case 'expires':
      return `expires < ${caveat.value}`;
    case 'experiences':
      return `experiences in [${caveat.value.join(',')}]`;
    case 'wallet_id':
      return `wallet_id in [${caveat.value.join(',')}]`;
  }
}

/**
 * Parse a canonical caveat string back into a typed MacaroonCaveat.
 */
export function parseCaveat(raw: string): MacaroonCaveat {
  const trimmed = raw.trim();

  if (trimmed.startsWith('workspace_id = ')) {
    return MacaroonCaveatSchema.parse({
      type: 'workspace_id',
      value: trimmed.slice('workspace_id = '.length).trim(),
    });
  }
  if (trimmed.startsWith('ops = ')) {
    return MacaroonCaveatSchema.parse({
      type: 'ops',
      value: trimmed.slice('ops = '.length).trim(),
    });
  }
  if (trimmed.startsWith('expires < ')) {
    const ts = Number(trimmed.slice('expires < '.length).trim());
    return MacaroonCaveatSchema.parse({ type: 'expires', value: ts });
  }
  if (trimmed.startsWith('experiences in [') && trimmed.endsWith(']')) {
    const list = trimmed
      .slice('experiences in ['.length, -1)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return MacaroonCaveatSchema.parse({ type: 'experiences', value: list });
  }
  if (trimmed.startsWith('wallet_id in [') && trimmed.endsWith(']')) {
    const list = trimmed
      .slice('wallet_id in ['.length, -1)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return MacaroonCaveatSchema.parse({ type: 'wallet_id', value: list });
  }

  throw new Error(`Unsupported macaroon caveat: "${raw}"`);
}
