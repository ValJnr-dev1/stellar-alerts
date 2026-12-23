/**
 * Webhook payload transformation sandbox (#1174).
 *
 * Projects canonical Stellar Alerts event envelopes into custom JSON payloads
 * using non-eval declarative mapping expressions (a safe JMESPath-like path
 * subset and JSON templates with `{{ path }}` placeholders). Execution is
 * bounded by a strict wall-clock deadline (<10ms) and an output size ceiling
 * (<128KB), and malicious/prototype-pollution expressions are rejected.
 */

export const MAX_TRANSFORM_TIME_MS = 10;
export const MAX_TRANSFORM_OUTPUT_BYTES = 128 * 1024;
export const MAX_EXPRESSION_LENGTH = 16 * 1024;
export const MAX_EXPRESSION_DEPTH = 24;
export const MAX_PAYLOAD_DEPTH = 32;
export const MAX_PAYLOAD_NODES = 20_000;

export type TransformErrorCode =
  | 'INVALID_EXPRESSION'
  | 'MALICIOUS_EXPRESSION'
  | 'EXPRESSION_TOO_DEEP'
  | 'EXECUTION_TIMEOUT'
  | 'PAYLOAD_TOO_DEEP'
  | 'PAYLOAD_TOO_COMPLEX'
  | 'OUTPUT_TOO_LARGE'
  | 'INVALID_OUTPUT';

export class TransformError extends Error {
  readonly code: TransformErrorCode;

  constructor(code: TransformErrorCode, message: string) {
    super(message);
    this.name = 'TransformError';
    this.code = code;
  }
}

export type TransformExpression = string | Record<string, unknown>;

export interface TransformResult {
  output: unknown;
  durationMs: number;
  bytes: number;
}

interface TransformContext {
  deadline: number;
  nodes: number;
}

const FORBIDDEN_TOKENS = [
  '__proto__',
  'constructor',
  'prototype',
  'process',
  'require',
  'import',
  'eval',
  'function',
  'globalthis',
  'global',
  'window',
  'document',
  'this',
  'new',
  'delete',
  'await',
  'async',
  'yield',
  'class',
  'while',
  'return',
  'throw',
  'try',
  'catch',
];

