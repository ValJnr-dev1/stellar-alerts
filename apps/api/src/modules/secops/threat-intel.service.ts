import type Redis from 'ioredis';
import { z } from 'zod';
import type { PrismaClient } from '../../../generated/prisma/client';
import { prisma as defaultPrisma } from '../../lib/prisma';
import { redis as defaultRedis } from '../../lib/redis';
import { env } from '../../config/env';
import { createLogger } from '../../lib/logger';
import { fetchWithTimeout } from '../../lib/external-request';
import type { AlertJobData } from '../../lib/queue';
import type { AlertStreamPublishInput } from '../../lib/realtime';
import {
  DEFAULT_FEED_DEFAULTS,
  THREAT_CATEGORIES,
  THREAT_INDICATOR_TYPES,
  THREAT_SEVERITIES,
  dedupeIndicators,
  detectIndicatorType,
  getFeedParser,
  isThreatCategory,
  isThreatIndicatorType,
  isThreatSeverity,
  normalizeIndicatorValue,
  severityRank,
  type FeedDefaults,
  type NormalizedIndicator,
  type ThreatCategory,
  type ThreatIndicatorType,
  type ThreatSeverity,
} from './threat-intel.parsers';
import { THREAT_INTEL_ALERT_TYPE, type ThreatIntelAlertDetails } from './threat-intel.types';

/**
 * Cross-tenant threat-intelligence ingestion and exposure scanning (#1159).
 *
 * - Pluggable feed sources (HTTP JSON / STIX 2.1 by default) are parsed into
 *   normalized indicators and stored in PostgreSQL (ThreatIndicator), deduped
 *   by (type, normalized value), with one ThreatIndicatorSource row per feed
 *   for attribution and per-source confidence/severity.
 * - Active indicators are mirrored into Redis sets so the payment watcher can
 *   check both sides of every payment with O(1) SISMEMBER calls in a single
 *   round trip.
 * - A match emits a THREAT_INTEL_MATCH alert through the existing payment
 *   alert pipeline (webhooks/Telegram/... of the wallet owner) and a realtime
 *   event to every active member of the wallet's workspace.
 * - Newly added (or newly escalated) high-severity indicators trigger a
 *   retroactive scan over the last THREAT_INTEL_RETRO_SCAN_DAYS of payments.
 */

const log = createLogger({ module: 'ThreatIntelService' });

const REDIS_PREFIX = 'threat-intel:v1';
const META_KEY = `${REDIS_PREFIX}:meta`;
const DB_CHUNK = 500;
const RETRO_PAGE_SIZE = 500;
const RETRO_MAX_MATCHES = 10_000;

export function threatIntelSetKey(type: ThreatIndicatorType): string {
  return `${REDIS_PREFIX}:set:${type}`;
}

function metaField(type: ThreatIndicatorType, value: string): string {
  return `${type}:${value}`;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isUniqueViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'P2002');
}

// ── Feed configuration & sources ─────────────────────────────────────────

const feedConfigSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  url: z
    .string()
    .url()
    .refine((value) => /^https?:\/\//i.test(value), 'Feed URL must be http(s)'),
  format: z.string().trim().min(1).optional().default('json'),
  headers: z.record(z.string(), z.string()).optional(),
  defaultSeverity: z.enum(THREAT_SEVERITIES as unknown as [ThreatSeverity, ...ThreatSeverity[]]).optional(),
  defaultConfidence: z.number().int().min(0).max(100).optional(),
  defaultCategory: z.enum(THREAT_CATEGORIES as unknown as [ThreatCategory, ...ThreatCategory[]]).optional(),
});
export type ThreatFeedConfig = z.infer<typeof feedConfigSchema>;

/**
 * Parses THREAT_INTEL_FEEDS (a JSON array). Invalid entries are skipped and
 * logged by index only, since entries may carry API keys in `headers`.
 */
export function parseFeedConfigs(raw: string | undefined): ThreatFeedConfig[] {
  if (!raw || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log.error('THREAT_INTEL_FEEDS is not valid JSON; no feeds configured');
    return [];
  }
  if (!Array.isArray(parsed)) {
    log.error('THREAT_INTEL_FEEDS must be a JSON array; no feeds configured');
    return [];
  }

  const feeds: ThreatFeedConfig[] = [];
  const seen = new Set<string>();
  parsed.forEach((entry, index) => {
    const result = feedConfigSchema.safeParse(entry);
    if (!result.success) {
      log.error(
        { index, issues: result.error.issues.map((issue) => issue.path.join('.')) },
        'Skipping invalid THREAT_INTEL_FEEDS entry',
      );
      return;
    }
    if (seen.has(result.data.id)) {
      log.error({ index, id: result.data.id }, 'Skipping duplicate THREAT_INTEL_FEEDS id');
      return;
    }
    seen.add(result.data.id);
    feeds.push(result.data);
  });
  return feeds;
}

