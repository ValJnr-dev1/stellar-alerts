import { Keypair, StrKey } from 'stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FEED_DEFAULTS,
  dedupeIndicators,
  detectIndicatorType,
  getFeedParser,
  normalizeHomeDomain,
  normalizeIndicatorValue,
  parseNormalizedJsonFeed,
  parseStixBundle,
  registerFeedParser,
} from '../threat-intel.parsers';

const ACCOUNT = Keypair.random().publicKey();
const ACCOUNT_2 = Keypair.random().publicKey();
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const NOW = new Date('2026-12-19T10:00:00.000Z');

/** Same key with its last character changed, so the CRC16 checksum no longer matches. */
function corrupt(key: string): string {
  const last = key.at(-1) === 'A' ? 'B' : 'A';
  return `${key.slice(0, -1)}${last}`;
}

describe('threat-intel value normalization (#1159)', () => {
  it('accepts valid G... accounts (any case) and rejects bad checksums', () => {
    expect(normalizeIndicatorValue('stellar_account', ` ${ACCOUNT.toLowerCase()} `)).toBe(ACCOUNT);
    expect(normalizeIndicatorValue('stellar_account', corrupt(ACCOUNT))).toBeNull();
    expect(normalizeIndicatorValue('stellar_account', CONTRACT)).toBeNull();
  });

  it('accepts valid C... contracts and rejects accounts as contracts', () => {
    expect(normalizeIndicatorValue('soroban_contract', CONTRACT)).toBe(CONTRACT);
    expect(normalizeIndicatorValue('soroban_contract', ACCOUNT)).toBeNull();
    expect(normalizeIndicatorValue('soroban_contract', corrupt(CONTRACT))).toBeNull();
  });

  it.each([
    ['evil.example.com', 'evil.example.com'],
    ['EVIL.Example.COM', 'evil.example.com'],
    ['https://evil.example.com/.well-known/stellar.toml', 'evil.example.com'],
    ['http://user:pw@evil.example.com:8443/path?q=1#x', 'evil.example.com'],
    ['evil.example.com.', 'evil.example.com'],
    ['evil.example.com...', 'evil.example.com'],
    ['*.evil.example.com', 'evil.example.com'],
    ['stellär.example', 'xn--stellr-fua.example'],
  ])('normalizes home_domain %s -> %s', (input, expected) => {
    expect(normalizeHomeDomain(input)).toBe(expected);
  });

  it.each(['', 'localhost', '10.0.0.1', 'not a domain', 'https://', '-bad-.com'])(
    'rejects invalid home_domain %j',
    (input) => {
      expect(normalizeHomeDomain(input)).toBeNull();
    },
  );

  it('detects indicator types from bare values', () => {
    expect(detectIndicatorType(ACCOUNT)).toBe('stellar_account');
    expect(detectIndicatorType(CONTRACT)).toBe('soroban_contract');
    expect(detectIndicatorType('phish.example.org')).toBe('home_domain');
    expect(detectIndicatorType(corrupt(ACCOUNT))).toBeNull();
  });
});

describe('normalized JSON feed parser', () => {
  it('parses {indicators:[...]} with explicit and auto-detected types', () => {
    const result = parseNormalizedJsonFeed(
      {
        indicators: [
          { type: 'stellar_account', value: ACCOUNT, severity: 'critical', confidence: 95, category: 'sanctions', label: 'OFAC SDN' },
          { value: CONTRACT, labels: ['wallet drainer'] },
          { type: 'domain', value: 'https://Phish.Example.org/', severity: 'medium' },
          { type: 'stellar_account', value: corrupt(ACCOUNT_2) },
          { type: 'unknown-type', value: ACCOUNT_2 },
          { nothing: true },
        ],
      },
      DEFAULT_FEED_DEFAULTS,
      NOW,
    );

    expect(result.rejected).toBe(3);
    expect(result.indicators).toEqual([
      {
        type: 'stellar_account',
        value: ACCOUNT,
        severity: 'critical',
        confidence: 95,
        category: 'sanctions',
        label: 'OFAC SDN',
        externalId: undefined,
      },
      expect.objectContaining({ type: 'soroban_contract', value: CONTRACT, severity: 'high', category: 'drainer' }),
      expect.objectContaining({ type: 'home_domain', value: 'phish.example.org', severity: 'medium' }),
    ]);
  });

  it('accepts a bare array (including bare strings) and clamps confidence', () => {
    const result = parseNormalizedJsonFeed(
      [ACCOUNT, { value: ACCOUNT_2, confidence: 250, severity: 'bogus' }],
      { severity: 'low', confidence: 10, category: 'scam' },
      NOW,
    );
    expect(result.indicators).toEqual([
      expect.objectContaining({ value: ACCOUNT, severity: 'low', confidence: 10, category: 'scam' }),
      expect.objectContaining({ value: ACCOUNT_2, severity: 'low', confidence: 100 }),
    ]);
  });
});

