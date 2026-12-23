import { randomUUID } from 'node:crypto';
import { prisma } from '../../lib/prisma';
import { createLogger } from '../../lib/logger';
import {
  type NormalizedSep1Metadata,
  SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE,
  type Sep1MetadataObservation,
  type Sep1RetrievalStatus,
  Sep1TomlCrawler,
} from './sep1-crawler.service';

const log = createLogger({ module: 'Sep1DriftHistory' });

export const DEFAULT_STALE_AFTER_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_ASSETS_PER_PASS = 50;
export const DEFAULT_MAX_CONCURRENCY = 5;

export type Sep1ChangeType =
  | 'INITIAL_SNAPSHOT'
  | 'DOMAIN_CHANGED'
  | 'METADATA_CHANGED'
  | 'ASSET_DELISTED'
  | 'ISSUER_MISMATCH'
  | 'FETCH_FAILED'
  | 'STALE_METADATA';

export interface Sep1SnapshotRecord {
  id: string;
  assetCode: string;
  issuer: string;
  issuerDomain: string | null;
  sourceUrl: string | null;
  retrievalStatus: Sep1RetrievalStatus;
  trustNotice: string;
  unverifiedExternalContent: true;
  stale: boolean;
  normalizedFields: NormalizedSep1Metadata | null;
  contentHash: string | null;
  errorMessage: string | null;
  fetchedAt: Date;
}

export interface Sep1ChangeEventRecord {
  id: string;
  assetCode: string;
  issuer: string;
  issuerDomain: string | null;
  sourceUrl: string | null;
  changeType: Sep1ChangeType;
  material: boolean;
  previousContentHash: string | null;
  newContentHash: string | null;
  previousFields: NormalizedSep1Metadata | null;
  newFields: NormalizedSep1Metadata | null;
  changedFields: string[];
  dedupeKey: string;
  trustNotice: string;
  unverifiedExternalContent: true;
  observedAt: Date;
}

export interface Sep1DriftSubscriptionRecord {
  id: string;
  workspaceId: string;
  assetCode: string;
  issuer: string;
  notifyOnMaterialChange: boolean;
  notifyOnFetchFailure: boolean;
  notifyOnStale: boolean;
  staleAfterMs: number;
  enabled: boolean;
}

export interface Sep1DriftAlertPayload {
  event: 'sep1.metadata.drift';
  workspaceId: string;
  assetCode: string;
  issuer: string;
  issuerDomain: string | null;
  sourceUrl: string | null;
  changeType: Sep1ChangeType;
  material: boolean;
  changedFields: string[];
  previousContentHash: string | null;
  newContentHash: string | null;
  dedupeKey: string;
  observedAt: string;
  unverifiedExternalContent: true;
  trustNotice: string;
}

export type Sep1DriftAlertDispatcher = (alert: Sep1DriftAlertPayload) => Promise<void> | void;

export interface Sep1DriftStore {
  getLatestSnapshot(assetCode: string, issuer: string): Promise<Sep1SnapshotRecord | null>;
  getLatestSuccessfulSnapshot(assetCode: string, issuer: string): Promise<Sep1SnapshotRecord | null>;
  saveSnapshot(snapshot: Omit<Sep1SnapshotRecord, 'id'>): Promise<Sep1SnapshotRecord>;
  markSnapshotStale(snapshotId: string): Promise<void>;
  recordChangeEventIfNew(
    event: Omit<Sep1ChangeEventRecord, 'id'>,
  ): Promise<{ created: boolean; record: Sep1ChangeEventRecord }>;
  listSnapshots(assetCode: string, issuer: string, limit?: number): Promise<Sep1SnapshotRecord[]>;
  listChangeEvents(
    assetCode: string,
    issuer: string,
    limit?: number,
  ): Promise<Sep1ChangeEventRecord[]>;
  upsertSubscription(
    input: Omit<Sep1DriftSubscriptionRecord, 'id'>,
  ): Promise<Sep1DriftSubscriptionRecord>;
  listSubscriptionsForAsset(
    assetCode: string,
    issuer: string,
  ): Promise<Sep1DriftSubscriptionRecord[]>;
  listSubscriptionsForWorkspace(workspaceId: string): Promise<Sep1DriftSubscriptionRecord[]>;
}

