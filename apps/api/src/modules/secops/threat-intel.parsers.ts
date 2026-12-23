import { StrKey } from 'stellar-sdk';

/**
 * Threat-intel feed normalization and parsing (#1159).
 *
 * Every feed format is turned into the same `NormalizedIndicator` shape. Built
 * in: a plain normalized JSON format and STIX 2.1 bundles. Other formats can
 * be plugged in with `registerFeedParser`.
 */

export type ThreatIndicatorType = 'stellar_account' | 'soroban_contract' | 'home_domain';
export type ThreatSeverity = 'low' | 'medium' | 'high' | 'critical';
export type ThreatCategory = 'sanctions' | 'scam' | 'phishing' | 'exploiter' | 'drainer' | 'mixer' | 'other';

export const THREAT_INDICATOR_TYPES: readonly ThreatIndicatorType[] = [
  'stellar_account',
  'soroban_contract',
  'home_domain',
];
export const THREAT_SEVERITIES: readonly ThreatSeverity[] = ['low', 'medium', 'high', 'critical'];
export const THREAT_CATEGORIES: readonly ThreatCategory[] = [
  'sanctions',
  'scam',
  'phishing',
  'exploiter',
  'drainer',
  'mixer',
  'other',
];

export interface NormalizedIndicator {
  type: ThreatIndicatorType;
  value: string;
  severity: ThreatSeverity;
  confidence: number;
  category: ThreatCategory;
  label?: string;
  externalId?: string;
}

export interface FeedDefaults {
  severity: ThreatSeverity;
  confidence: number;
  category: ThreatCategory;
}

export interface ParseResult {
  indicators: NormalizedIndicator[];
  /** Entries that were skipped (invalid value, revoked, expired, unsupported pattern). */
  rejected: number;
}

export type FeedParser = (payload: unknown, defaults: FeedDefaults, now: Date) => ParseResult;

export const DEFAULT_FEED_DEFAULTS: FeedDefaults = {
  severity: 'high',
  confidence: 50,
  category: 'other',
};

export function severityRank(severity: ThreatSeverity): number {
  return THREAT_SEVERITIES.indexOf(severity);
}

export function isThreatSeverity(value: unknown): value is ThreatSeverity {
  return typeof value === 'string' && (THREAT_SEVERITIES as readonly string[]).includes(value);
}

export function isThreatCategory(value: unknown): value is ThreatCategory {
  return typeof value === 'string' && (THREAT_CATEGORIES as readonly string[]).includes(value);
}

export function isThreatIndicatorType(value: unknown): value is ThreatIndicatorType {
  return typeof value === 'string' && (THREAT_INDICATOR_TYPES as readonly string[]).includes(value);
}

function clampConfidence(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(0, Math.round(n)));
}

// ── Value normalization ───────────────────────────────────────────────────

const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z0-9-]{2,63})$/;

/**
 * Normalizes a home_domain / hostname / URL to a bare lowercase host:
 * strips scheme, credentials, port, path, query, fragment, a leading `*.`
 * wildcard and trailing dots; converts IDNs to punycode.
 */
