import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  KeyObject,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { prisma as defaultPrisma } from '../../lib/prisma';

export interface CompliancePeriod {
  from: Date;
  to: Date;
}

export interface RbacMatrixRow {
  userId: string;
  email: string;
  platformRole: string;
  mfaEnabled: boolean;
  workspaceCount: number;
  createdAt: string;
}

export interface RbacAccessMatrixArtifact {
  capturedAt: string;
  period: { from: string; to: string };
  totalUsers: number;
  roleCounts: Record<string, number>;
  users: RbacMatrixRow[];
}

export interface MfaRoleBreakdown {
  role: string;
  totalUsers: number;
  mfaEnabledUsers: number;
  enrollmentRatePct: number;
}

export interface MfaEnrollmentArtifact {
  capturedAt: string;
  period: { from: string; to: string };
  totalUsers: number;
  mfaEnabledUsers: number;
  enrollmentRatePct: number;
  usersWithRecoveryCodes: number;
  byRole: MfaRoleBreakdown[];
}

export interface WebhookRotationEvent {
  eventId: string;
  webhookId: string | null;
  actorId: string;
  actorRole: string;
  action: string;
  occurredAt: string;
  metadata: unknown;
}

export interface WebhookKeyInventoryRow {
  webhookId: string;
  userId: string;
  keyVersion: number;
  isActive: boolean;
  createdAt: string;
}

export interface WebhookSecretRotationsArtifact {
  capturedAt: string;
  period: { from: string; to: string };
  totalActiveWebhooks: number;
  rotatedWebhookCount: number;
  rotationEvents: WebhookRotationEvent[];
  webhookInventory: WebhookKeyInventoryRow[];
}

export interface AuditHashChainEntry {
  index: number;
  id: string;
  actorId: string;
  actorRole: string;
  action: string;
  targetId: string | null;
  metadata: unknown;
  createdAt: string;
  previousHash: string;
  entryHash: string;
}

export interface AuditHashChainArtifact {
  capturedAt: string;
  period: { from: string; to: string };
  genesisHash: string;
  entryCount: number;
  rootHash: string;
  entries: AuditHashChainEntry[];
}

export interface ManifestFileEntry {
  path: string;
  sha256: string;
  bytes: number;
  contentType: string;
}

export interface UnsignedComplianceManifest {
  schemaVersion: '1.0.0';
  framework: 'SOC2_TYPE_II';
  bundleId: string;
  period: { from: string; to: string };
  generatedAt: string;
  signingKeyId: string;
  publicKeyPem: string;
  signatureAlgorithm: 'Ed25519';
  files: ManifestFileEntry[];
}

export interface ComplianceManifest extends UnsignedComplianceManifest {
  signature: string;
}

export interface ComplianceEvidenceBundle {
  manifest: ComplianceManifest;
  /** Map of relative artifact path (including MANIFEST.json) to UTF-8 content. */
  files: Record<string, string>;
}