/**
 * Computes field-level diffs between two normalized SEP-1 metadata snapshots.
 */
export function diffNormalizedSep1Metadata(
  previous: NormalizedSep1Metadata | null,
  next: NormalizedSep1Metadata | null,
): string[] {
  if (!previous && !next) return [];
  if (!previous && next) return Object.keys(next).sort();
  if (previous && !next) return Object.keys(previous).sort();
  const keys = Array.from(
    new Set([...Object.keys(previous!), ...Object.keys(next!)]),
  ).sort() as Array<keyof NormalizedSep1Metadata>;
  return keys.filter((key) => previous![key] !== next![key]);
}

export function buildSep1ChangeDedupeKey(parts: {
  assetCode: string;
  issuer: string;
  changeType: Sep1ChangeType;
  previousContentHash: string | null;
  newContentHash: string | null;
  retrievalStatus?: Sep1RetrievalStatus;
}): string {
  return [
    parts.assetCode,
    parts.issuer,
    parts.changeType,
    parts.previousContentHash ?? 'none',
    parts.newContentHash ?? parts.retrievalStatus ?? 'none',
  ].join('|');
}

export class InMemorySep1DriftStore implements Sep1DriftStore {
  private readonly snapshots: Sep1SnapshotRecord[] = [];
  private readonly eventsByDedupeKey = new Map<string, Sep1ChangeEventRecord>();
  private readonly events: Sep1ChangeEventRecord[] = [];
  private readonly subscriptions = new Map<string, Sep1DriftSubscriptionRecord>();

  async getLatestSnapshot(assetCode: string, issuer: string): Promise<Sep1SnapshotRecord | null> {
    const matching = this.snapshots
      .filter((s) => s.assetCode === assetCode && s.issuer === issuer)
      .sort((a, b) => b.fetchedAt.getTime() - a.fetchedAt.getTime());
    return matching[0] ?? null;
  }

  async getLatestSuccessfulSnapshot(
    assetCode: string,
    issuer: string,
  ): Promise<Sep1SnapshotRecord | null> {
    const matching = this.snapshots
      .filter(
        (s) => s.assetCode === assetCode && s.issuer === issuer && s.retrievalStatus === 'OK',
      )
      .sort((a, b) => b.fetchedAt.getTime() - a.fetchedAt.getTime());
    return matching[0] ?? null;
  }

  async saveSnapshot(snapshot: Omit<Sep1SnapshotRecord, 'id'>): Promise<Sep1SnapshotRecord> {
    const record: Sep1SnapshotRecord = { id: randomUUID(), ...snapshot };
    this.snapshots.push(record);
    return record;
  }

  async markSnapshotStale(snapshotId: string): Promise<void> {
    const found = this.snapshots.find((s) => s.id === snapshotId);
    if (found) found.stale = true;
  }

  async recordChangeEventIfNew(
    event: Omit<Sep1ChangeEventRecord, 'id'>,
  ): Promise<{ created: boolean; record: Sep1ChangeEventRecord }> {
    const existing = this.eventsByDedupeKey.get(event.dedupeKey);
    if (existing) {
      return { created: false, record: existing };
    }
    const record: Sep1ChangeEventRecord = { id: randomUUID(), ...event };
    this.eventsByDedupeKey.set(event.dedupeKey, record);
    this.events.push(record);
    return { created: true, record };
  }

