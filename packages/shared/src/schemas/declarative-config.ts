import { z } from 'zod';
import { isValidEd25519PublicKey } from '../strkey';

/**
 * Declarative infrastructure-as-code schema for `stellar-alerts.yaml` (#1173).
 *
 * The schema is intentionally strict: unknown keys are rejected so a typo in
 * a field name is a validation error instead of a silently ignored setting.
 * String values support `${ENV_VAR}` (and `${ENV_VAR:-default}`) interpolation
 * before the resolved configuration is applied.
 */
export class DeclarativeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeclarativeConfigError';
  }
}

const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

export interface InterpolateEnvOptions {
  env?: Record<string, string | undefined>;
  /** Throw when a referenced variable is missing. Defaults to true. */
  strict?: boolean;
}

/**
 * Recursively interpolates `${VAR}` / `${VAR:-default}` references in string
 * values. Object keys are never interpolated. Returns a new object.
 */
export function interpolateEnv<T>(value: T, options: InterpolateEnvOptions = {}): T {
  const env = options.env ?? process.env;
  const strict = options.strict ?? true;

  const walk = (node: unknown, path: string): unknown => {
    if (typeof node === 'string') {
      return node.replace(ENV_PATTERN, (_match, name: string, fallback: string | undefined) => {
        const resolved = env[name];
        if (resolved !== undefined && resolved !== '') {
          return resolved;
        }
        if (fallback !== undefined) {
          return fallback;
        }
        if (!strict) {
          return '';
        }
        throw new DeclarativeConfigError(
          `Missing environment variable "${name}" referenced at ${path || 'config'}`,
        );
      });
    }
    if (Array.isArray(node)) {
      return node.map((item, index) => walk(item, `${path}[${index}]`));
    }
    if (node !== null && typeof node === 'object') {
      const result: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(node as Record<string, unknown>)) {
        result[key] = walk(entry, path ? `${path}.${key}` : key);
      }
      return result;
    }
    return node;
  };

  return walk(value, '') as T;
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function hasUnresolvedPlaceholder(value: unknown): boolean {
  if (typeof value === 'string') return /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/.test(value);
  if (Array.isArray(value)) return value.some(hasUnresolvedPlaceholder);
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(hasUnresolvedPlaceholder);
  }
  return false;
}

const configurableString = z.string().min(1);
const strictString = z.string().min(1).max(256);

const walletTagSchema = z.string().trim().min(1).max(50);

export const declarativeWalletSchema = z
  .object({
    publicKey: z
      .string()
      .refine((value) => isValidEd25519PublicKey(value), {
        message: 'publicKey must be a valid Stellar Ed25519 public key (G...)',
      }),
    label: z.string().min(1).max(120).optional(),
    nickname: z.string().max(50).optional(),
    colorHex: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'colorHex must be a 6-digit hex color such as #112233')
      .optional(),
    tags: z.array(walletTagSchema).max(50).optional(),
  })
  .strict();