export interface BundleVerificationCheck {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface BundleVerificationResult {
  valid: boolean;
  bundleId: string | null;
  signingKeyId: string | null;
  checkedFiles: number;
  errors: string[];
  checks: BundleVerificationCheck[];
}

export interface ComplianceEvidenceDataSource {
  user: {
    findMany: (args?: unknown) => Promise<
      Array<{
        id: string;
        email: string;
        platformRole: string;
        mfaEnabled: boolean;
        createdAt: Date;
        _count?: { workspaces?: number; mfaRecoveryCodes?: number };
      }>
    >;
  };
  webhook: {
    findMany: (args?: unknown) => Promise<
      Array<{
        id: string;
        userId: string;
        keyVersion: number;
        isActive: boolean;
        createdAt: Date;
      }>
    >;
  };
  platformAuditLog: {
    findMany: (args?: unknown) => Promise<
      Array<{
        id: string;
        actorId: string;
        actorRole: string;
        action: string;
        targetId: string | null;
        metadata: unknown;
        createdAt: Date;
      }>
    >;
    create?: (args: {
      data: {
        actorId: string;
        actorRole: string;
        action: string;
        targetId?: string;
        metadata?: unknown;
      };
    }) => Promise<unknown>;
  };
}

export interface ComplianceSigningConfig {
  privateKeyPem: string;
  publicKeyPem: string;
  keyId: string;
}

export const AUDIT_CHAIN_GENESIS_HASH = '0'.repeat(64);
export const MANIFEST_FILENAME = 'MANIFEST.json';

const ROTATION_ACTION_PATTERN = /(rotate|rotation|secret|key|credential|webhook\.key)/i;

/**
 * Produces deterministic canonical JSON by recursively sorting object keys.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => sortValue(item));
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const v = obj[key];
      if (v !== undefined) {
        sorted[key] = sortValue(v);
      }
    }
    return sorted;
  }
  return value;
}

export function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function escapeCsvCell(value: string | number | boolean | null | undefined): string {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsv(headers: string[], rows: Array<Array<string | number | boolean | null | undefined>>): string {
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

function computeAuditEntryHash(
  entry: Omit<AuditHashChainEntry, 'entryHash'>
): string {
  return sha256Hex(
    canonicalJson({
      index: entry.index,
      id: entry.id,
      actorId: entry.actorId,
      actorRole: entry.actorRole,
      action: entry.action,
      targetId: entry.targetId,
      metadata: entry.metadata ?? null,
      createdAt: entry.createdAt,
      previousHash: entry.previousHash,
    })
  );
}

export function buildAuditHashChain(
  logs: Array<{
    id: string;
    actorId: string;
    actorRole: string;
    action: string;
    targetId: string | null;
    metadata: unknown;
    createdAt: Date;
  }>,
  period: CompliancePeriod,
  capturedAt: string
): AuditHashChainArtifact {
  const ordered = [...logs].sort((a, b) => {
    const tDiff = a.createdAt.getTime() - b.createdAt.getTime();
    if (tDiff !== 0) return tDiff;
    return a.id.localeCompare(b.id);
  });

  let previousHash = AUDIT_CHAIN_GENESIS_HASH;
  const entries: AuditHashChainEntry[] = ordered.map((log, index) => {
    const base: Omit<AuditHashChainEntry, 'entryHash'> = {
      index,
      id: log.id,
      actorId: log.actorId,
      actorRole: log.actorRole,
      action: log.action,
      targetId: log.targetId ?? null,
      metadata: sortValue(log.metadata ?? null),
      createdAt: log.createdAt.toISOString(),
      previousHash,
    };
    const entryHash = computeAuditEntryHash(base);
    previousHash = entryHash;
    return { ...base, entryHash };
  });

  return {
    capturedAt,
    period: { from: period.from.toISOString(), to: period.to.toISOString() },
    genesisHash: AUDIT_CHAIN_GENESIS_HASH,
    entryCount: entries.length,
    rootHash: previousHash,
    entries,
  };
}

export function verifyAuditHashChain(artifact: AuditHashChainArtifact): {
  valid: boolean;
  error?: string;
} {
  if (artifact.genesisHash !== AUDIT_CHAIN_GENESIS_HASH) {
    return { valid: false, error: 'Invalid audit hash-chain genesis hash.' };
  }
  if (artifact.entryCount !== artifact.entries.length) {
    return {
      valid: false,
      error: `Audit hash-chain entryCount (${artifact.entryCount}) does not match entries length (${artifact.entries.length}).`,
    };
  }

  let expectedPrev = AUDIT_CHAIN_GENESIS_HASH;
  for (let i = 0; i < artifact.entries.length; i += 1) {
    const entry = artifact.entries[i];
    if (entry.index !== i) {
      return { valid: false, error: `Audit chain index mismatch at position ${i}.` };
    }
    if (entry.previousHash !== expectedPrev) {
      return {
        valid: false,
        error: `Audit chain broken at index ${i} (${entry.id}): previousHash mismatch.`,
      };
    }
    const recomputed = computeAuditEntryHash({
      index: entry.index,
      id: entry.id,
      actorId: entry.actorId,
      actorRole: entry.actorRole,
      action: entry.action,
      targetId: entry.targetId,
      metadata: entry.metadata,
      createdAt: entry.createdAt,
      previousHash: entry.previousHash,
    });
    if (recomputed !== entry.entryHash) {
      return {
        valid: false,
        error: `Audit chain entry hash mismatch at index ${i} (${entry.id}).`,
      };
    }
    expectedPrev = entry.entryHash;
  }

  if (artifact.rootHash !== expectedPrev) {
    return { valid: false, error: 'Audit hash-chain rootHash does not match terminal entry.' };
  }

  return { valid: true };
}

export function generateEd25519SigningConfig(keyId?: string): ComplianceSigningConfig {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const derivedId = keyId ?? `ed25519-${sha256Hex(publicKeyPem).slice(0, 16)}`;
  return { privateKeyPem, publicKeyPem, keyId: derivedId };
}

function resolveSigningConfig(config?: ComplianceSigningConfig): ComplianceSigningConfig {
  if (config) {
    return config;
  }
  const envPrivatePem = process.env.COMPLIANCE_SIGNING_PRIVATE_KEY_PEM;
  if (envPrivatePem) {
    const normalizedPriv = envPrivatePem.replace(/\\n/g, '\n');
    const privKeyObj = createPrivateKey(normalizedPriv);
    const pubKeyObj = createPublicKey(privKeyObj.export({ type: 'pkcs8', format: 'pem' }));
    const publicKeyPem = pubKeyObj.export({ type: 'spki', format: 'pem' }).toString();
    const keyId =
      process.env.COMPLIANCE_SIGNING_KEY_ID ||
      `ed25519-${sha256Hex(publicKeyPem).slice(0, 16)}`;
    return { privateKeyPem: normalizedPriv, publicKeyPem, keyId };
  }
  return generateEd25519SigningConfig();
}

function extractUnsignedManifest(manifest: ComplianceManifest): UnsignedComplianceManifest {
  return {
    schemaVersion: manifest.schemaVersion,
    framework: manifest.framework,
    bundleId: manifest.bundleId,
    period: manifest.period,
    generatedAt: manifest.generatedAt,
    signingKeyId: manifest.signingKeyId,
    publicKeyPem: manifest.publicKeyPem,
    signatureAlgorithm: manifest.signatureAlgorithm,
    files: manifest.files,
  };
}

/**
 * Offline verifier for a SOC 2 Type II compliance evidence bundle.
 * Validates:
 * 1. Manifest presence and consistency with `files['MANIFEST.json']`
 * 2. Ed25519 platform signature over the canonical unsigned manifest
 * 3. Exact SHA-256 and byte-length match for every listed artifact
 * 4. Absence of unlisted/rogue files in the bundle
 * 5. Internal integrity of the `audit-hash-chain.json` proof
 */
export function verifyComplianceBundle(
  bundle: ComplianceEvidenceBundle,
  options?: { trustedPublicKeyPem?: string }
): BundleVerificationResult {
  const errors: string[] = [];
  const checks: BundleVerificationCheck[] = [];

  if (!bundle || !bundle.manifest || !bundle.files || typeof bundle.files !== 'object') {
    return {
      valid: false,
      bundleId: null,
      signingKeyId: null,
      checkedFiles: 0,
      errors: ['Bundle is missing manifest or files map.'],
      checks: [{ name: 'bundle.structure', passed: false, detail: 'Missing manifest or files.' }],
    };
  }

  const manifest = bundle.manifest;
  const manifestRaw = bundle.files[MANIFEST_FILENAME];
  if (manifestRaw !== undefined) {
    try {
      const parsedManifest = JSON.parse(manifestRaw) as ComplianceManifest;
      if (canonicalJson(parsedManifest) !== canonicalJson(manifest)) {
        errors.push('MANIFEST.json content diverges from bundle.manifest object.');
        checks.push({
          name: 'manifest.consistency',
          passed: false,
          detail: 'MANIFEST.json does not match manifest object.',
        });
      } else {
        checks.push({ name: 'manifest.consistency', passed: true });
      }
    } catch {
      errors.push('MANIFEST.json is not valid JSON.');
      checks.push({ name: 'manifest.consistency', passed: false, detail: 'Invalid JSON.' });
    }
  }

  // 1. Verify Ed25519 signature
  const publicKeyPem = options?.trustedPublicKeyPem ?? manifest.publicKeyPem;
  let signatureOk = false;
  try {
    if (manifest.signatureAlgorithm !== 'Ed25519') {
      errors.push(`Unsupported signature algorithm: ${String(manifest.signatureAlgorithm)}`);
    } else if (!publicKeyPem || !manifest.signature) {
      errors.push('Missing Ed25519 public key or signature in manifest.');
    } else {
      const pubKey: KeyObject = createPublicKey(publicKeyPem);
      const unsignedPayload = Buffer.from(canonicalJson(extractUnsignedManifest(manifest)), 'utf8');
      const sigBuf = Buffer.from(manifest.signature, 'base64');
      signatureOk = cryptoVerify(null, unsignedPayload, pubKey, sigBuf);
      if (!signatureOk) {
        errors.push('Ed25519 manifest signature verification failed.');
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push(`Ed25519 signature verification error: ${message}`);
  }
  checks.push({
    name: 'manifest.ed25519_signature',
    passed: signatureOk,
    detail: signatureOk ? 'Signature valid' : 'Signature invalid or unverifiable',
  });

  // 2. Verify every listed file's SHA-256 and byte length
  const listedPaths = new Set<string>();
  let checkedFiles = 0;
  let allHashesOk = true;
  for (const entry of manifest.files ?? []) {
    listedPaths.add(entry.path);
    const content = bundle.files[entry.path];
    if (typeof content !== 'string') {
      allHashesOk = false;
      errors.push(`Missing artifact file listed in manifest: ${entry.path}`);
      continue;
    }
    const buf = Buffer.from(content, 'utf8');
    const actualHash = sha256Hex(buf);
    if (buf.byteLength !== entry.bytes) {
      allHashesOk = false;
      errors.push(
        `Byte length mismatch for ${entry.path}: expected ${entry.bytes}, got ${buf.byteLength}.`
      );
    }
    if (actualHash !== entry.sha256) {
      allHashesOk = false;
      errors.push(
        `SHA-256 digest mismatch for ${entry.path}: expected ${entry.sha256}, got ${actualHash}.`
      );
    }
    checkedFiles += 1;
  }
  checks.push({
    name: 'artifacts.sha256_integrity',
    passed: allHashesOk,
    detail: allHashesOk
      ? `All ${checkedFiles} artifact SHA-256 digests verified`
      : 'One or more artifact digests failed',
  });

  // 3. Reject unexpected extra files (besides MANIFEST.json)
  const extraFiles = Object.keys(bundle.files).filter(
    (filePath) => filePath !== MANIFEST_FILENAME && !listedPaths.has(filePath)
  );
  const noExtraFiles = extraFiles.length === 0;
  if (!noExtraFiles) {
    errors.push(`Unlisted artifact files present in bundle: ${extraFiles.join(', ')}`);
  }
  checks.push({
    name: 'artifacts.completeness',
    passed: noExtraFiles,
    detail: noExtraFiles ? 'No unlisted files present' : `Extra files: ${extraFiles.join(', ')}`,
  });

  // 4. Verify audit hash chain artifact if present
  const auditChainRaw = bundle.files['audit-hash-chain.json'];
  let auditChainOk = false;
  if (typeof auditChainRaw !== 'string') {
    errors.push('Required artifact audit-hash-chain.json is missing.');
  } else {
    try {
      const parsed = JSON.parse(auditChainRaw) as AuditHashChainArtifact;
      const chainRes = verifyAuditHashChain(parsed);
      auditChainOk = chainRes.valid;
      if (!chainRes.valid && chainRes.error) {
        errors.push(chainRes.error);
      }
    } catch {
      errors.push('audit-hash-chain.json is not valid JSON.');
    }
  }
  checks.push({
    name: 'audit_chain.integrity',
    passed: auditChainOk,
    detail: auditChainOk ? 'PlatformAuditLog hash chain verified' : 'Audit hash chain failed',
  });

  return {
    valid: errors.length === 0,
    bundleId: manifest.bundleId ?? null,
    signingKeyId: manifest.signingKeyId ?? null,
    checkedFiles,
    errors,
    checks,
  };
}

export class ComplianceEvidenceService {
  private readonly db: ComplianceEvidenceDataSource;
  private readonly signingConfig: ComplianceSigningConfig;

  constructor(options?: {
    prismaClient?: ComplianceEvidenceDataSource;
    signingConfig?: ComplianceSigningConfig;
  }) {
    this.db =
      options?.prismaClient ?? (defaultPrisma as unknown as ComplianceEvidenceDataSource);
    this.signingConfig = resolveSigningConfig(options?.signingConfig);
  }

  getPublicKeyInfo(): { keyId: string; algorithm: 'Ed25519'; publicKeyPem: string } {
    return {
      keyId: this.signingConfig.keyId,
      algorithm: 'Ed25519',
      publicKeyPem: this.signingConfig.publicKeyPem,
    };
  }

  async generateBundle(
    period: CompliancePeriod,
    options?: {
      generatedAt?: Date;
      actor?: { id: string; role: string };
      recordAuditLog?: boolean;
    }
  ): Promise<ComplianceEvidenceBundle> {
    if (period.from.getTime() > period.to.getTime()) {
      throw new Error('Audit period start date must be on or before end date.');
    }

    const generatedAtIso = (options?.generatedAt ?? period.to).toISOString();

    const [users, webhooks, auditLogs] = await Promise.all([
      this.db.user.findMany({
        select: {
          id: true,
          email: true,
          platformRole: true,
          mfaEnabled: true,
          createdAt: true,
          _count: {
            select: {
              workspaces: true,
              mfaRecoveryCodes: true,
            },
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      this.db.webhook.findMany({
        select: {
          id: true,
          userId: true,
          keyVersion: true,
          isActive: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      this.db.platformAuditLog.findMany({
        where: {
          createdAt: {
            gte: period.from,
            lte: period.to,
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    ]);

    // 1. RBAC Access Matrix
    const sortedUsers = [...users].sort((a, b) => a.id.localeCompare(b.id));
    const roleCounts: Record<string, number> = {};
    const rbacRows: RbacMatrixRow[] = sortedUsers.map((u) => {
      roleCounts[u.platformRole] = (roleCounts[u.platformRole] ?? 0) + 1;
      return {
        userId: u.id,
        email: u.email,
        platformRole: u.platformRole,
        mfaEnabled: Boolean(u.mfaEnabled),
        workspaceCount: u._count?.workspaces ?? 0,
        createdAt: u.createdAt.toISOString(),
      };
    });

    const rbacArtifact: RbacAccessMatrixArtifact = {
      capturedAt: generatedAtIso,
      period: { from: period.from.toISOString(), to: period.to.toISOString() },
      totalUsers: rbacRows.length,
      roleCounts,
      users: rbacRows,
    };
    const rbacCsv = toCsv(
      ['user_id', 'email', 'platform_role', 'mfa_enabled', 'workspace_count', 'created_at'],
      rbacRows.map((r) => [
        r.userId,
        r.email,
        r.platformRole,
        r.mfaEnabled,
        r.workspaceCount,
        r.createdAt,
      ])
    );

    // 2. MFA Enrollment Metrics
    const roleStats = new Map<string, { total: number; enabled: number }>();
    let totalMfaEnabled = 0;
    let usersWithRecoveryCodes = 0;
    for (const u of sortedUsers) {
      const bucket = roleStats.get(u.platformRole) ?? { total: 0, enabled: 0 };
      bucket.total += 1;
      if (u.mfaEnabled) {
        bucket.enabled += 1;
        totalMfaEnabled += 1;
      }
      if ((u._count?.mfaRecoveryCodes ?? 0) > 0) {
        usersWithRecoveryCodes += 1;
      }
      roleStats.set(u.platformRole, bucket);
    }

    const byRole: MfaRoleBreakdown[] = Array.from(roleStats.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([role, stats]) => ({
        role,
        totalUsers: stats.total,
        mfaEnabledUsers: stats.enabled,
        enrollmentRatePct:
          stats.total === 0 ? 0 : Math.round((stats.enabled / stats.total) * 10000) / 100,
      }));

    const mfaArtifact: MfaEnrollmentArtifact = {
      capturedAt: generatedAtIso,
      period: { from: period.from.toISOString(), to: period.to.toISOString() },
      totalUsers: sortedUsers.length,
      mfaEnabledUsers: totalMfaEnabled,
      enrollmentRatePct:
        sortedUsers.length === 0
          ? 0
          : Math.round((totalMfaEnabled / sortedUsers.length) * 10000) / 100,
      usersWithRecoveryCodes,
      byRole,
    };
    const mfaCsv = toCsv(
      ['role', 'total_users', 'mfa_enabled_users', 'enrollment_rate_pct'],
      byRole.map((b) => [b.role, b.totalUsers, b.mfaEnabledUsers, b.enrollmentRatePct])
    );

    // 3. Webhook Secret Rotations
    const sortedWebhooks = [...webhooks].sort((a, b) => a.id.localeCompare(b.id));
    const webhookInventory: WebhookKeyInventoryRow[] = sortedWebhooks.map((w) => ({
      webhookId: w.id,
      userId: w.userId,
      keyVersion: w.keyVersion,
      isActive: w.isActive,
      createdAt: w.createdAt.toISOString(),
    }));

    const rotationEvents: WebhookRotationEvent[] = [...auditLogs]
      .filter((l) => ROTATION_ACTION_PATTERN.test(l.action))
      .sort((a, b) => {
        const t = a.createdAt.getTime() - b.createdAt.getTime();
        return t !== 0 ? t : a.id.localeCompare(b.id);
      })
      .map((l) => ({
        eventId: l.id,
        webhookId: l.targetId ?? null,
        actorId: l.actorId,
        actorRole: l.actorRole,
        action: l.action,
        occurredAt: l.createdAt.toISOString(),
        metadata: sortValue(l.metadata ?? null),
      }));

    const rotationsArtifact: WebhookSecretRotationsArtifact = {
      capturedAt: generatedAtIso,
      period: { from: period.from.toISOString(), to: period.to.toISOString() },
      totalActiveWebhooks: webhookInventory.filter((w) => w.isActive).length,
      rotatedWebhookCount: webhookInventory.filter((w) => w.keyVersion > 1).length,
      rotationEvents,
      webhookInventory,
    };
    const rotationsCsv = toCsv(
      ['event_id', 'webhook_id', 'actor_id', 'actor_role', 'action', 'occurred_at'],
      rotationEvents.map((e) => [
        e.eventId,
        e.webhookId ?? '',
        e.actorId,
        e.actorRole,
        e.action,
        e.occurredAt,
      ])
    );

    // 4. PlatformAuditLog Hash-Chain Proof
    const auditChainArtifact = buildAuditHashChain(auditLogs, period, generatedAtIso);

    // Assemble deterministic artifact files
    const artifactSpecs: Array<{ path: string; contentType: string; content: string }> = [
      {
        path: 'audit-hash-chain.json',
        contentType: 'application/json',
        content: `${canonicalJson(auditChainArtifact)}\n`,
      },
      {
        path: 'mfa-enrollment-metrics.csv',
        contentType: 'text/csv',
        content: mfaCsv,
      },
      {
        path: 'mfa-enrollment-metrics.json',
        contentType: 'application/json',
        content: `${canonicalJson(mfaArtifact)}\n`,
      },
      {
        path: 'rbac-access-matrix.csv',
        contentType: 'text/csv',
        content: rbacCsv,
      },
      {
        path: 'rbac-access-matrix.json',
        contentType: 'application/json',
        content: `${canonicalJson(rbacArtifact)}\n`,
      },
      {
        path: 'webhook-secret-rotations.csv',
        contentType: 'text/csv',
        content: rotationsCsv,
      },
      {
        path: 'webhook-secret-rotations.json',
        contentType: 'application/json',
        content: `${canonicalJson(rotationsArtifact)}\n`,
      },
    ];

    const filesMap: Record<string, string> = {};
    const manifestFiles: ManifestFileEntry[] = artifactSpecs
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((spec) => {
        filesMap[spec.path] = spec.content;
        const buf = Buffer.from(spec.content, 'utf8');
        return {
          path: spec.path,
          sha256: sha256Hex(buf),
          bytes: buf.byteLength,
          contentType: spec.contentType,
        };
      });

    const bundleId = `soc2-${sha256Hex(
      canonicalJson({
        period: { from: period.from.toISOString(), to: period.to.toISOString() },
        files: manifestFiles.map((f) => ({ path: f.path, sha256: f.sha256 })),
      })
    ).slice(0, 24)}`;

    const unsignedManifest: UnsignedComplianceManifest = {
      schemaVersion: '1.0.0',
      framework: 'SOC2_TYPE_II',
      bundleId,
      period: { from: period.from.toISOString(), to: period.to.toISOString() },
      generatedAt: generatedAtIso,
      signingKeyId: this.signingConfig.keyId,
      publicKeyPem: this.signingConfig.publicKeyPem,
      signatureAlgorithm: 'Ed25519',
      files: manifestFiles,
    };

    const privateKey = createPrivateKey(this.signingConfig.privateKeyPem);
    const signature = cryptoSign(
      null,
      Buffer.from(canonicalJson(unsignedManifest), 'utf8'),
      privateKey
    ).toString('base64');

    const manifest: ComplianceManifest = {
      ...unsignedManifest,
      signature,
    };
    filesMap[MANIFEST_FILENAME] = `${canonicalJson(manifest)}\n`;

    if (options?.recordAuditLog && options.actor && this.db.platformAuditLog.create) {
      await this.db.platformAuditLog.create({
        data: {
          actorId: options.actor.id,
          actorRole: options.actor.role,
          action: 'secops.compliance_evidence.generated',
          targetId: bundleId,
          metadata: {
            framework: manifest.framework,
            period: manifest.period,
            fileCount: manifestFiles.length,
            signingKeyId: manifest.signingKeyId,
          },
        },
      });
    }

    return {
      manifest,
      files: filesMap,
    };
  }
}

export const complianceEvidenceService = new ComplianceEvidenceService();