  async listSnapshots(assetCode: string, issuer: string, limit = 50): Promise<Sep1SnapshotRecord[]> {
    return this.snapshots
      .filter((s) => s.assetCode === assetCode && s.issuer === issuer)
      .sort((a, b) => b.fetchedAt.getTime() - a.fetchedAt.getTime())
      .slice(0, limit);
  }

  async listChangeEvents(
    assetCode: string,
    issuer: string,
    limit = 50,
  ): Promise<Sep1ChangeEventRecord[]> {
    return this.events
      .filter((e) => e.assetCode === assetCode && e.issuer === issuer)
      .sort((a, b) => b.observedAt.getTime() - a.observedAt.getTime())
      .slice(0, limit);
  }

  async upsertSubscription(
    input: Omit<Sep1DriftSubscriptionRecord, 'id'>,
  ): Promise<Sep1DriftSubscriptionRecord> {
    const key = `${input.workspaceId}|${input.assetCode}|${input.issuer}`;
    const existing = this.subscriptions.get(key);
    const record: Sep1DriftSubscriptionRecord = {
      id: existing?.id ?? randomUUID(),
      ...input,
    };
    this.subscriptions.set(key, record);
    return record;
  }

  async listSubscriptionsForAsset(
    assetCode: string,
    issuer: string,
  ): Promise<Sep1DriftSubscriptionRecord[]> {
    return [...this.subscriptions.values()].filter(
      (s) => s.enabled && s.assetCode === assetCode && s.issuer === issuer,
    );
  }

  async listSubscriptionsForWorkspace(workspaceId: string): Promise<Sep1DriftSubscriptionRecord[]> {
    return [...this.subscriptions.values()].filter((s) => s.workspaceId === workspaceId);
  }
}

type PrismaDynamic = typeof prisma & {
  sep1MetadataSnapshot?: {
    findFirst: (args: unknown) => Promise<Record<string, unknown> | null>;
    findMany: (args: unknown) => Promise<Array<Record<string, unknown>>>;
    create: (args: unknown) => Promise<Record<string, unknown>>;
    update: (args: unknown) => Promise<Record<string, unknown>>;
  };
  sep1MetadataChangeEvent?: {
    findUnique: (args: unknown) => Promise<Record<string, unknown> | null>;
    findMany: (args: unknown) => Promise<Array<Record<string, unknown>>>;
    create: (args: unknown) => Promise<Record<string, unknown>>;
  };
  sep1DriftSubscription?: {
    upsert: (args: unknown) => Promise<Record<string, unknown>>;
    findMany: (args: unknown) => Promise<Array<Record<string, unknown>>>;
  };
};

function mapSnapshotRow(row: Record<string, unknown>): Sep1SnapshotRecord {
  return {
    id: String(row.id),
    assetCode: String(row.assetCode),
    issuer: String(row.issuer),
    issuerDomain: (row.issuerDomain as string | null) ?? null,
    sourceUrl: (row.sourceUrl as string | null) ?? null,
    retrievalStatus: row.retrievalStatus as Sep1RetrievalStatus,
    trustNotice: String(row.trustNotice ?? SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE),
    unverifiedExternalContent: true,
    stale: Boolean(row.stale),
    normalizedFields: (row.normalizedFields as NormalizedSep1Metadata | null) ?? null,
    contentHash: (row.contentHash as string | null) ?? null,
    errorMessage: (row.errorMessage as string | null) ?? null,
    fetchedAt: row.fetchedAt instanceof Date ? row.fetchedAt : new Date(String(row.fetchedAt)),
  };
}