/** A pluggable source of threat-intel data. */
export interface ThreatFeedSource {
  readonly id: string;
  /** Parser format registered in threat-intel.parsers (e.g. 'json', 'stix'). */
  readonly format: string;
  readonly defaults: FeedDefaults;
  load(): Promise<unknown>;
}

function defaultsFromConfig(config: Pick<ThreatFeedConfig, 'defaultSeverity' | 'defaultConfidence' | 'defaultCategory'>): FeedDefaults {
  return {
    severity: config.defaultSeverity ?? DEFAULT_FEED_DEFAULTS.severity,
    confidence: config.defaultConfidence ?? DEFAULT_FEED_DEFAULTS.confidence,
    category: config.defaultCategory ?? DEFAULT_FEED_DEFAULTS.category,
  };
}

export type FeedFetcher = (url: string, init: RequestInit, timeoutMs: number) => Promise<Response>;

/** Fetches a JSON / STIX document over HTTP with a deadline and size cap. */
export class HttpThreatFeedSource implements ThreatFeedSource {
  readonly id: string;
  readonly format: string;
  readonly defaults: FeedDefaults;

  constructor(
    private readonly config: ThreatFeedConfig,
    private readonly options: { fetcher?: FeedFetcher; timeoutMs?: number; maxBytes?: number } = {},
  ) {
    this.id = config.id;
    this.format = config.format;
    this.defaults = defaultsFromConfig(config);
  }

  async load(): Promise<unknown> {
    const fetcher: FeedFetcher =
      this.options.fetcher ??
      ((url, init, timeoutMs) => fetchWithTimeout(url, init, timeoutMs, undefined, `ThreatFeed:${this.id}`));
    const maxBytes = this.options.maxBytes ?? env.THREAT_INTEL_MAX_FEED_BYTES;

    const response = await fetcher(
      this.config.url,
      { method: 'GET', headers: { accept: 'application/json, application/stix+json', ...(this.config.headers ?? {}) } },
      this.options.timeoutMs ?? env.THREAT_INTEL_FETCH_TIMEOUT_MS,
    );
    if (!response.ok) {
      throw new Error(`Feed ${this.id} responded with HTTP ${response.status}`);
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`Feed ${this.id} exceeds ${maxBytes} bytes`);
    }
    const body = await response.text();
    if (Buffer.byteLength(body) > maxBytes) {
      throw new Error(`Feed ${this.id} exceeds ${maxBytes} bytes`);
    }
    return JSON.parse(body) as unknown;
  }
}

/** In-memory source: for tests, manual imports and curated internal lists. */
export class StaticThreatFeedSource implements ThreatFeedSource {
  readonly defaults: FeedDefaults;

  constructor(
    readonly id: string,
    readonly format: string,
    private readonly payload: unknown,
    defaults: Partial<FeedDefaults> = {},
  ) {
    this.defaults = { ...DEFAULT_FEED_DEFAULTS, ...defaults };
  }

  async load(): Promise<unknown> {
    return this.payload;
  }
}

export function sourcesFromConfig(configs: readonly ThreatFeedConfig[]): ThreatFeedSource[] {
  return configs.map((config) => new HttpThreatFeedSource(config));
}

// ── Service ───────────────────────────────────────────────────────────────

export interface ThreatIndicatorHit {
  id: string;
  type: ThreatIndicatorType;
  value: string;
  severity: ThreatSeverity;
  confidence: number;
  category: ThreatCategory;
  label: string | null;
  sources: string[];
}

export interface IngestReport {
  sourceId: string;
  received: number;
  created: number;
  updated: number;
  deactivated: number;
  retroScansQueued: number;
  pruned: boolean;
}

export interface SourceSyncReport extends Partial<IngestReport> {
  sourceId: string;
  rejected?: number;
  error?: string;
}

export interface RetroScanReport {
  indicatorId: string;
  scanned: number;
  matches: number;
  skipped?: 'not_found' | 'inactive' | 'unsupported_type';
}