describe('STIX 2.1 bundle parser', () => {
  const bundle = {
    type: 'bundle',
    id: 'bundle--1',
    objects: [
      { type: 'identity', id: 'identity--1', name: 'Feed Co' },
      {
        type: 'indicator',
        id: 'indicator--sanctioned',
        name: 'Sanctioned exchange hot wallet',
        pattern: `[x-stellar-account:address = '${ACCOUNT}']`,
        pattern_type: 'stix',
        labels: ['sanctions'],
        confidence: 90,
        valid_from: '2026-01-01T00:00:00Z',
      },
      {
        type: 'indicator',
        id: 'indicator--compound',
        pattern: `[x-soroban-contract:contract_id = '${CONTRACT}'] OR [domain-name:value = 'Drain.Example.net'] OR [url:value = 'https://phish.example.org/login']`,
        pattern_type: 'stix',
        indicator_types: ['malicious-activity'],
        x_severity: 'critical',
      },
      {
        type: 'indicator',
        id: 'indicator--revoked',
        pattern: `[x-stellar-account:address = '${ACCOUNT_2}']`,
        pattern_type: 'stix',
        revoked: true,
      },
      {
        type: 'indicator',
        id: 'indicator--expired',
        pattern: `[x-stellar-account:address = '${ACCOUNT_2}']`,
        pattern_type: 'stix',
        valid_until: '2026-01-01T00:00:00Z',
      },
      {
        type: 'indicator',
        id: 'indicator--sigma',
        pattern: 'title: something',
        pattern_type: 'sigma',
      },
      {
        type: 'indicator',
        id: 'indicator--ipv4',
        pattern: "[ipv4-addr:value = '198.51.100.1']",
        pattern_type: 'stix',
      },
      {
        type: 'indicator',
        id: 'indicator--wallet-ext',
        pattern: `[cryptocurrency-wallet:address = '${ACCOUNT_2}']`,
        pattern_type: 'stix',
        indicator_types: ['anomalous-activity'],
      },
    ],
  };

  it('extracts Stellar accounts, contracts and domains from indicator patterns', () => {
    const result = parseStixBundle(bundle, DEFAULT_FEED_DEFAULTS, NOW);

    expect(result.indicators).toEqual([
      expect.objectContaining({
        type: 'stellar_account',
        value: ACCOUNT,
        severity: 'critical',
        confidence: 90,
        category: 'sanctions',
        label: 'Sanctioned exchange hot wallet',
        externalId: 'indicator--sanctioned',
      }),
      expect.objectContaining({ type: 'soroban_contract', value: CONTRACT, severity: 'critical' }),
      expect.objectContaining({ type: 'home_domain', value: 'drain.example.net', severity: 'critical' }),
      expect.objectContaining({ type: 'home_domain', value: 'phish.example.org', severity: 'critical' }),
      expect.objectContaining({ type: 'stellar_account', value: ACCOUNT_2, severity: 'medium' }),
    ]);
    // revoked, expired, non-STIX pattern and unsupported (ipv4) object types
    expect(result.rejected).toBe(4);
  });

  it('returns nothing for payloads that are not bundles', () => {
    expect(parseStixBundle({ hello: 'world' }, DEFAULT_FEED_DEFAULTS, NOW)).toEqual({ indicators: [], rejected: 0 });
  });
});

describe('dedupe and parser registry', () => {
  it('merges duplicate (type, value) pairs keeping the strongest signal', () => {
    const merged = dedupeIndicators([
      { type: 'stellar_account', value: ACCOUNT, severity: 'medium', confidence: 80, category: 'scam' },
      { type: 'stellar_account', value: ACCOUNT, severity: 'critical', confidence: 40, category: 'sanctions', label: 'SDN' },
      { type: 'soroban_contract', value: CONTRACT, severity: 'high', confidence: 50, category: 'other' },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ severity: 'critical', confidence: 80, category: 'sanctions', label: 'SDN' });
  });

  it('supports registering additional feed formats', () => {
    registerFeedParser('csv-lines', (payload) => ({
      indicators: String(payload)
        .split('\n')
        .filter(Boolean)
        .map((value) => ({ type: 'stellar_account' as const, value, severity: 'high' as const, confidence: 50, category: 'other' as const })),
      rejected: 0,
    }));
    expect(getFeedParser('CSV-LINES')?.(`${ACCOUNT}\n`, DEFAULT_FEED_DEFAULTS, NOW).indicators).toHaveLength(1);
    expect(getFeedParser('json')).toBe(parseNormalizedJsonFeed);
    expect(getFeedParser('nope')).toBeUndefined();
  });
});