function mapChangeEventRow(row: Record<string, unknown>): Sep1ChangeEventRecord {
  return {
    id: String(row.id),
    assetCode: String(row.assetCode),
    issuer: String(row.issuer),
    issuerDomain: (row.issuerDomain as string | null) ?? null,
    sourceUrl: (row.sourceUrl as string | null) ?? null,
    changeType: row.changeType as Sep1ChangeType,
    material: Boolean(row.material),
    previousContentHash: (row.previousContentHash as string | null) ?? null,
    newContentHash: (row.newContentHash as string | null) ?? null,
    previousFields: (row.previousFields as NormalizedSep1Metadata | null) ?? null,
    newFields: (row.newFields as NormalizedSep1Metadata | null) ?? null,
    changedFields: Array.isArray(row.changedFields) ? (row.changedFields as string[]) : [],
    dedupeKey: String(row.dedupeKey),
    trustNotice: String(row.trustNotice ?? SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE),
    unverifiedExternalContent: true,
    observedAt: row.observedAt instanceof Date ? row.observedAt : new Date(String(row.observedAt)),
  };
}

function mapSubscriptionRow(row: Record<string, unknown>): Sep1DriftSubscriptionRecord {
  return {
    id: String(row.id),
    workspaceId: String(row.workspaceId),
    assetCode: String(row.assetCode),
    issuer: String(row.issuer),
    notifyOnMaterialChange: Boolean(row.notifyOnMaterialChange),
    notifyOnFetchFailure: Boolean(row.notifyOnFetchFailure),
    notifyOnStale: Boolean(row.notifyOnStale),
    staleAfterMs: Number(row.staleAfterMs ?? DEFAULT_STALE_AFTER_MS),
    enabled: Boolean(row.enabled),
  };
}

export class PrismaSep1DriftStore implements Sep1DriftStore {
  private readonly db = prisma as PrismaDynamic;

  async getLatestSnapshot(assetCode: string, issuer: string): Promise<Sep1SnapshotRecord | null> {
    if (!this.db.sep1MetadataSnapshot) return null;
    const row = await this.db.sep1MetadataSnapshot.findFirst({
      where: { assetCode, issuer },
      orderBy: { fetchedAt: 'desc' },
    });
    return row ? mapSnapshotRow(row) : null;
  }

  async getLatestSuccessfulSnapshot(
    assetCode: string,
    issuer: string,
  ): Promise<Sep1SnapshotRecord | null> {
    if (!this.db.sep1MetadataSnapshot) return null;
    const row = await this.db.sep1MetadataSnapshot.findFirst({
      where: { assetCode, issuer, retrievalStatus: 'OK' },
      orderBy: { fetchedAt: 'desc' },
    });
    return row ? mapSnapshotRow(row) : null;
  }

  async saveSnapshot(snapshot: Omit<Sep1SnapshotRecord, 'id'>): Promise<Sep1SnapshotRecord> {
    if (!this.db.sep1MetadataSnapshot) {
      return { id: randomUUID(), ...snapshot };
    }
    const row = await this.db.sep1MetadataSnapshot.create({
      data: {
        assetCode: snapshot.assetCode,
        issuer: snapshot.issuer,
        issuerDomain: snapshot.issuerDomain,
        sourceUrl: snapshot.sourceUrl,
        retrievalStatus: snapshot.retrievalStatus,
        trustNotice: snapshot.trustNotice,
        stale: snapshot.stale,
        normalizedFields: snapshot.normalizedFields ?? undefined,
        contentHash: snapshot.contentHash,
        errorMessage: snapshot.errorMessage,
        fetchedAt: snapshot.fetchedAt,
      },
    });
    return mapSnapshotRow(row);
  }

  async markSnapshotStale(snapshotId: string): Promise<void> {
    if (!this.db.sep1MetadataSnapshot) return;
    await this.db.sep1MetadataSnapshot.update({
      where: { id: snapshotId },
      data: { stale: true },
    });
  }