export interface PaymentExposureInput {
  walletId: string;
  walletPublicKey: string;
  paymentId: string;
  txHash: string;
  fromAddress: string;
  toAddress?: string | null;
  amount: string | number;
  asset: string;
  assetIssuer?: string | null;
  receivedAt: Date;
}

interface MatchWallet {
  id: string;
  userId: string;
  workspaceId: string | null;
  publicKey: string;
}

interface MatchPayment {
  id: string;
  txHash: string;
  amount: string;
  asset: string;
  assetIssuer: string | null;
  fromAddress: string;
  receivedAt: Date;
}

export interface ThreatIntelServiceOptions {
  prisma?: PrismaClient;
  redis?: Redis;
  now?: () => Date;
  enqueueAlert?: (data: AlertJobData) => Promise<unknown>;
  publishAlert?: (input: AlertStreamPublishInput) => Promise<void>;
  /** Returns false when the queue is unreachable; the service then scans inline. */
  enqueueRetroScan?: (indicatorId: string) => Promise<boolean>;
  retroScanDays?: number;
  retroScanMinSeverity?: ThreatSeverity;
  sources?: () => ThreatFeedSource[];
}

interface AggregateResult {
  active: boolean;
  severity: ThreatSeverity;
}

export class ThreatIntelService {
  private readonly prisma: PrismaClient;
  private readonly redisOverride?: Redis;
  private readonly now: () => Date;
  private readonly enqueueAlert: (data: AlertJobData) => Promise<unknown>;
  private readonly publishAlert: (input: AlertStreamPublishInput) => Promise<void>;
  private readonly enqueueRetroScan: (indicatorId: string) => Promise<boolean>;
  private readonly retroScanDays: number;
  private readonly retroScanMinSeverity: ThreatSeverity;
  private readonly sources: () => ThreatFeedSource[];

  constructor(options: ThreatIntelServiceOptions = {}) {
    this.prisma = options.prisma ?? defaultPrisma;
    this.redisOverride = options.redis;
    this.now = options.now ?? (() => new Date());
    this.enqueueAlert =
      options.enqueueAlert ??
      (async (data) => (await import('../../lib/queue')).enqueuePaymentAlert(data));
    this.publishAlert =
      options.publishAlert ??
      (async (input) => (await import('../../lib/realtime')).publishAlertEvent(input));
    this.enqueueRetroScan =
      options.enqueueRetroScan ??
      (async (indicatorId) => (await import('./threat-intel.queue')).enqueueRetroactiveScan(indicatorId, this.now()));
    this.retroScanDays = options.retroScanDays ?? env.THREAT_INTEL_RETRO_SCAN_DAYS;
    this.retroScanMinSeverity = options.retroScanMinSeverity ?? env.THREAT_INTEL_RETRO_SCAN_MIN_SEVERITY;
    this.sources = options.sources ?? (() => sourcesFromConfig(parseFeedConfigs(env.THREAT_INTEL_FEEDS)));
  }

  /** Resolved on use so importing this module never touches the Redis client. */
  private get redis(): Redis {
    return this.redisOverride ?? defaultRedis;
  }

  // ── Feed sync ──────────────────────────────────────────────────────────

  /** Fetches, parses and ingests every configured source. One bad feed never stops the others. */
  async syncFeeds(sources: readonly ThreatFeedSource[] = this.sources()): Promise<SourceSyncReport[]> {
    const reports: SourceSyncReport[] = [];
    for (const source of sources) {
      reports.push(await this.syncSource(source));
    }
    return reports;
  }

  async syncSource(source: ThreatFeedSource): Promise<SourceSyncReport> {
    const parser = getFeedParser(source.format);
    if (!parser) {
      return { sourceId: source.id, error: `Unsupported feed format "${source.format}"` };
    }
    try {
      const payload = await source.load();
      const parsed = parser(payload, source.defaults, this.now());
      // An empty parse of a feed is far more likely a broken upstream than a
      // real "everything was delisted"; never prune on it.
      const prune = parsed.indicators.length > 0;
      if (!prune) {
        log.warn({ sourceId: source.id, rejected: parsed.rejected }, 'Threat feed produced no indicators; skipping prune');
      }
      const report = await this.ingestIndicators(source.id, parsed.indicators, { prune });
      log.info({ ...report, rejected: parsed.rejected }, 'Threat feed synchronized');
      return { ...report, rejected: parsed.rejected };
    } catch (err: unknown) {
      log.error({ sourceId: source.id, err: errorMessage(err) }, 'Threat feed sync failed');
      return { sourceId: source.id, error: errorMessage(err) };
    }
  }