const FORBIDDEN_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /=>/, reason: 'arrow functions are not allowed' },
  { pattern: /`/, reason: 'template literals are not allowed' },
  { pattern: /;/, reason: 'statement separators are not allowed' },
  { pattern: /\$\{/, reason: 'server-side template interpolation is not allowed' },
];

const FORBIDDEN_KEY_SET = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'process',
  'require',
  'import',
  'global',
  'globalThis',
  'window',
  'document',
]);

const PATH_SEGMENT = /^(?:[A-Za-z_][A-Za-z0-9_]*|\[\d+\]|\[\*\])$/;
const TOP_LEVEL_KEYS = new Set(['event', 'type', 'id', 'timestamp', 'data', 'payload']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkDeadline(ctx: TransformContext): void {
  if (Date.now() > ctx.deadline) {
    throw new TransformError('EXECUTION_TIMEOUT', `Transform exceeded the ${MAX_TRANSFORM_TIME_MS}ms execution limit`);
  }
}

function checkNode(ctx: TransformContext): void {
  ctx.nodes += 1;
  if (ctx.nodes > MAX_PAYLOAD_NODES) {
    throw new TransformError('PAYLOAD_TOO_COMPLEX', 'Payload or expression exceeds the maximum node budget');
  }
  checkDeadline(ctx);
}

/** Scans a string expression for forbidden JavaScript / prototype-pollution tokens. */
export function assertSafeExpressionString(expression: string): void {
  if (expression.length > MAX_EXPRESSION_LENGTH) {
    throw new TransformError('INVALID_EXPRESSION', 'Expression exceeds the maximum length');
  }
  const lower = expression.toLowerCase();
  for (const token of FORBIDDEN_TOKENS) {
    const matcher = new RegExp(`(^|[^a-zA-Z0-9_$])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-zA-Z0-9_$]|$)`, 'i');
    if (matcher.test(lower)) {
      // `function` appears in innocent prose only in strings, but expressions
      // must be declarative; reject all JavaScript keywords outright.
      throw new TransformError('MALICIOUS_EXPRESSION', `Forbidden token detected in expression: ${token}`);
    }
  }
  for (const { pattern, reason } of FORBIDDEN_PATTERNS) {
    if (pattern.test(expression)) {
      throw new TransformError('MALICIOUS_EXPRESSION', `Malicious expression rejected: ${reason}`);
    }
  }
}

function assertSafeExpressionObject(expression: unknown, depth = 0): void {
  if (depth > MAX_EXPRESSION_DEPTH) {
    throw new TransformError('EXPRESSION_TOO_DEEP', 'Expression nesting exceeds the maximum depth');
  }
  if (typeof expression === 'string') {
    assertSafeExpressionString(expression);
    return;
  }
  if (Array.isArray(expression)) {
    for (const entry of expression) assertSafeExpressionObject(entry, depth + 1);
    return;
  }
  if (isPlainObject(expression)) {
    for (const [key, value] of Object.entries(expression)) {
      if (FORBIDDEN_KEY_SET.has(key)) {
        throw new TransformError('MALICIOUS_EXPRESSION', `Forbidden property in expression: ${key}`);
      }
      assertSafeExpressionObject(value, depth + 1);
    }
  }
}

export interface ExpressionValidationResult {
  valid: boolean;
  error?: string;
  code?: TransformErrorCode;
}

/** Validates an expression for syntax safety without executing it. */
export function validateTransformExpression(expression: unknown): ExpressionValidationResult {
  try {
    if (typeof expression === 'string') {
      if (!expression.trim()) {
        return { valid: false, error: 'Expression cannot be empty', code: 'INVALID_EXPRESSION' };
      }
      if (expression.length > MAX_EXPRESSION_LENGTH) {
        return { valid: false, error: 'Expression exceeds the maximum length', code: 'INVALID_EXPRESSION' };
      }
      assertSafeExpressionString(expression);
      if (expression.trim().startsWith('{') || expression.trim().startsWith('[')) {
        try {
          JSON.parse(expression);
        } catch (error) {
          return {
            valid: false,
            error: `Invalid JSON template expression: ${(error as Error).message}`,
            code: 'INVALID_EXPRESSION',
          };
        }
      }
    } else if (isPlainObject(expression) || Array.isArray(expression)) {
      assertSafeExpressionObject(expression);
    } else {
      return { valid: false, error: 'Expression must be a string or object mapping', code: 'INVALID_EXPRESSION' };
    }
    return { valid: true };
  } catch (error) {
    if (error instanceof TransformError) {
      return { valid: false, error: error.message, code: error.code };
    }
    return { valid: false, error: (error as Error).message, code: 'INVALID_EXPRESSION' };
  }
}

/** Parses a simple path or JMESPath-like projection into tokens. */
function isPathExpression(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.startsWith('$.') || trimmed.startsWith('@.') || trimmed === '$' || trimmed === '@') {
    return true;
  }
  if (/^\$\{/.test(trimmed)) return false;
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\]|\[\*\])+$/.test(trimmed)) {
    return TOP_LEVEL_KEYS.has(trimmed);
  }
  return true;
}

function tokenizePath(raw: string): Array<string | number | '*'> {
  let path = raw.trim();
  if (path.startsWith('$')) path = path.slice(1);
  else if (path.startsWith('@')) path = path.slice(1);
  if (path.startsWith('.')) path = path.slice(1);
  if (!path) return [];

  const tokens: Array<string | number | '*'> = [];
  let index = 0;
  while (index < path.length) {
    const char = path[index];
    if (char === '.') {
      index += 1;
      continue;
    }
    if (char === '[') {
      const end = path.indexOf(']', index);
      if (end === -1) {
        throw new TransformError('INVALID_EXPRESSION', `Malformed path expression: ${raw}`);
      }
      const inner = path.slice(index + 1, end).trim();
      if (inner === '*') {
        tokens.push('*');
      } else if (/^\d+$/.test(inner)) {
        tokens.push(Number(inner));
      } else {
        throw new TransformError('INVALID_EXPRESSION', `Unsupported array selector [${inner}]`);
      }
      index = end + 1;
      continue;
    }
    let end = index;
    while (end < path.length && path[end] !== '.' && path[end] !== '[') end += 1;
    const segment = path.slice(index, end).trim();
    if (!segment || !PATH_SEGMENT.test(segment)) {
      throw new TransformError('INVALID_EXPRESSION', `Invalid path segment "${segment}"`);
    }
    if (FORBIDDEN_KEY_SET.has(segment)) {
      throw new TransformError('MALICIOUS_EXPRESSION', `Forbidden path segment: ${segment}`);
    }
    tokens.push(segment);
    index = end;
  }
  return tokens;
}

function resolveTokens(
  value: unknown,
  tokens: Array<string | number | '*'>,
  index: number,
  ctx: TransformContext,
  depth: number,
): unknown {
  checkNode(ctx);
  if (depth > MAX_PAYLOAD_DEPTH) {
    throw new TransformError('PAYLOAD_TOO_DEEP', 'Payload nesting exceeds the maximum depth');
  }
  if (index >= tokens.length) return value;
  if (value === null || value === undefined) return undefined;
  const token = tokens[index];

  if (token === '*') {
    if (!Array.isArray(value)) return undefined;
    return value.map((entry) => resolveTokens(entry, tokens, index + 1, ctx, depth + 1));
  }
  if (typeof token === 'number') {
    if (!Array.isArray(value)) return undefined;
    return resolveTokens(value[token], tokens, index + 1, ctx, depth + 1);
  }
  if (typeof value !== 'object') return undefined;
  if (FORBIDDEN_KEY_SET.has(token)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(value, token)) return undefined;
  return resolveTokens((value as Record<string, unknown>)[token], tokens, index + 1, ctx, depth + 1);
}

function resolvePath(root: unknown, path: string, ctx: TransformContext): unknown {
  const tokens = tokenizePath(path);
  return resolveTokens(root, tokens, 0, ctx, 0);
}

function stringifyForTemplate(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function resolveTemplateValue(value: unknown, root: unknown, ctx: TransformContext, depth: number): unknown {
  checkNode(ctx);
  if (depth > MAX_PAYLOAD_DEPTH) {
    throw new TransformError('PAYLOAD_TOO_DEEP', 'Expression nesting exceeds the maximum depth');
  }
  if (typeof value === 'string') {
    const whole = /^\s*\{\{\s*([^}]+?)\s*\}\}\s*$/.exec(value);
    if (whole) {
      assertSafeExpressionString(whole[1]!);
      const resolved = resolvePath(root, whole[1]!, ctx);
      return resolved === undefined || resolved === null ? '' : stringifyForTemplate(resolved);
    }
    return value.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, path: string) => {
      assertSafeExpressionString(path);
      return stringifyForTemplate(resolvePath(root, path, ctx));
    });
  }
  if (Array.isArray(value)) {
    return value.map((entry) => resolveTemplateValue(entry, root, ctx, depth + 1));
  }
  if (isPlainObject(value)) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_KEY_SET.has(key)) {
        throw new TransformError('MALICIOUS_EXPRESSION', `Forbidden output property: ${key}`);
      }
      output[key] = resolveTemplateValue(entry, root, ctx, depth + 1);
    }
    return output;
  }
  return value;
}

function evaluateMappingNode(value: unknown, root: unknown, ctx: TransformContext, depth: number): unknown {
  checkNode(ctx);
  if (depth > MAX_PAYLOAD_DEPTH) {
    throw new TransformError('PAYLOAD_TOO_DEEP', 'Mapping nesting exceeds the maximum depth');
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.includes('{{')) {
      return resolveTemplateValue(value, root, ctx, depth);
    }
    if (isPathExpression(trimmed)) {
      assertSafeExpressionString(trimmed);
      const resolved = resolvePath(root, trimmed, ctx);
      return resolved === undefined ? null : resolved;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => evaluateMappingNode(entry, root, ctx, depth + 1));
  }
  if (isPlainObject(value)) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_KEY_SET.has(key)) {
        throw new TransformError('MALICIOUS_EXPRESSION', `Forbidden output property: ${key}`);
      }
      output[key] = evaluateMappingNode(entry, root, ctx, depth + 1);
    }
    return output;
  }
  return value;
}

/**
 * Sandboxed JSON-to-JSON projection engine. Never evaluates JavaScript; every
 * operation is a bounded, own-property traversal checked against a deadline.
 */
export class WebhookTransformEngine {
  readonly maxTimeMs: number;
  readonly maxOutputBytes: number;

  constructor(options: { maxTimeMs?: number; maxOutputBytes?: number } = {}) {
    this.maxTimeMs = Math.min(options.maxTimeMs ?? MAX_TRANSFORM_TIME_MS, MAX_TRANSFORM_TIME_MS);
    this.maxOutputBytes = Math.min(options.maxOutputBytes ?? MAX_TRANSFORM_OUTPUT_BYTES, MAX_TRANSFORM_OUTPUT_BYTES);
  }

  validateExpression(expression: unknown): ExpressionValidationResult {
    return validateTransformExpression(expression);
  }

  /**
   * Applies `expression` to `envelope`. Throws TransformError for malicious
   * expressions, timeouts, excessive nesting, or oversized output.
   */
  transform(envelope: unknown, expression: TransformExpression): TransformResult {
    const started = Date.now();
    const validation = validateTransformExpression(expression);
    if (!validation.valid) {
      throw new TransformError(validation.code ?? 'INVALID_EXPRESSION', validation.error ?? 'Invalid expression');
    }

    const ctx: TransformContext = {
      deadline: started + this.maxTimeMs,
      nodes: 0,
    };

    let output: unknown;
    if (typeof expression === 'string') {
      const trimmed = expression.trim();
      if (/^[{[]/.test(trimmed)) {
        let template: unknown;
        try {
          template = JSON.parse(trimmed);
        } catch (error) {
          throw new TransformError('INVALID_EXPRESSION', `Invalid JSON template: ${(error as Error).message}`);
        }
        output = resolveTemplateValue(template, envelope, ctx, 0);
      } else if (isPathExpression(trimmed)) {
        const resolved = resolvePath(envelope, trimmed, ctx);
        output = resolved === undefined ? null : resolved;
      } else {
        // Bare JSON scalar or literal string projection.
        try {
          output = JSON.parse(trimmed);
        } catch {
          output = expression;
        }
      }
    } else {
      output = evaluateMappingNode(expression, envelope, ctx, 0);
    }

    checkDeadline(ctx);
    const serialized = JSON.stringify(output);
    if (serialized === undefined) {
      throw new TransformError('INVALID_OUTPUT', 'Transform output is not JSON-serializable');
    }
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > this.maxOutputBytes) {
      throw new TransformError(
        'OUTPUT_TOO_LARGE',
        `Transformed payload is ${bytes} bytes, exceeding the ${this.maxOutputBytes} byte ceiling`,
      );
    }

    return {
      output,
      durationMs: Date.now() - started,
      bytes,
    };
  }

  /** Alias used by the dry-run preview API. */
  preview(envelope: unknown, expression: TransformExpression): TransformResult {
    return this.transform(envelope, expression);
  }
}

export const webhookTransformEngine = new WebhookTransformEngine();

export const SAMPLE_PAYMENT_EVENT = {
  event: 'payment.received',
  timestamp: '2026-01-01T00:00:00.000Z',
  data: {
    paymentId: 'pay_987654321',
    txHash: 'fe128ab90b6d90f08bdb5e66f1e7f57d9f0a4f1e31a2b3c4d5e6f7a8b9c0d1e2',
    walletPublicKey: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
    fromAddress: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    asset: { code: 'USDC', issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN' },
    amount: '1500.5000000',
    memo: 'Invoice-4091',
    receivedAt: '2026-01-01T00:00:00.000Z',
  },
} as const;

export const SAMPLE_SOROBAN_EVENT = {
  event: 'soroban.contract_event',
  timestamp: '2026-01-01T00:00:00.000Z',
  data: {
    contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
    ledger: 512399,
    txHash: 'abc123abc123abc123abc123abc123abc123abc123abc123abc123abc123abcd',
    topic: ['transfer', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'],
    value: { amount: '42.5000000', asset: 'XLM' },
  },
} as const;

export function getSampleTransformEvent(eventType: 'payment' | 'soroban' = 'payment'): unknown {
  return eventType === 'soroban' ? SAMPLE_SOROBAN_EVENT : SAMPLE_PAYMENT_EVENT;
}