export const declarativeRuleSchema = z
  .object({
    id: z.string().min(1).optional(),
    name: z.string().trim().min(1).max(120),
    walletPublicKey: z
      .string()
      .refine((value) => isValidEd25519PublicKey(value), {
        message: 'walletPublicKey must be a valid Stellar Ed25519 public key (G...)',
      })
      .optional(),
    assets: z.array(z.string().trim().min(1).max(12)).max(50).optional(),
    minAmount: z
      .union([z.number().finite().nonnegative(), z.string().regex(/^\d+(\.\d+)?$/, 'minAmount must be a decimal amount')])
      .optional()
      .nullable(),
    maxAmount: z
      .union([z.number().finite().nonnegative(), z.string().regex(/^\d+(\.\d+)?$/, 'maxAmount must be a decimal amount')])
      .optional()
      .nullable(),
    memo: z.string().max(256).optional().nullable(),
    channels: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
    conditions: z.record(z.unknown()).optional().nullable(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const declarativeWebhookSchema = z
  .object({
    url: configurableString
      .max(2048)
      .refine(
        (value) =>
          /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/.test(value) || isHttpUrl(value),
        {
          message: 'url must be a valid HTTP(S) URL or contain an ${ENV_VAR} reference',
        },
      ),
    payloadTemplate: z.string().max(16384).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

const baseDeclarativeConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    wallets: z.array(declarativeWalletSchema).default([]),
    rules: z.array(declarativeRuleSchema).default([]),
    webhooks: z.array(declarativeWebhookSchema).default([]),
  })
  .strict();

function checkDuplicates(data: z.infer<typeof baseDeclarativeConfigSchema>, ctx: z.RefinementCtx): void {
  const walletKeys = new Set<string>();
  data.wallets.forEach((wallet, index) => {
    if (walletKeys.has(wallet.publicKey)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate wallet publicKey at wallets[${index}]`,
        path: ['wallets', index, 'publicKey'],
      });
    }
    walletKeys.add(wallet.publicKey);
  });

  const ruleNames = new Set<string>();
  data.rules.forEach((rule, index) => {
    if (ruleNames.has(rule.name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate rule name at rules[${index}]`,
        path: ['rules', index, 'name'],
      });
    }
    ruleNames.add(rule.name);
  });

  const webhookUrls = new Set<string>();
  data.webhooks.forEach((webhook, index) => {
    if (webhookUrls.has(webhook.url)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate webhook url at webhooks[${index}]`,
        path: ['webhooks', index, 'url'],
      });
    }
    webhookUrls.add(webhook.url);
  });
}

/** Schema for raw (not yet env-interpolated) declarative configuration. */
export const declarativeConfigSchema = baseDeclarativeConfigSchema.superRefine(checkDuplicates);

/** Schema for fully resolved configuration (env interpolation has run). */
export const resolvedDeclarativeConfigSchema = baseDeclarativeConfigSchema
  .extend({
    webhooks: z.array(
      z
        .object({
          url: z
            .string()
            .max(2048)
            .refine(isHttpUrl, { message: 'url must be a valid HTTP(S) URL after interpolation' }),
          payloadTemplate: z.string().max(16384).optional(),
          isActive: z.boolean().optional(),
        })
        .strict(),
    ).default([]),
  })
  .strict()
  .superRefine((data, ctx) => {
    checkDuplicates(data, ctx);
    if (hasUnresolvedPlaceholder(data)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Configuration still contains unresolved ${...} environment references',
      });
    }
  });

export type DeclarativeWallet = z.infer<typeof declarativeWalletSchema>;
export type DeclarativeRule = z.infer<typeof declarativeRuleSchema>;
export type DeclarativeWebhook = z.infer<typeof declarativeWebhookSchema>;
export type DeclarativeConfig = z.infer<typeof resolvedDeclarativeConfigSchema>;
export type RawDeclarativeConfig = z.infer<typeof declarativeConfigSchema>;

export interface ParseDeclarativeConfigOptions {
  env?: Record<string, string | undefined>;
  strictEnv?: boolean;
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : 'config'}: ${issue.message}`)
    .join('; ');
}

/**
 * Interpolates environment variables and validates a parsed `stellar-alerts.yaml`
 * object against the strict declarative schema. Throws DeclarativeConfigError
 * with a readable message and the Zod issue list attached as `issues`.
 */
export function parseDeclarativeConfig(
  input: unknown,
  options: ParseDeclarativeConfigOptions = {},
): DeclarativeConfig {
  let interpolated: unknown;
  try {
    interpolated = interpolateEnv(input, {
      env: options.env,
      strict: options.strictEnv ?? true,
    });
  } catch (error) {
    throw error instanceof DeclarativeConfigError
      ? error
      : new DeclarativeConfigError((error as Error).message);
  }

  const parsed = resolvedDeclarativeConfigSchema.safeParse(interpolated);
  if (!parsed.success) {
    const error = new DeclarativeConfigError(
      `Invalid stellar-alerts configuration: ${formatIssues(parsed.error)}`,
    ) as DeclarativeConfigError & { issues?: z.ZodIssue[] };
    error.issues = parsed.error.issues;
    throw error;
  }
  return parsed.data;
}

export function safeParseDeclarativeConfig(
  input: unknown,
  options: ParseDeclarativeConfigOptions = {},
): { success: true; data: DeclarativeConfig } | { success: false; error: Error } {
  try {
    return { success: true, data: parseDeclarativeConfig(input, options) };
  } catch (error) {
    return { success: false, error: error as Error };
  }
}

export { strictString as declarativeStringSchema };