  /**
   * Upserts a source's indicators. With `prune`, attribution rows from this
   * source that were not seen in this run are removed, and indicators left
   * with no source are deactivated (and dropped from Redis).
   */
  async ingestIndicators(
    sourceId: string,
    rawIndicators: readonly NormalizedIndicator[],
    options: { prune?: boolean } = {},
  ): Promise<IngestReport> {
    const startedAt = this.now();
    const indicators = dedupeIndicators(rawIndicators);
    const report: IngestReport = {
      sourceId,
      received: indicators.length,
      created: 0,
      updated: 0,
      deactivated: 0,
      retroScansQueued: 0,
      pruned: Boolean(options.prune),
    };
    const touched = new Set<string>();
    const retroCandidates: string[] = [];

    for (const type of THREAT_INDICATOR_TYPES) {
      const ofType = indicators.filter((indicator) => indicator.type === type);
      for (const batch of chunk(ofType, DB_CHUNK)) {
        const existing = await this.prisma.threatIndicator.findMany({
          where: { type, value: { in: batch.map((indicator) => indicator.value) } },
          select: { id: true, value: true, severity: true, active: true },
        });
        const byValue = new Map(existing.map((row) => [row.value, row]));

        for (const indicator of batch) {
          const sourceData = {
            sourceId,
            externalId: indicator.externalId ?? null,
            severity: indicator.severity,
            confidence: indicator.confidence,
            category: indicator.category,
            label: indicator.label ?? null,
            lastSeenAt: startedAt,
          };
          const previous = byValue.get(indicator.value);

          if (!previous) {
            const created = await this.prisma.threatIndicator.create({
              data: {
                type,
                value: indicator.value,
                severity: indicator.severity,
                confidence: indicator.confidence,
                category: indicator.category,
                label: indicator.label ?? null,
                active: true,
                firstSeenAt: startedAt,
                lastSeenAt: startedAt,
                sources: { create: { ...sourceData, firstSeenAt: startedAt } },
              },
              select: { id: true },
            });
            report.created += 1;
            touched.add(created.id);
            if (this.meetsRetroThreshold(indicator.severity)) retroCandidates.push(created.id);
            continue;
          }

          await this.prisma.threatIndicatorSource.upsert({
            where: { indicatorId_sourceId: { indicatorId: previous.id, sourceId } },
            create: { ...sourceData, indicatorId: previous.id, firstSeenAt: startedAt },
            update: sourceData,
          });
          const aggregate = await this.recomputeAggregate(previous.id);
          report.updated += 1;
          touched.add(previous.id);

          const previousSeverity = isThreatSeverity(previous.severity) ? previous.severity : 'low';
          const wasEligible = previous.active && this.meetsRetroThreshold(previousSeverity);
          if (aggregate?.active && this.meetsRetroThreshold(aggregate.severity) && !wasEligible) {
            retroCandidates.push(previous.id);
          }
        }
      }
    }

    if (options.prune) {
      const stale = await this.prisma.threatIndicatorSource.findMany({
        where: { sourceId, lastSeenAt: { lt: startedAt } },
        select: { id: true, indicatorId: true },
      });
      if (stale.length > 0) {
        await this.prisma.threatIndicatorSource.deleteMany({
          where: { id: { in: stale.map((row) => row.id) } },
        });
        for (const indicatorId of new Set(stale.map((row) => row.indicatorId))) {
          const aggregate = await this.recomputeAggregate(indicatorId);
          if (aggregate && !aggregate.active) report.deactivated += 1;
          touched.add(indicatorId);
        }
      }
    }

    await this.syncRedis([...touched]);

    for (const indicatorId of retroCandidates) {
      if (await this.enqueueRetroScan(indicatorId)) {
        report.retroScansQueued += 1;
      } else {
        // Queue unreachable: scan inline so the back-scan is never lost.
        await this.runRetroactiveScan(indicatorId).catch((err: unknown) => {
          log.error({ indicatorId, err: errorMessage(err) }, 'Inline retroactive scan failed');
        });
      }
    }

    return report;
  }