  async recordChangeEventIfNew(
    event: Omit<Sep1ChangeEventRecord, 'id'>,
  ): Promise<{ created: boolean; record: Sep1ChangeEventRecord }> {
    if (!this.db.sep1MetadataChangeEvent) {
      return { created: true, record: { id: randomUUID(), ...event } };
    }
    const existing = await this.db.sep1MetadataChangeEvent.findUnique({
      where: { dedupeKey: event.dedupeKey },
    });
    if (existing) {
      return { created: false, record: mapChangeEventRow(existing) };
    }
    const created = await this.db.sep1MetadataChangeEvent.create({
      data: {
        assetCode: event.assetCode,
        issuer: event.issuer,
        issuerDomain: event.issuerDomain,
        sourceUrl: event.sourceUrl,
        changeType: event.changeType,
        material: event.material,
        previousContentHash: event.previousContentHash,
        newContentHash: event.newContentHash,
        previousFields: event.previousFields ?? undefined,
        newFields: event.newFields ?? undefined,
        changedFields: event.changedFields,
        dedupeKey: event.dedupeKey,
        trustNotice: event.trustNotice,
        observedAt: event.observedAt,
      },
    });
    return { created: true, record: mapChangeEventRow(created) };
  }

  async listSnapshots(assetCode: string, issuer: string, limit = 50): Promise<Sep1SnapshotRecord[]> {
    if (!this.db.sep1MetadataSnapshot) return [];
    const rows = await this.db.sep1MetadataSnapshot.findMany({
      where: { assetCode, issuer },
      orderBy: { fetchedAt: 'desc' },
      take: limit,
    });
    return rows.map(mapSnapshotRow);
  }

  async listChangeEvents(
    assetCode: string,
    issuer: string,
    limit = 50,
  ): Promise<Sep1ChangeEventRecord[]> {
    if (!this.db.sep1MetadataChangeEvent) return [];
    const rows = await this.db.sep1MetadataChangeEvent.findMany({
      where: { assetCode, issuer },
      orderBy: { observedAt: 'desc' },
      take: limit,
    });
    return rows.map(mapChangeEventRow);
  }

  async upsertSubscription(
    input: Omit<Sep1DriftSubscriptionRecord, 'id'>,
  ): Promise<Sep1DriftSubscriptionRecord> {
    if (!this.db.sep1DriftSubscription) {
      return { id: randomUUID(), ...input };
    }
    const row = await this.db.sep1DriftSubscription.upsert({
      where: {
        workspaceId_assetCode_issuer: {
          workspaceId: input.workspaceId,
          assetCode: input.assetCode,
          issuer: input.issuer,
        },
      },
      create: input,
      update: {
        notifyOnMaterialChange: input.notifyOnMaterialChange,
        notifyOnFetchFailure: input.notifyOnFetchFailure,
        notifyOnStale: input.notifyOnStale,
        staleAfterMs: input.staleAfterMs,
        enabled: input.enabled,
      },
    });
    return mapSubscriptionRow(row);
  }

  async listSubscriptionsForAsset(
    assetCode: string,
    issuer: string,
  ): Promise<Sep1DriftSubscriptionRecord[]> {
    if (!this.db.sep1DriftSubscription) return [];
    const rows = await this.db.sep1DriftSubscription.findMany({
      where: { assetCode, issuer, enabled: true },
    });
    return rows.map(mapSubscriptionRow);
  }

  async listSubscriptionsForWorkspace(workspaceId: string): Promise<Sep1DriftSubscriptionRecord[]> {
    if (!this.db.sep1DriftSubscription) return [];
    const rows = await this.db.sep1DriftSubscription.findMany({
      where: { workspaceId },
    });
    return rows.map(mapSubscriptionRow);
  }
}

export interface WatchedSep1Asset {
  assetCode: string;
  issuer: string;
}

export interface Sep1DriftServiceOptions {
  staleAfterMs?: number;
  maxAssetsPerPass?: number;
  maxConcurrency?: number;
  now?: () => number;
  dispatchAlert?: Sep1DriftAlertDispatcher;
}

export interface Sep1PollOutcome {
  observation: Sep1MetadataObservation;
  snapshot: Sep1SnapshotRecord;
  changeEvent: Sep1ChangeEventRecord | null;
  staleEvent: Sep1ChangeEventRecord | null;
  alertsSent: number;
}