export function normalizeHomeDomain(raw: string): string | null {
  let host = raw.trim().toLowerCase();
  if (!host) return null;
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  host = host.replace(/^[^/?#]*@/, '');
  host = host.split(/[/?#]/)[0] ?? '';
  host = host.replace(/:\d+$/, '');
  host = host.replace(/^\*\./, '');
  host = host.replace(/\.+$/, '');
  if (!host || host.includes(' ')) return null;

  try {
    host = new URL(`http://${host}`).hostname;
  } catch {
    return null;
  }
  host = host.replace(/\.+$/, '');
  // Bare IPs are not home_domains.
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) return null;
  return HOSTNAME_PATTERN.test(host) ? host : null;
}

/** Validates and canonicalizes an indicator value for its type. */
export function normalizeIndicatorValue(type: ThreatIndicatorType, raw: string): string | null {
  if (typeof raw !== 'string') return null;
  switch (type) {
    case 'stellar_account': {
      const value = raw.trim().toUpperCase();
      return StrKey.isValidEd25519PublicKey(value) ? value : null;
    }
    case 'soroban_contract': {
      const value = raw.trim().toUpperCase();
      return StrKey.isValidContract(value) ? value : null;
    }
    case 'home_domain':
      return normalizeHomeDomain(raw);
    default:
      return null;
  }
}

/** Infers the indicator type of a bare value (G... account, C... contract, else hostname). */
export function detectIndicatorType(raw: string): ThreatIndicatorType | null {
  const value = raw.trim().toUpperCase();
  if (StrKey.isValidEd25519PublicKey(value)) return 'stellar_account';
  if (StrKey.isValidContract(value)) return 'soroban_contract';
  return normalizeHomeDomain(raw) ? 'home_domain' : null;
}

const TYPE_ALIASES: Record<string, ThreatIndicatorType> = {
  stellar_account: 'stellar_account',
  account: 'stellar_account',
  address: 'stellar_account',
  'stellar-account': 'stellar_account',
  soroban_contract: 'soroban_contract',
  contract: 'soroban_contract',
  'soroban-contract': 'soroban_contract',
  home_domain: 'home_domain',
  domain: 'home_domain',
  hostname: 'home_domain',
  url: 'home_domain',
  'domain-name': 'home_domain',
};

function resolveType(rawType: unknown, value: string): ThreatIndicatorType | null {
  if (typeof rawType === 'string' && rawType.trim()) {
    return TYPE_ALIASES[rawType.trim().toLowerCase()] ?? null;
  }
  return detectIndicatorType(value);
}

const CATEGORY_KEYWORDS: ReadonlyArray<[RegExp, ThreatCategory]> = [
  [/sanction|ofac|sdn/, 'sanctions'],
  [/phish/, 'phishing'],
  [/drain/, 'drainer'],
  [/exploit|hack|attacker/, 'exploiter'],
  [/mixer|tumbler|launder/, 'mixer'],
  [/scam|fraud|ponzi|rug/, 'scam'],
];

export function inferCategory(labels: readonly string[], fallback: ThreatCategory): ThreatCategory {
  for (const label of labels) {
    const lowered = label.toLowerCase();
    if (isThreatCategory(lowered)) return lowered;
    for (const [pattern, category] of CATEGORY_KEYWORDS) {
      if (pattern.test(lowered)) return category;
    }
  }
  return fallback;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

// ── Normalized JSON format ────────────────────────────────────────────────

/**
 * Plain JSON feed: either an array of entries or `{ indicators: [...] }`.
 * Entry: `{ type?, value, severity?, confidence?, category?, label?, id? }`.
 * `type` may be omitted for G.../C... values (auto-detected).
 */
export const parseNormalizedJsonFeed: FeedParser = (payload, defaults) => {
  const root = asRecord(payload);
  const entries: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray(root?.indicators)
      ? (root?.indicators as unknown[])
      : [];

  const indicators: NormalizedIndicator[] = [];
  let rejected = 0;

  for (const entry of entries) {
    const record = asRecord(entry);
    const rawValue = typeof entry === 'string' ? entry : typeof record?.value === 'string' ? record.value : null;
    if (!rawValue) {
      rejected += 1;
      continue;
    }
    const type = resolveType(record?.type, rawValue);
    const value = type ? normalizeIndicatorValue(type, rawValue) : null;
    if (!type || !value) {
      rejected += 1;
      continue;
    }

    const labels = stringArray(record?.labels);
    indicators.push({
      type,
      value,
      severity: isThreatSeverity(record?.severity) ? record.severity : defaults.severity,
      confidence: clampConfidence(record?.confidence, defaults.confidence),
      category: isThreatCategory(record?.category)
        ? record.category
        : inferCategory(labels, defaults.category),
      label: typeof record?.label === 'string' ? record.label.slice(0, 200) : undefined,
      externalId: typeof record?.id === 'string' ? record.id.slice(0, 200) : undefined,
    });
  }

  return { indicators, rejected };
};

// ── STIX 2.1 bundles ──────────────────────────────────────────────────────

/**
 * Matches one STIX comparison expression `object-type:property = 'value'`.
 * Compound patterns (`[a] OR [b]`, `[a OR b]`) yield one match per comparison.
 */
const STIX_COMPARISON = /([a-z0-9-]+):([a-z0-9_.[\]*-]+)\s*=\s*'((?:[^'\\]|\\.)*)'/gi;

function stixObjectToType(objectType: string, value: string): ThreatIndicatorType | null {
  switch (objectType.toLowerCase()) {
    case 'x-stellar-account':
      return 'stellar_account';
    case 'x-stellar-contract':
    case 'x-soroban-contract':
      return 'soroban_contract';
    case 'domain-name':
    case 'url':
    case 'x-stellar-home-domain':
      return 'home_domain';
    case 'cryptocurrency-wallet':
    case 'x-crypto-wallet': {
      const detected = detectIndicatorType(value);
      return detected === 'home_domain' ? null : detected;
    }
    default:
      return null;
  }
}

function stixSeverity(obj: Record<string, unknown>, labels: readonly string[], fallback: ThreatSeverity): ThreatSeverity {
  if (isThreatSeverity(obj.x_severity)) return obj.x_severity;
  const lowered = labels.map((l) => l.toLowerCase());
  if (lowered.some((l) => /sanction|ofac|sdn/.test(l))) return 'critical';
  if (lowered.some((l) => ['malicious-activity', 'compromised', 'attribution'].includes(l))) return 'high';
  if (lowered.includes('anomalous-activity')) return 'medium';
  return fallback;
}

export const parseStixBundle: FeedParser = (payload, defaults, now) => {
  const bundle = asRecord(payload);
  const objects: unknown[] =
    bundle?.type === 'bundle' && Array.isArray(bundle.objects)
      ? bundle.objects
      : Array.isArray(payload)
        ? payload
        : [];

  const indicators: NormalizedIndicator[] = [];
  let rejected = 0;

  for (const candidate of objects) {
    const obj = asRecord(candidate);
    if (!obj || obj.type !== 'indicator') continue;

    const pattern = typeof obj.pattern === 'string' ? obj.pattern : '';
    const patternType = typeof obj.pattern_type === 'string' ? obj.pattern_type.toLowerCase() : 'stix';
    const validUntil = typeof obj.valid_until === 'string' ? Date.parse(obj.valid_until) : NaN;
    const labels = [...stringArray(obj.labels), ...stringArray(obj.indicator_types)];

    if (
      obj.revoked === true ||
      patternType !== 'stix' ||
      !pattern ||
      (Number.isFinite(validUntil) && validUntil <= now.getTime()) ||
      labels.some((l) => l.toLowerCase() === 'benign')
    ) {
      rejected += 1;
      continue;
    }

    let produced = 0;
    for (const match of pattern.matchAll(STIX_COMPARISON)) {
      const [, objectType, , rawValue] = match;
      const unescaped = rawValue.replace(/\\(.)/g, '$1');
      const type = stixObjectToType(objectType, unescaped);
      const value = type ? normalizeIndicatorValue(type, unescaped) : null;
      if (!type || !value) continue;

      produced += 1;
      indicators.push({
        type,
        value,
        severity: stixSeverity(obj, labels, defaults.severity),
        confidence: clampConfidence(obj.confidence, defaults.confidence),
        category: inferCategory(labels, defaults.category),
        label: typeof obj.name === 'string' ? obj.name.slice(0, 200) : undefined,
        externalId: typeof obj.id === 'string' ? obj.id.slice(0, 200) : undefined,
      });
    }
    if (produced === 0) rejected += 1;
  }

  return { indicators, rejected };
};

// ── Parser registry (pluggable formats) ───────────────────────────────────

const parsers = new Map<string, FeedParser>([
  ['json', parseNormalizedJsonFeed],
  ['stix', parseStixBundle],
]);

export function registerFeedParser(format: string, parser: FeedParser): void {
  parsers.set(format.toLowerCase(), parser);
}

export function getFeedParser(format: string): FeedParser | undefined {
  return parsers.get(format.toLowerCase());
}

/** Merges duplicate (type, value) entries within one feed, keeping the strongest signal. */
export function dedupeIndicators(indicators: readonly NormalizedIndicator[]): NormalizedIndicator[] {
  const byKey = new Map<string, NormalizedIndicator>();
  for (const indicator of indicators) {
    const key = `${indicator.type}:${indicator.value}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...indicator });
      continue;
    }
    const stronger = severityRank(indicator.severity) > severityRank(existing.severity);
    byKey.set(key, {
      ...existing,
      severity: stronger ? indicator.severity : existing.severity,
      category: stronger ? indicator.category : existing.category,
      confidence: Math.max(existing.confidence, indicator.confidence),
      label: existing.label ?? indicator.label,
      externalId: existing.externalId ?? indicator.externalId,
    });
  }
  return [...byKey.values()];
}