  /** Recomputes an indicator's aggregate from its sources (max severity / confidence). */
  private async recomputeAggregate(indicatorId: string): Promise<AggregateResult | null> {
    const sources = await this.prisma.threatIndicatorSource.findMany({ where: { indicatorId } });
    if (sources.length === 0) {
      const row = await this.prisma.threatIndicator.update({
        where: { id: indicatorId },
        data: { active: false },
        select: { severity: true },
      });
      return { active: false, severity: isThreatSeverity(row.severity) ? row.severity : 'low' };
    }

    let top = sources[0];
    let confidence = 0;
    let lastSeenAt = sources[0].lastSeenAt;
    for (const source of sources) {
      const severity = isThreatSeverity(source.severity) ? source.severity : 'low';
      const topSeverity = isThreatSeverity(top.severity) ? top.severity : 'low';
      if (severityRank(severity) > severityRank(topSeverity)) top = source;
      confidence = Math.max(confidence, source.confidence);
      if (source.lastSeenAt > lastSeenAt) lastSeenAt = source.lastSeenAt;
    }
    const severity: ThreatSeverity = isThreatSeverity(top.severity) ? top.severity : 'low';

    await this.prisma.threatIndicator.update({
      where: { id: indicatorId },
      data: {
        active: true,
        severity,
        confidence,
        category: isThreatCategory(top.category) ? top.category : 'other',
        label: sources.find((source) => source.label)?.label ?? null,
        lastSeenAt,
      },
    });
    return { active: true, severity };
  }

  private meetsRetroThreshold(severity: ThreatSeverity): boolean {
    return severityRank(severity) >= severityRank(this.retroScanMinSeverity);
  }

  // ── Redis index ────────────────────────────────────────────────────────

  private redisReady(): boolean {
    const status = this.redis.status;
    if (status === 'ready') return true;
    if (status === 'wait') {
      // lazyConnect client that nothing has used yet: warm it for next time.
      this.redis.connect().catch(() => undefined);
    }
    return false;
  }

  private async loadHits(ids: readonly string[]): Promise<Array<ThreatIndicatorHit & { active: boolean }>> {
    const rows = [];
    for (const batch of chunk(ids, DB_CHUNK)) {
      rows.push(
        ...(await this.prisma.threatIndicator.findMany({
          where: { id: { in: batch } },
          include: { sources: { select: { sourceId: true } } },
        })),
      );
    }
    return rows
      .filter((row) => isThreatIndicatorType(row.type))
      .map((row) => ({
        id: row.id,
        type: row.type as ThreatIndicatorType,
        value: row.value,
        severity: isThreatSeverity(row.severity) ? row.severity : 'low',
        confidence: row.confidence,
        category: isThreatCategory(row.category) ? row.category : 'other',
        label: row.label,
        sources: row.sources.map((source) => source.sourceId).sort(),
        active: row.active,
      }));
  }

  /** Mirrors the given indicators' active state into Redis. DB stays the source of truth. */
  private async syncRedis(indicatorIds: readonly string[]): Promise<void> {
    if (indicatorIds.length === 0) return;
    try {
      const hits = await this.loadHits(indicatorIds);
      const pipeline = this.redis.pipeline();
      for (const hit of hits) {
        const { active, ...meta } = hit;
        if (active) {
          pipeline.sadd(threatIntelSetKey(hit.type), hit.value);
          pipeline.hset(META_KEY, metaField(hit.type, hit.value), JSON.stringify(meta));
        } else {
          pipeline.srem(threatIntelSetKey(hit.type), hit.value);
          pipeline.hdel(META_KEY, metaField(hit.type, hit.value));
        }
      }
      await pipeline.exec();
    } catch (err: unknown) {
      log.warn({ err: errorMessage(err), count: indicatorIds.length }, 'Threat-intel Redis index update failed');
    }
  }