export interface Sep1AssetHistoryResponse {
  assetCode: string;
  issuer: string;
  unverifiedExternalContent: true;
  trustNotice: string;
  latestSnapshot: Sep1SnapshotRecord | null;
  latestSuccessfulSnapshot: Sep1SnapshotRecord | null;
  isStale: boolean;
  snapshots: Sep1SnapshotRecord[];
  changeEvents: Sep1ChangeEventRecord[];
}

export class Sep1DriftHistoryService {
  private readonly staleAfterMs: number;
  private readonly maxAssetsPerPass: number;
  private readonly maxConcurrency: number;
  private readonly now: () => number;
  private readonly dispatchAlert: Sep1DriftAlertDispatcher;

  constructor(
    private readonly crawler: Sep1TomlCrawler,
    private readonly store: Sep1DriftStore,
    options: Sep1DriftServiceOptions = {},
  ) {
    this.staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    this.maxAssetsPerPass = options.maxAssetsPerPass ?? DEFAULT_MAX_ASSETS_PER_PASS;
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
    this.now = options.now ?? Date.now;
    this.dispatchAlert = options.dispatchAlert ?? (() => {});
  }

  /**
   * Polls a single watched asset, persists a timestamped snapshot with content hash,
   * emits a deduplicated change or failure event if applicable, marks stale metadata,
   * and notifies subscribed workspaces without duplicating alerts on retries.
   */
  async pollAsset(assetCode: string, issuer: string): Promise<Sep1PollOutcome> {
    const prevSuccess = await this.store.getLatestSuccessfulSnapshot(assetCode, issuer);
    const observation = await this.crawler.inspectAsset(assetCode, issuer);
    const fetchedAt = new Date(observation.fetchedAt);

    let stale = false;
    if (observation.retrievalStatus !== 'OK' && prevSuccess) {
      stale = observation.fetchedAt - prevSuccess.fetchedAt.getTime() >= this.staleAfterMs;
    }

    const snapshot = await this.store.saveSnapshot({
      assetCode,
      issuer,
      issuerDomain: observation.issuerDomain,
      sourceUrl: observation.sourceUrl,
      retrievalStatus: observation.retrievalStatus,
      trustNotice: SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE,
      unverifiedExternalContent: true,
      stale,
      normalizedFields: observation.normalizedFields,
      contentHash: observation.contentHash,
      errorMessage: observation.errorMessage,
      fetchedAt,
    });

    let changeEvent: Sep1ChangeEventRecord | null = null;
    let staleEvent: Sep1ChangeEventRecord | null = null;
    let alertsSent = 0;

    if (observation.retrievalStatus === 'OK' && observation.contentHash && observation.normalizedFields) {
      if (!prevSuccess) {
        const res = await this.store.recordChangeEventIfNew({
          assetCode,
          issuer,
          issuerDomain: observation.issuerDomain,
          sourceUrl: observation.sourceUrl,
          changeType: 'INITIAL_SNAPSHOT',
          material: false,
          previousContentHash: null,
          newContentHash: observation.contentHash,
          previousFields: null,
          newFields: observation.normalizedFields,
          changedFields: Object.keys(observation.normalizedFields).sort(),
          dedupeKey: buildSep1ChangeDedupeKey({
            assetCode,
            issuer,
            changeType: 'INITIAL_SNAPSHOT',
            previousContentHash: null,
            newContentHash: observation.contentHash,
          }),
          trustNotice: SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE,
          unverifiedExternalContent: true,
          observedAt: fetchedAt,
        });
        if (res.created) changeEvent = res.record;
      } else if (prevSuccess.contentHash !== observation.contentHash) {
        const changedFields = diffNormalizedSep1Metadata(
          prevSuccess.normalizedFields,
          observation.normalizedFields,
        );
        const domainChanged = prevSuccess.issuerDomain !== observation.issuerDomain;
        const changeType: Sep1ChangeType = domainChanged ? 'DOMAIN_CHANGED' : 'METADATA_CHANGED';
        const res = await this.store.recordChangeEventIfNew({
          assetCode,
          issuer,
          issuerDomain: observation.issuerDomain,
          sourceUrl: observation.sourceUrl,
          changeType,
          material: true,
          previousContentHash: prevSuccess.contentHash,
          newContentHash: observation.contentHash,
          previousFields: prevSuccess.normalizedFields,
          newFields: observation.normalizedFields,
          changedFields,
          dedupeKey: buildSep1ChangeDedupeKey({
            assetCode,
            issuer,
            changeType,
            previousContentHash: prevSuccess.contentHash,
            newContentHash: observation.contentHash,
          }),
          trustNotice: SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE,
          unverifiedExternalContent: true,
          observedAt: fetchedAt,
        });
        if (res.created) {
          changeEvent = res.record;
          alertsSent += await this.notifySubscribers(res.record);
        }
      }
    } else {
      // Distinguish structural delisting/issuer-mismatch from transient/malformed fetch failures.
      const changeType: Sep1ChangeType =
        observation.retrievalStatus === 'NOT_LISTED'
          ? 'ASSET_DELISTED'
          : observation.retrievalStatus === 'LISTED_FOR_OTHER_ISSUER'
            ? 'ISSUER_MISMATCH'
            : 'FETCH_FAILED';
      const material = changeType === 'ASSET_DELISTED' || changeType === 'ISSUER_MISMATCH';

      const res = await this.store.recordChangeEventIfNew({
        assetCode,
        issuer,
        issuerDomain: observation.issuerDomain,
        sourceUrl: observation.sourceUrl,
        changeType,
        material,
        previousContentHash: prevSuccess?.contentHash ?? null,
        newContentHash: null,
        previousFields: prevSuccess?.normalizedFields ?? null,
        newFields: null,
        changedFields: [],
        dedupeKey: buildSep1ChangeDedupeKey({
          assetCode,
          issuer,
          changeType,
          previousContentHash: prevSuccess?.contentHash ?? null,
          newContentHash: null,
          retrievalStatus: observation.retrievalStatus,
        }),
        trustNotice: SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE,
        unverifiedExternalContent: true,
        observedAt: fetchedAt,
      });
      if (res.created) {
        changeEvent = res.record;
        alertsSent += await this.notifySubscribers(res.record);
      }

      if (stale && prevSuccess) {
        await this.store.markSnapshotStale(prevSuccess.id);
        const staleRes = await this.store.recordChangeEventIfNew({
          assetCode,
          issuer,
          issuerDomain: prevSuccess.issuerDomain,
          sourceUrl: prevSuccess.sourceUrl,
          changeType: 'STALE_METADATA',
          material: false,
          previousContentHash: prevSuccess.contentHash,
          newContentHash: null,
          previousFields: prevSuccess.normalizedFields,
          newFields: null,
          changedFields: [],
          dedupeKey: buildSep1ChangeDedupeKey({
            assetCode,
            issuer,
            changeType: 'STALE_METADATA',
            previousContentHash: prevSuccess.contentHash,
            newContentHash: null,
          }),
          trustNotice: SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE,
          unverifiedExternalContent: true,
          observedAt: fetchedAt,
        });
        if (staleRes.created) {
          staleEvent = staleRes.record;
          alertsSent += await this.notifySubscribers(staleRes.record);
        }
      }
    }

    return { observation, snapshot, changeEvent, staleEvent, alertsSent };
  }

