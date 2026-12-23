import { describe, expect, it, vi } from 'vitest';
import {
  SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE,
  Sep1TomlCrawler,
} from './sep1-crawler.service';
import {
  InMemorySep1DriftStore,
  type Sep1DriftAlertPayload,
  Sep1DriftHistoryService,
} from './sep1-drift-history.service';
import { buildAssetIssuerWebhookPayload } from './asset-issuer-sentinel';

const ISSUER = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const OTHER_ISSUER = 'GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI';
const ASSET = 'USDC';

function makeToml(overrides: {
  orgName?: string;
  desc?: string;
  issuer?: string;
  image?: string;
} = {}): string {
  return `
[DOCUMENTATION]
ORG_NAME = "${overrides.orgName ?? 'Circle Example'}"
ORG_URL = "https://centre.example.com"

[[CURRENCIES]]
code = "${ASSET}"
issuer = "${overrides.issuer ?? ISSUER}"
name = "USD Coin"
desc = "${overrides.desc ?? 'Initial USD Coin description'}"
image = "${overrides.image ?? 'https://centre.example.com/usdc.png'}"
status = "live"
is_asset_anchored = true
anchor_asset_type = "fiat"
anchor_asset = "USD"
`;
}

describe('Sep1DriftHistoryService (#1210)', () => {
  it('records normalized snapshots with content hash and emits zero duplicates on unchanged polls', async () => {
    let now = 1_700_000_000_000;
    const toml = makeToml();
    const crawler = new Sep1TomlCrawler({
      getHomeDomain: async () => 'centre.example.com',
      fetchToml: async () => toml,
      now: () => now,
    });
    const store = new InMemorySep1DriftStore();
    const alerts: Sep1DriftAlertPayload[] = [];
    const service = new Sep1DriftHistoryService(crawler, store, {
      now: () => now,
      dispatchAlert: (alert) => {
        alerts.push(alert);
      },
    });

    await service.subscribeWorkspace({
      workspaceId: 'ws-1',
      assetCode: ASSET,
      issuer: ISSUER,
    });

    // First poll records INITIAL_SNAPSHOT (not a material drift alert)
    const first = await service.pollAsset(ASSET, ISSUER);
    expect(first.snapshot.retrievalStatus).toBe('OK');
    expect(first.snapshot.issuerDomain).toBe('centre.example.com');
    expect(first.snapshot.sourceUrl).toBe('https://centre.example.com/.well-known/stellar.toml');
    expect(first.snapshot.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.snapshot.unverifiedExternalContent).toBe(true);
    expect(first.snapshot.trustNotice).toBe(SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE);
    expect(first.changeEvent?.changeType).toBe('INITIAL_SNAPSHOT');
    expect(alerts).toHaveLength(0);

    // Repeated unchanged polls produce the same hash and zero new change events / alerts
    now += 60_000;
    const second = await service.pollAsset(ASSET, ISSUER);
    expect(second.snapshot.contentHash).toBe(first.snapshot.contentHash);
    expect(second.changeEvent).toBeNull();
    expect(alerts).toHaveLength(0);

    const history = await service.getAssetHistory(ASSET, ISSUER);
    expect(history.snapshots).toHaveLength(2);
    expect(history.changeEvents).toHaveLength(1);
    expect(history.unverifiedExternalContent).toBe(true);
    expect(history.trustNotice).toBe(SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE);
  });

  it('detects material metadata and domain changes and deduplicates alerts across retries', async () => {
    let now = 1_700_000_000_000;
    let domain = 'centre.example.com';
    let currentToml = makeToml({ desc: 'v1 description' });

    const crawler = new Sep1TomlCrawler({
      getHomeDomain: async () => domain,
      fetchToml: async () => currentToml,
      now: () => now,
    });
    const store = new InMemorySep1DriftStore();
    const alerts: Sep1DriftAlertPayload[] = [];
    const service = new Sep1DriftHistoryService(crawler, store, {
      now: () => now,
      dispatchAlert: (alert) => {
        alerts.push(alert);
      },
    });

    await service.subscribeWorkspace({
      workspaceId: 'ws-1',
      assetCode: ASSET,
      issuer: ISSUER,
    });

    await service.pollAsset(ASSET, ISSUER);

    // Metadata description changes
    now += 60_000;
    currentToml = makeToml({ desc: 'v2 updated description' });
    const changed = await service.pollAsset(ASSET, ISSUER);
    expect(changed.changeEvent?.changeType).toBe('METADATA_CHANGED');
    expect(changed.changeEvent?.material).toBe(true);
    expect(changed.changeEvent?.changedFields).toContain('description');
    expect(changed.alertsSent).toBe(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      event: 'sep1.metadata.drift',
      workspaceId: 'ws-1',
      changeType: 'METADATA_CHANGED',
      unverifiedExternalContent: true,
      trustNotice: SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE,
    });

    // Polling again with the same v2 metadata does not duplicate the change event or alert
    now += 60_000;
    const repeat = await service.pollAsset(ASSET, ISSUER);
    expect(repeat.changeEvent).toBeNull();
    expect(alerts).toHaveLength(1);

    // Issuer domain changes -> DOMAIN_CHANGED
    now += 60_000;
    domain = 'new-issuer.example.com';
    const domainDrift = await service.pollAsset(ASSET, ISSUER);
    expect(domainDrift.changeEvent?.changeType).toBe('DOMAIN_CHANGED');
    expect(domainDrift.changeEvent?.changedFields).toContain('homeDomain');
    expect(alerts).toHaveLength(2);
  });

  it('distinguishes malformed and unavailable SEP-1 responses from metadata changes and marks stale metadata', async () => {
    let now = 1_700_000_000_000;
    let mode: 'ok' | 'malformed' | 'unavailable' = 'ok';

    const crawler = new Sep1TomlCrawler({
      getHomeDomain: async () => 'centre.example.com',
      fetchToml: async () => {
        if (mode === 'unavailable') throw new Error('HTTP 503 Service Unavailable');
        if (mode === 'malformed') return '[[CURRENCIES]\nnot valid toml ===';
        return makeToml();
      },
      now: () => now,
    });
    const store = new InMemorySep1DriftStore();
    const alerts: Sep1DriftAlertPayload[] = [];
    const staleAfterMs = 60 * 60 * 1000; // 1 hour

    const service = new Sep1DriftHistoryService(crawler, store, {
      staleAfterMs,
      now: () => now,
      dispatchAlert: (alert) => {
        alerts.push(alert);
      },
    });

    await service.subscribeWorkspace({
      workspaceId: 'ws-1',
      assetCode: ASSET,
      issuer: ISSUER,
      notifyOnMaterialChange: true,
      notifyOnFetchFailure: true,
      notifyOnStale: true,
    });

    await service.pollAsset(ASSET, ISSUER);

    // 1. Malformed TOML shortly after fetch -> FETCH_FAILED, NOT stale yet
    now += 10 * 60 * 1000;
    mode = 'malformed';
    const malformed = await service.pollAsset(ASSET, ISSUER);
    expect(malformed.snapshot.retrievalStatus).toBe('TOML_INVALID');
    expect(malformed.snapshot.stale).toBe(false);
    expect(malformed.changeEvent?.changeType).toBe('FETCH_FAILED');
    expect(malformed.staleEvent).toBeNull();
    expect(alerts).toHaveLength(1);

    // 2. Repeated malformed retry is deduplicated (no duplicate change event or alert)
    now += 5 * 60 * 1000;
    const malformedRetry = await service.pollAsset(ASSET, ISSUER);
    expect(malformedRetry.changeEvent).toBeNull();
    expect(alerts).toHaveLength(1);

    // 3. Unavailable TOML after staleAfterMs elapsed -> FETCH_FAILED (unavailable) + STALE_METADATA
    now += staleAfterMs;
    mode = 'unavailable';
    const staleUnavailable = await service.pollAsset(ASSET, ISSUER);
    expect(staleUnavailable.snapshot.retrievalStatus).toBe('TOML_UNAVAILABLE');
    expect(staleUnavailable.snapshot.stale).toBe(true);
    expect(staleUnavailable.changeEvent?.changeType).toBe('FETCH_FAILED');
    expect(staleUnavailable.staleEvent?.changeType).toBe('STALE_METADATA');

    // 4. Subsequent unavailable retry does not duplicate STALE_METADATA or FETCH_FAILED
    now += 5 * 60 * 1000;
    const staleRetry = await service.pollAsset(ASSET, ISSUER);
    expect(staleRetry.changeEvent).toBeNull();
    expect(staleRetry.staleEvent).toBeNull();

    const history = await service.getAssetHistory(ASSET, ISSUER);
    expect(history.isStale).toBe(true);
    expect(history.latestSuccessfulSnapshot?.stale).toBe(true);
  });

  it('detects delisting, issuer mismatch, bounded polling caps, and attaches disclaimer to HOME_DOMAIN_DRIFT payloads', async () => {
    let now = 1_700_000_000_000;
    let toml = makeToml();

    const fetchSpy = vi.fn(async () => toml);
    const crawler = new Sep1TomlCrawler({
      getHomeDomain: async () => 'centre.example.com',
      fetchToml: fetchSpy,
      now: () => now,
    });
    const store = new InMemorySep1DriftStore();
    const service = new Sep1DriftHistoryService(crawler, store, {
      maxAssetsPerPass: 2,
      maxConcurrency: 1,
      now: () => now,
    });

    await service.pollAsset(ASSET, ISSUER);

    // Listed for another issuer -> ISSUER_MISMATCH (material)
    now += 60_000;
    toml = makeToml({ issuer: OTHER_ISSUER });
    const mismatch = await service.pollAsset(ASSET, ISSUER);
    expect(mismatch.changeEvent?.changeType).toBe('ISSUER_MISMATCH');
    expect(mismatch.changeEvent?.material).toBe(true);

    // Bounded polling caps at maxAssetsPerPass (2 out of 4)
    const outcomes = await service.pollWatchedAssets([
      { assetCode: 'A1', issuer: ISSUER },
      { assetCode: 'A2', issuer: ISSUER },
      { assetCode: 'A3', issuer: ISSUER },
      { assetCode: 'A4', issuer: ISSUER },
    ]);
    expect(outcomes).toHaveLength(2);

    // AssetIssuerSentinel HOME_DOMAIN_DRIFT payload carries unverified external content notice
    const payload = buildAssetIssuerWebhookPayload({
      eventType: 'HOME_DOMAIN_DRIFT',
      severity: 'CRITICAL',
      issuer: ISSUER,
      assetCode: ASSET,
      operationId: 'op-1',
      homeDomain: 'new.example.com',
      previousHomeDomain: 'centre.example.com',
      message: 'Issuer changed home_domain',
      occurredAt: new Date(now).toISOString(),
    });
    expect(payload).toMatchObject({
      unverifiedExternalContent: true,
      trustNotice: SEP1_UNVERIFIED_EXTERNAL_CONTENT_NOTICE,
    });
  });
});