  /**
   * Rebuilds the Redis sets from PostgreSQL (worker start-up / recovery).
   * Builds into temporary keys and swaps them in with RENAME so lookups never
   * see a half-built index.
   */
  async rebuildRedisIndex(): Promise<number> {
    const stamp = this.now().getTime();
    const tmpSet = (type: ThreatIndicatorType) => `${threatIntelSetKey(type)}:rebuild:${stamp}`;
    const tmpMeta = `${META_KEY}:rebuild:${stamp}`;
    const counts = new Map<ThreatIndicatorType, number>();
    let total = 0;
    let cursor: string | undefined;

    for (;;) {
      const page = await this.prisma.threatIndicator.findMany({
        where: { active: true },
        orderBy: { id: 'asc' },
        take: 1000,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        include: { sources: { select: { sourceId: true } } },
      });
      if (page.length === 0) break;

      const pipeline = this.redis.pipeline();
      for (const row of page) {
        if (!isThreatIndicatorType(row.type)) continue;
        pipeline.sadd(tmpSet(row.type), row.value);
        pipeline.hset(
          tmpMeta,
          metaField(row.type, row.value),
          JSON.stringify({
            id: row.id,
            type: row.type,
            value: row.value,
            severity: row.severity,
            confidence: row.confidence,
            category: row.category,
            label: row.label,
            sources: row.sources.map((source) => source.sourceId).sort(),
          }),
        );
        counts.set(row.type, (counts.get(row.type) ?? 0) + 1);
        total += 1;
      }
      await pipeline.exec();
      cursor = page[page.length - 1].id;
      if (page.length < 1000) break;
    }

    const swap = this.redis.multi();
    for (const type of THREAT_INDICATOR_TYPES) {
      if (counts.get(type)) swap.rename(tmpSet(type), threatIntelSetKey(type));
      else swap.del(threatIntelSetKey(type));
    }
    if (total > 0) swap.rename(tmpMeta, META_KEY);
    else swap.del(META_KEY);
    await swap.exec();

    log.info({ total }, 'Threat-intel Redis index rebuilt');
    return total;
  }

  // ── Lookups ────────────────────────────────────────────────────────────

  /**
   * Real-time lookup for Stellar addresses: one pipelined round trip of
   * SISMEMBER calls (O(1) each). Returns an empty map, without touching the
   * network, when Redis is not connected — ingestion must never wait on this.
   */
  async lookupAddresses(addresses: readonly string[]): Promise<Map<string, ThreatIndicatorHit>> {
    const hits = new Map<string, ThreatIndicatorHit>();
    const candidates: Array<{ address: string; type: ThreatIndicatorType }> = [];
    for (const raw of new Set(addresses)) {
      if (!raw || raw.length !== 56) continue;
      const address = raw.toUpperCase();
      if (address.startsWith('G')) candidates.push({ address, type: 'stellar_account' });
      else if (address.startsWith('C')) candidates.push({ address, type: 'soroban_contract' });
    }
    if (candidates.length === 0 || !this.redisReady()) return hits;

    const membership = this.redis.pipeline();
    for (const candidate of candidates) membership.sismember(threatIntelSetKey(candidate.type), candidate.address);
    const results = (await membership.exec()) ?? [];
    const matched = candidates.filter((_, index) => {
      const [err, value] = results[index] ?? [null, 0];
      return !err && Number(value) === 1;
    });
    if (matched.length === 0) return hits;

    const metaResults = await this.redis.hmget(
      META_KEY,
      ...matched.map((candidate) => metaField(candidate.type, candidate.address)),
    );
    for (const [index, candidate] of matched.entries()) {
      const hit = this.parseMeta(metaResults[index]) ?? (await this.lookupInDatabase(candidate.type, candidate.address));
      if (hit) hits.set(candidate.address, hit);
    }
    return hits;
  }

  /** Authoritative lookup of any indicator value (API / non-hot paths). */
  async lookup(rawValue: string, rawType?: string): Promise<ThreatIndicatorHit | null> {
    const type = rawType ? (isThreatIndicatorType(rawType) ? rawType : null) : detectIndicatorType(rawValue);
    if (!type) return null;
    const value = normalizeIndicatorValue(type, rawValue);
    return value ? this.lookupInDatabase(type, value) : null;
  }

  /** True when a home_domain (or URL) is a known malicious host. */
  async isMaliciousHomeDomain(host: string): Promise<ThreatIndicatorHit | null> {
    const value = normalizeIndicatorValue('home_domain', host);
    if (!value) return null;
    if (this.redisReady()) {
      try {
        const member = await this.redis.sismember(threatIntelSetKey('home_domain'), value);
        if (Number(member) !== 1) return null;
        const meta = await this.redis.hget(META_KEY, metaField('home_domain', value));
        return this.parseMeta(meta) ?? (await this.lookupInDatabase('home_domain', value));
      } catch (err: unknown) {
        log.warn({ err: errorMessage(err) }, 'Threat-intel Redis domain lookup failed; using database');
      }
    }
    return this.lookupInDatabase('home_domain', value);
  }