  /**
   * Bounded polling pass over watched assets, capping both total assets per pass
   * and concurrent in-flight fetches so external domains are never hammered.
   */
  async pollWatchedAssets(assets: readonly WatchedSep1Asset[]): Promise<Sep1PollOutcome[]> {
    const bounded = assets.slice(0, this.maxAssetsPerPass);
    const results: Sep1PollOutcome[] = [];
    for (let i = 0; i < bounded.length; i += this.maxConcurrency) {
      const batch = bounded.slice(i, i + this.maxConcurrency);
      const batchResults = await Promise.all(
        batch.map((asset) => this.pollAsset(asset.assetCode, asset.issuer)),
      );
      results.push(...batchResults);
    }
    return results;
  }

  async getAssetHistory(
    assetCode: string,
    issuer: string,
    limit = 50,
  ): Promise<Sep1AssetHistoryResponse> {
    const [latestSnapshot, latestSuccessfulSnapshot, snapshots, changeEvents] = await Promise.all([
      this.store.getLatestSnapshot(assetCode, issuer),
      this.store.getLatestSuccessfulSnapshot(assetCode, issuer),
      this.store.listSnapshots(assetCode, issuer, limit),
      this.store.listChangeEvents(assetCode, issuer, limit),
    ]);

    const isStale = Boolean(
      latestSnapshot?.stale ||
        (latestSuccessfulSnapshot &&
          this.now() - latestSuccessfulSnapshot.fetchedAt.getTime() >= this.staleAfterMs),
    );

    return {
      assetCode,
      issuer,
      unverifiedExternalContent: true,
      trustNotice: SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE,
      latestSnapshot,
      latestSuccessfulSnapshot,
      isStale,
      snapshots,
      changeEvents,
    };
  }