  private async lookupInDatabase(type: ThreatIndicatorType, value: string): Promise<ThreatIndicatorHit | null> {
    const row = await this.prisma.threatIndicator.findUnique({
      where: { type_value: { type, value } },
      include: { sources: { select: { sourceId: true } } },
    });
    if (!row || !row.active) return null;
    return {
      id: row.id,
      type,
      value: row.value,
      severity: isThreatSeverity(row.severity) ? row.severity : 'low',
      confidence: row.confidence,
      category: isThreatCategory(row.category) ? row.category : 'other',
      label: row.label,
      sources: row.sources.map((source) => source.sourceId).sort(),
    };
  }

  private parseMeta(raw: string | null | undefined): ThreatIndicatorHit | null {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<ThreatIndicatorHit>;
      if (
        typeof parsed.id !== 'string' ||
        !isThreatIndicatorType(parsed.type) ||
        typeof parsed.value !== 'string' ||
        !isThreatSeverity(parsed.severity)
      ) {
        return null;
      }
      return {
        id: parsed.id,
        type: parsed.type,
        value: parsed.value,
        severity: parsed.severity,
        confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0,
        category: isThreatCategory(parsed.category) ? parsed.category : 'other',
        label: typeof parsed.label === 'string' ? parsed.label : null,
        sources: Array.isArray(parsed.sources) ? parsed.sources.filter((s): s is string => typeof s === 'string') : [],
      };
    } catch {
      return null;
    }
  }

  // ── Exposure detection ─────────────────────────────────────────────────

  /**
   * Real-time hook for payment ingestion: checks both counterparties of a
   * newly ingested payment and emits THREAT_INTEL_MATCH alerts for hits.
   */
  async checkPaymentExposure(input: PaymentExposureInput): Promise<ThreatIntelAlertDetails[]> {
    const addresses = [input.fromAddress, input.toAddress ?? ''].filter(Boolean);
    const hits = await this.lookupAddresses(addresses);
    if (hits.size === 0) return [];

    const walletRow = await this.prisma.wallet.findUnique({
      where: { id: input.walletId },
      select: { id: true, userId: true, workspaceId: true, publicKey: true },
    });
    if (!walletRow) return [];

    const payment: MatchPayment = {
      id: input.paymentId,
      txHash: input.txHash,
      amount: String(input.amount),
      asset: input.asset,
      assetIssuer: input.assetIssuer ?? null,
      fromAddress: input.fromAddress,
      receivedAt: input.receivedAt,
    };

    const emitted: ThreatIntelAlertDetails[] = [];
    for (const [address, hit] of hits) {
      const role = address === walletRow.publicKey.toUpperCase() ? 'wallet' : 'counterparty';
      const details = await this.emitMatch(hit, walletRow, payment, address, role, 'realtime');
      if (details) emitted.push(details);
    }
    return emitted;
  }

  /**
   * Back-scans the last N days of payments for a (new) indicator: payments
   * sent by it to any watched wallet, and payments of a watched wallet that is
   * itself the indicator. Each (indicator, wallet, tx) alerts at most once.
   */
  async runRetroactiveScan(indicatorId: string): Promise<RetroScanReport> {
    const [hit] = await this.loadHits([indicatorId]);
    if (!hit) return { indicatorId, scanned: 0, matches: 0, skipped: 'not_found' };
    if (!hit.active) return { indicatorId, scanned: 0, matches: 0, skipped: 'inactive' };
    if (hit.type === 'home_domain') {
      // Payments carry no home_domain; domain exposure is checked at lookup time.
      return { indicatorId, scanned: 0, matches: 0, skipped: 'unsupported_type' };
    }

    const since = new Date(this.now().getTime() - this.retroScanDays * 24 * 60 * 60 * 1000);
    const paymentSelect = {
      id: true,
      txHash: true,
      walletId: true,
      amount: true,
      asset: true,
      assetIssuer: true,
      fromAddress: true,
      receivedAt: true,
      wallet: { select: { id: true, userId: true, workspaceId: true, publicKey: true, deletedAt: true } },
    } as const;

    let scanned = 0;
    let matches = 0;

    const scan = async (where: { fromAddress?: string; walletId?: string }, role: 'counterparty' | 'wallet') => {
      let cursor: string | undefined;
      while (matches < RETRO_MAX_MATCHES) {
        const page = await this.prisma.payment.findMany({
          where: { ...where, receivedAt: { gte: since } },
          orderBy: { id: 'asc' },
          take: RETRO_PAGE_SIZE,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          select: paymentSelect,
        });
        for (const row of page) {
          scanned += 1;
          if (!row.wallet || row.wallet.deletedAt) continue;
          const details = await this.emitMatch(
            hit,
            row.wallet,
            {
              id: row.id,
              txHash: row.txHash,
              amount: String(row.amount),
              asset: row.asset,
              assetIssuer: row.assetIssuer,
              fromAddress: row.fromAddress,
              receivedAt: row.receivedAt,
            },
            hit.value,
            role,
            'retroactive',
          );
          if (details) matches += 1;
        }
        if (page.length < RETRO_PAGE_SIZE) break;
        cursor = page[page.length - 1].id;
      }
    };

    await scan({ fromAddress: hit.value }, 'counterparty');

    const watched = await this.prisma.wallet.findMany({
      where: { publicKey: hit.value, deletedAt: null },
      select: { id: true },
    });
    for (const wallet of watched) {
      await scan({ walletId: wallet.id }, 'wallet');
    }

    if (matches >= RETRO_MAX_MATCHES) {
      log.warn({ indicatorId, matches }, 'Retroactive threat-intel scan hit its match cap');
    }
    log.info({ indicatorId, scanned, matches, days: this.retroScanDays }, 'Retroactive threat-intel scan finished');
    return { indicatorId, scanned, matches };
  }

  private async emitMatch(
    hit: ThreatIndicatorHit,
    wallet: MatchWallet,
    payment: MatchPayment,
    matchedAddress: string,
    matchedRole: 'counterparty' | 'wallet',
    origin: 'realtime' | 'retroactive',
  ): Promise<ThreatIntelAlertDetails | null> {
    try {
      await this.prisma.threatIntelMatch.create({
        data: {
          indicatorId: hit.id,
          walletId: wallet.id,
          workspaceId: wallet.workspaceId,
          paymentId: payment.id,
          txHash: payment.txHash,
          matchedAddress,
          matchedRole,
          origin,
          severity: hit.severity,
        },
      });
    } catch (err: unknown) {
      if (isUniqueViolation(err)) return null; // already alerted for this (indicator, wallet, tx)
      throw err;
    }

    const details: ThreatIntelAlertDetails = {
      alertType: THREAT_INTEL_ALERT_TYPE,
      indicatorId: hit.id,
      indicatorType: hit.type,
      matchedAddress,
      matchedRole,
      severity: hit.severity,
      confidence: hit.confidence,
      category: hit.category,
      label: hit.label,
      sources: hit.sources,
      origin,
      detectedAt: this.now().toISOString(),
    };

    log.warn(
      { walletId: wallet.id, txHash: payment.txHash, matchedAddress, severity: hit.severity, origin },
      'Threat-intel indicator matched a watched wallet payment',
    );

    await this.enqueueAlert({
      paymentId: payment.id,
      txHash: payment.txHash,
      walletId: wallet.id,
      amount: payment.amount,
      asset: payment.asset,
      assetIssuer: payment.assetIssuer,
      fromAddress: payment.fromAddress,
      receivedAt: payment.receivedAt.toISOString(),
      severity: hit.severity,
      alertType: THREAT_INTEL_ALERT_TYPE,
      threatIntel: details,
    });

    const recipients = new Set<string>([wallet.userId]);
    if (wallet.workspaceId) {
      const members = await this.prisma.workspaceMember.findMany({
        where: { workspaceId: wallet.workspaceId, status: 'active' },
        select: { userId: true },
      });
      members.forEach((member) => recipients.add(member.userId));
    }
    for (const userId of recipients) {
      await this.publishAlert({
        userId,
        event: 'security.threat_intel_match',
        severity: hit.severity.toUpperCase(),
        walletId: wallet.id,
        payload: { ...details, txHash: payment.txHash, paymentId: payment.id },
      });
    }

    return details;
  }

  async listIndicators(filter: { type?: string; severity?: string; active?: boolean; limit?: number } = {}) {
    return this.prisma.threatIndicator.findMany({
      where: {
        ...(filter.type ? { type: filter.type } : {}),
        ...(filter.severity ? { severity: filter.severity } : {}),
        ...(filter.active === undefined ? {} : { active: filter.active }),
      },
      orderBy: { lastSeenAt: 'desc' },
      take: Math.min(Math.max(filter.limit ?? 100, 1), 500),
      include: { sources: true },
    });
  }
}

export const threatIntelService = new ThreatIntelService();