  async subscribeWorkspace(input: {
    workspaceId: string;
    assetCode: string;
    issuer: string;
    notifyOnMaterialChange?: boolean;
    notifyOnFetchFailure?: boolean;
    notifyOnStale?: boolean;
    staleAfterMs?: number;
    enabled?: boolean;
  }): Promise<Sep1DriftSubscriptionRecord> {
    return this.store.upsertSubscription({
      workspaceId: input.workspaceId,
      assetCode: input.assetCode,
      issuer: input.issuer,
      notifyOnMaterialChange: input.notifyOnMaterialChange ?? true,
      notifyOnFetchFailure: input.notifyOnFetchFailure ?? false,
      notifyOnStale: input.notifyOnStale ?? true,
      staleAfterMs: input.staleAfterMs ?? this.staleAfterMs,
      enabled: input.enabled ?? true,
    });
  }

  async listWorkspaceSubscriptions(workspaceId: string): Promise<Sep1DriftSubscriptionRecord[]> {
    return this.store.listSubscriptionsForWorkspace(workspaceId);
  }

  private async notifySubscribers(event: Sep1ChangeEventRecord): Promise<number> {
    const subs = await this.store.listSubscriptionsForAsset(event.assetCode, event.issuer);
    let sent = 0;

    for (const sub of subs) {
      const shouldSend =
        (event.material && sub.notifyOnMaterialChange) ||
        (event.changeType === 'FETCH_FAILED' && sub.notifyOnFetchFailure) ||
        (event.changeType === 'STALE_METADATA' && sub.notifyOnStale);

      if (!shouldSend) continue;

      const payload: Sep1DriftAlertPayload = {
        event: 'sep1.metadata.drift',
        workspaceId: sub.workspaceId,
        assetCode: event.assetCode,
        issuer: event.issuer,
        issuerDomain: event.issuerDomain,
        sourceUrl: event.sourceUrl,
        changeType: event.changeType,
        material: event.material,
        changedFields: event.changedFields,
        previousContentHash: event.previousContentHash,
        newContentHash: event.newContentHash,
        dedupeKey: event.dedupeKey,
        observedAt: event.observedAt.toISOString(),
        unverifiedExternalContent: true,
        trustNotice: SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE,
      };

      try {
        await this.dispatchAlert(payload);
        sent += 1;
      } catch (err) {
        log.warn(
          `Failed to dispatch SEP-1 drift alert for ${event.assetCode}:${event.issuer}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return sent;
  }
}
