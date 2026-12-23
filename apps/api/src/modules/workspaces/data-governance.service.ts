import * as crypto from 'crypto';
import { DataResidencyRegion, Prisma, WorkspaceRole } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { createLogger } from '../../lib/logger';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../../lib/errors';
import { cryptoVault } from '../../utils/crypto-vault';
import { env } from '../../config/env';

const log = createLogger({ module: 'DataGovernanceService' });

export const GOVERNANCE_GENESIS_HASH = sha256Hex('stellar-alerts:governance-audit:genesis');

export const ALLOWED_RETENTION_PRESETS = [30, 90, 365] as const;

export type PiiSubjectType = 'user' | 'invoice_memo' | 'webhook_payload' | 'client_metadata';

export interface RetentionPolicyInput {
  webhookLogsTtlDays?: number;
  alertHistoryTtlDays?: number;
  exportArtifactsTtlDays?: number;
  invoiceMemosTtlDays?: number;
  autoEnforce?: boolean;
}

export interface EncryptedEnvelope {
  ciphertext: string;
  iv: string;
  authTag: string;
  contentHash: string;
}

export interface GovernanceChainVerificationResult {
  valid: boolean;
  checkedCount: number;
  brokenAtSequence: number | null;
  reason: string | null;
}

export class KeyShreddedError extends Error {
  readonly keyId: string;

  constructor(keyId: string) {
    super(`Encryption key ${keyId} has been cryptographically shredded and is permanently unrecoverable`);
    this.name = 'KeyShreddedError';
    this.keyId = keyId;
  }
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function hmacSha256Hex(value: string, key: string): string {
  return crypto.createHmac('sha256', key).update(value).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function encryptWithDek(
  dek: Buffer,
  plaintext: string,
  commitmentContext: string
): EncryptedEnvelope {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const contentHash = sha256Hex(`${commitmentContext}|${plaintext}`);

  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    contentHash,
  };
}

export function decryptWithDek(dek: Buffer, envelope: Pick<EncryptedEnvelope, 'ciphertext' | 'iv' | 'authTag'>): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', dek, Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return plaintext.toString('utf8');
}

export function computeGovernanceEntryHash(params: {
  previousHash: string;
  workspaceId: string;
  action: string;
  subjectType: string | null;
  subjectId: string | null;
  metadataHash: string;
}): string {
  const canonical = [
    params.previousHash,
    params.workspaceId,
    params.action,
    params.subjectType ?? 'N/A',
    params.subjectId ?? 'N/A',
    params.metadataHash,
  ].join('|');
  return sha256Hex(canonical);
}

function validateTtlDays(value: number | undefined, fieldName: string): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 1 || value > 3650) {
    throw new ValidationError(`${fieldName} must be an integer between 1 and 3650 days`);
  }
}

export class DataGovernanceService {
  /**
   * Verifies that the acting user holds OWNER role in the workspace.
   */
  async assertWorkspaceOwner(workspaceId: string, userId: string): Promise<void> {
    const membership = await prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
    });
    if (!membership || membership.role !== WorkspaceRole.OWNER) {
      throw new AuthorizationError('Only workspace Owners can perform data governance operations');
    }
  }

  /**
   * Pins a workspace's data residency region (e.g., EU_CENTRAL, US_EAST).
   */
  async pinDataResidency(workspaceId: string, actorUserId: string, region: DataResidencyRegion) {
    await this.assertWorkspaceOwner(workspaceId, actorUserId);

    const workspace = await prisma.workspace.update({
      where: { id: workspaceId },
      data: {
        dataResidencyRegion: region,
        residencyPinnedAt: new Date(),
      },
    });

    await this.appendAuditLog({
      workspaceId,
      actorUserId,
      action: 'region_pinned',
      subjectType: 'workspace',
      subjectId: workspaceId,
      metadata: { dataResidencyRegion: region },
    });

    return workspace;
  }

  /**
   * Configures independent retention TTLs (e.g., 30, 90, 365 days) for webhook logs,
   * alert history, export artifacts, and invoice memos.
   */
  async configureRetentionPolicy(
    workspaceId: string,
    actorUserId: string,
    input: RetentionPolicyInput
  ) {
    await this.assertWorkspaceOwner(workspaceId, actorUserId);

    validateTtlDays(input.webhookLogsTtlDays, 'webhookLogsTtlDays');
    validateTtlDays(input.alertHistoryTtlDays, 'alertHistoryTtlDays');
    validateTtlDays(input.exportArtifactsTtlDays, 'exportArtifactsTtlDays');
    validateTtlDays(input.invoiceMemosTtlDays, 'invoiceMemosTtlDays');

    const policy = await prisma.workspaceRetentionPolicy.upsert({
      where: { workspaceId },
      create: {
        workspaceId,
        webhookLogsTtlDays: input.webhookLogsTtlDays ?? 90,
        alertHistoryTtlDays: input.alertHistoryTtlDays ?? 90,
        exportArtifactsTtlDays: input.exportArtifactsTtlDays ?? 30,
        invoiceMemosTtlDays: input.invoiceMemosTtlDays ?? 365,
        autoEnforce: input.autoEnforce ?? true,
        updatedByUserId: actorUserId,
      },
      update: {
        ...(input.webhookLogsTtlDays !== undefined ? { webhookLogsTtlDays: input.webhookLogsTtlDays } : {}),
        ...(input.alertHistoryTtlDays !== undefined ? { alertHistoryTtlDays: input.alertHistoryTtlDays } : {}),
        ...(input.exportArtifactsTtlDays !== undefined
          ? { exportArtifactsTtlDays: input.exportArtifactsTtlDays }
          : {}),
        ...(input.invoiceMemosTtlDays !== undefined ? { invoiceMemosTtlDays: input.invoiceMemosTtlDays } : {}),
        ...(input.autoEnforce !== undefined ? { autoEnforce: input.autoEnforce } : {}),
        updatedByUserId: actorUserId,
      },
    });

    await this.appendAuditLog({
      workspaceId,
      actorUserId,
      action: 'retention_updated',
      subjectType: 'retention_policy',
      subjectId: policy.id,
      metadata: {
        webhookLogsTtlDays: policy.webhookLogsTtlDays,
        alertHistoryTtlDays: policy.alertHistoryTtlDays,
        exportArtifactsTtlDays: policy.exportArtifactsTtlDays,
        invoiceMemosTtlDays: policy.invoiceMemosTtlDays,
        autoEnforce: policy.autoEnforce,
      },
    });

    return policy;
  }

  async getRetentionPolicy(workspaceId: string) {
    return prisma.workspaceRetentionPolicy.findUnique({ where: { workspaceId } });
  }

  /**
   * Returns the workspace's active envelope Data Encryption Key (DEK), creating one if missing.
   */
  async getOrCreateActiveKey(workspaceId: string, actorUserId?: string) {
    const existing = await prisma.workspaceEncryptionKey.findFirst({
      where: { workspaceId, status: 'active' },
      orderBy: { keyVersion: 'desc' },
    });
    if (existing) return existing;

    return this.createWorkspaceKey(workspaceId, actorUserId);
  }

  async createWorkspaceKey(workspaceId: string, actorUserId?: string) {
    const latest = await prisma.workspaceEncryptionKey.findFirst({
      where: { workspaceId },
      orderBy: { keyVersion: 'desc' },
    });
    const nextVersion = (latest?.keyVersion ?? 0) + 1;

    const dek = crypto.randomBytes(32);
    const wrappedDek = cryptoVault.encrypt(dek.toString('base64'));
    const dekFingerprint = sha256Hex(dek.toString('hex')).slice(0, 32);

    const created = await prisma.workspaceEncryptionKey.create({
      data: {
        workspaceId,
        keyVersion: nextVersion,
        wrappedDek,
        dekFingerprint,
        status: 'active',
      },
    });

    await this.appendAuditLog({
      workspaceId,
      actorUserId: actorUserId ?? null,
      action: 'key_created',
      subjectType: 'workspace_encryption_key',
      subjectId: created.id,
      metadata: { keyVersion: nextVersion, dekFingerprint },
    });

    return created;
  }

  async rotateWorkspaceKey(workspaceId: string, actorUserId: string) {
    await this.assertWorkspaceOwner(workspaceId, actorUserId);

    await prisma.workspaceEncryptionKey.updateMany({
      where: { workspaceId, status: 'active' },
      data: { status: 'rotated' },
    });

    return this.createWorkspaceKey(workspaceId, actorUserId);
  }

  private unwrapDek(keyRow: { id: string; wrappedDek: string | null; status: string }): Buffer {
    if (keyRow.status === 'shredded' || !keyRow.wrappedDek) {
      throw new KeyShreddedError(keyRow.id);
    }
    const base64Dek = cryptoVault.decrypt(keyRow.wrappedDek);
    return Buffer.from(base64Dek, 'base64');
  }

  /**
   * Encrypts a PII field under the workspace's active envelope DEK and stores
   * an immutable structural content hash for hash-chain continuity.
   */
  async encryptPiiField(params: {
    workspaceId: string;
    subjectType: PiiSubjectType;
    subjectId: string;
    fieldName: string;
    plaintext: string;
    actorUserId?: string;
  }) {
    const key = await this.getOrCreateActiveKey(params.workspaceId, params.actorUserId);
    const dek = this.unwrapDek(key);
    const context = `${params.workspaceId}|${params.subjectType}|${params.subjectId}|${params.fieldName}`;
    const envelope = encryptWithDek(dek, params.plaintext, context);

    return prisma.encryptedPiiRecord.create({
      data: {
        workspaceId: params.workspaceId,
        keyId: key.id,
        subjectType: params.subjectType,
        subjectId: params.subjectId,
        fieldName: params.fieldName,
        ciphertext: envelope.ciphertext,
        iv: envelope.iv,
        authTag: envelope.authTag,
        contentHash: envelope.contentHash,
      },
    });
  }

  /**
   * Decrypts a stored PII field using its envelope key. Throws KeyShreddedError
   * permanently if the workspace key was shredded for GDPR erasure.
   */
  async decryptPiiRecord(recordId: string): Promise<string> {
    const record = await prisma.encryptedPiiRecord.findUnique({
      where: { id: recordId },
      include: { key: true },
    });
    if (!record) {
      throw new NotFoundError('Encrypted PII record not found');
    }
    if (record.isErased || record.key.status === 'shredded' || !record.key.wrappedDek) {
      throw new KeyShreddedError(record.keyId);
    }

    const dek = this.unwrapDek(record.key);
    return decryptWithDek(dek, {
      ciphertext: record.ciphertext,
      iv: record.iv,
      authTag: record.authTag,
    });
  }

  /**
   * GDPR Article 17 Cryptographic Key Shredder.
   * Permanently destroys the wrapped DEK so all PII encrypted under it becomes
   * mathematically unrecoverable while keeping audit hash chains completely intact.
   */
  async shredWorkspaceKey(params: {
    workspaceId: string;
    keyId?: string;
    actorUserId: string;
    reason?: string;
  }) {
    await this.assertWorkspaceOwner(params.workspaceId, params.actorUserId);

    const targetKey = params.keyId
      ? await prisma.workspaceEncryptionKey.findFirst({
          where: { id: params.keyId, workspaceId: params.workspaceId },
        })
      : await prisma.workspaceEncryptionKey.findFirst({
          where: { workspaceId: params.workspaceId, status: 'active' },
          orderBy: { keyVersion: 'desc' },
        });

    if (!targetKey) {
      throw new NotFoundError('Workspace encryption key not found');
    }
    if (targetKey.status === 'shredded') {
      throw new ConflictError('Workspace encryption key has already been shredded');
    }

    const shreddedAt = new Date();
    const reason = params.reason ?? 'GDPR Article 17 Right to Erasure';

    const [updatedKey, erasedRecords] = await prisma.$transaction([
      prisma.workspaceEncryptionKey.update({
        where: { id: targetKey.id },
        data: {
          wrappedDek: null,
          status: 'shredded',
          shreddedAt,
          shreddedBy: params.actorUserId,
          shredReason: reason,
        },
      }),
      prisma.encryptedPiiRecord.updateMany({
        where: { keyId: targetKey.id },
        data: {
          isErased: true,
          erasedAt: shreddedAt,
        },
      }),
    ]);

    await this.appendAuditLog({
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      action: 'key_shredded',
      subjectType: 'workspace_encryption_key',
      subjectId: updatedKey.id,
      metadata: {
        keyVersion: updatedKey.keyVersion,
        dekFingerprint: updatedKey.dekFingerprint,
        erasedRecordCount: erasedRecords.count,
        reason,
        shreddedAt: shreddedAt.toISOString(),
      },
    });

    log.info(
      {
        workspaceId: params.workspaceId,
        keyId: updatedKey.id,
        erasedRecordCount: erasedRecords.count,
      },
      'Cryptographically shredded workspace encryption key'
    );

    return {
      keyId: updatedKey.id,
      keyVersion: updatedKey.keyVersion,
      status: updatedKey.status,
      shreddedAt,
      erasedRecordCount: erasedRecords.count,
    };
  }

  /**
   * Appends an immutable entry to the workspace's hash-chained governance audit log.
   */
  async appendAuditLog(params: {
    workspaceId: string;
    actorUserId: string | null;
    action: string;
    subjectType?: string | null;
    subjectId?: string | null;
    metadata?: Record<string, unknown>;
  }) {
    const metadataObj = params.metadata ?? {};
    const metadataHash = sha256Hex(canonicalJson(metadataObj));

    return prisma.$transaction(
      async (tx) => {
        const tail = await tx.governanceAuditLog.findFirst({
          where: { workspaceId: params.workspaceId },
          orderBy: { sequence: 'desc' },
        });
        const previousHash = tail?.entryHash ?? GOVERNANCE_GENESIS_HASH;
        const entryHash = computeGovernanceEntryHash({
          previousHash,
          workspaceId: params.workspaceId,
          action: params.action,
          subjectType: params.subjectType ?? null,
          subjectId: params.subjectId ?? null,
          metadataHash,
        });

        return tx.governanceAuditLog.create({
          data: {
            workspaceId: params.workspaceId,
            actorUserId: params.actorUserId,
            action: params.action,
            subjectType: params.subjectType ?? null,
            subjectId: params.subjectId ?? null,
            metadataHash,
            metadata: metadataObj as Prisma.InputJsonValue,
            previousHash,
            entryHash,
          },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
    );
  }

  /**
   * Verifies the integrity of a workspace's governance audit hash chain from genesis.
   */
  async verifyAuditChain(workspaceId: string): Promise<GovernanceChainVerificationResult> {
    const entries = await prisma.governanceAuditLog.findMany({
      where: { workspaceId },
      orderBy: { sequence: 'asc' },
    });

    let expectedPreviousHash = GOVERNANCE_GENESIS_HASH;
    let checkedCount = 0;

    for (const entry of entries) {
      if (entry.previousHash !== expectedPreviousHash) {
        return {
          valid: false,
          checkedCount,
          brokenAtSequence: entry.sequence,
          reason: `Sequence ${entry.sequence} previousHash mismatch`,
        };
      }

      const recomputed = computeGovernanceEntryHash({
        previousHash: entry.previousHash,
        workspaceId: entry.workspaceId,
        action: entry.action,
        subjectType: entry.subjectType,
        subjectId: entry.subjectId,
        metadataHash: entry.metadataHash,
      });

      if (recomputed !== entry.entryHash) {
        return {
          valid: false,
          checkedCount,
          brokenAtSequence: entry.sequence,
          reason: `Sequence ${entry.sequence} entryHash mismatch`,
        };
      }

      expectedPreviousHash = entry.entryHash;
      checkedCount += 1;
    }

    return {
      valid: true,
      checkedCount,
      brokenAtSequence: null,
      reason: null,
    };
  }

  /**
   * Queues and asynchronously builds a signed GDPR data portability archive
   * (JSON payload + manifest + SHA-256 checksum + HMAC signature).
   */
  async requestGdprExport(params: {
    workspaceId: string;
    requestedById: string;
    scope: 'user' | 'workspace';
    targetUserId?: string;
    ttlHours?: number;
  }) {
    if (params.scope === 'workspace') {
      await this.assertWorkspaceOwner(params.workspaceId, params.requestedById);
    } else if (params.targetUserId && params.targetUserId !== params.requestedById) {
      await this.assertWorkspaceOwner(params.workspaceId, params.requestedById);
    }

    const job = await prisma.gdprExportJob.create({
      data: {
        workspaceId: params.workspaceId,
        requestedById: params.requestedById,
        scope: params.scope,
        targetUserId: params.scope === 'user' ? params.targetUserId ?? params.requestedById : null,
        status: 'queued',
      },
    });

    await this.appendAuditLog({
      workspaceId: params.workspaceId,
      actorUserId: params.requestedById,
      action: 'gdpr_export_created',
      subjectType: 'gdpr_export_job',
      subjectId: job.id,
      metadata: { scope: params.scope, targetUserId: job.targetUserId },
    });

    const ttlHours = params.ttlHours ?? 72;
    setImmediate(() => {
      this.processGdprExportJob(job.id, ttlHours).catch((err) => {
        log.error({ err, jobId: job.id }, 'Failed to process async GDPR export job');
      });
    });

    return job;
  }

  /**
   * Builds and signs the GDPR export archive for a queued job.
   */
  async processGdprExportJob(jobId: string, ttlHours: number = 72) {
    const job = await prisma.gdprExportJob.update({
      where: { id: jobId },
      data: { status: 'processing' },
    });

    try {
      const workspace = await prisma.workspace.findUnique({
        where: { id: job.workspaceId },
        include: {
          retentionPolicy: true,
          members:
            job.scope === 'user' && job.targetUserId
              ? { where: { userId: job.targetUserId }, include: { user: { select: { id: true, email: true, createdAt: true } } } }
              : { include: { user: { select: { id: true, email: true, createdAt: true } } } },
        },
      });

      if (!workspace) {
        throw new NotFoundError('Workspace not found');
      }

      const piiRecords = await prisma.encryptedPiiRecord.findMany({
        where: {
          workspaceId: job.workspaceId,
          ...(job.scope === 'user' && job.targetUserId ? { subjectId: job.targetUserId } : {}),
        },
        include: { key: true },
        orderBy: { createdAt: 'asc' },
      });

      const exportedPii = piiRecords.map((record) => {
        if (record.isErased || record.key.status === 'shredded' || !record.key.wrappedDek) {
          return {
            id: record.id,
            subjectType: record.subjectType,
            subjectId: record.subjectId,
            fieldName: record.fieldName,
            contentHash: record.contentHash,
            status: 'cryptographically_erased',
            value: null,
          };
        }
        try {
          const dek = this.unwrapDek(record.key);
          const value = decryptWithDek(dek, {
            ciphertext: record.ciphertext,
            iv: record.iv,
            authTag: record.authTag,
          });
          return {
            id: record.id,
            subjectType: record.subjectType,
            subjectId: record.subjectId,
            fieldName: record.fieldName,
            contentHash: record.contentHash,
            status: 'active',
            value,
          };
        } catch {
          return {
            id: record.id,
            subjectType: record.subjectType,
            subjectId: record.subjectId,
            fieldName: record.fieldName,
            contentHash: record.contentHash,
            status: 'undecryptable',
            value: null,
          };
        }
      });

      const auditLogs = await prisma.governanceAuditLog.findMany({
        where: {
          workspaceId: job.workspaceId,
          ...(job.scope === 'user' && job.targetUserId ? { actorUserId: job.targetUserId } : {}),
        },
        orderBy: { sequence: 'asc' },
      });

      const archivePayload = {
        format: 'stellar-alerts-gdpr-archive/v1',
        exportedAt: new Date().toISOString(),
        workspace: {
          id: workspace.id,
          name: workspace.name,
          slug: workspace.slug,
          dataResidencyRegion: workspace.dataResidencyRegion,
        },
        scope: job.scope,
        targetUserId: job.targetUserId,
        members: workspace.members.map((m) => ({
          userId: m.userId,
          email: m.user.email,
          role: m.role,
          provisionedBy: m.provisionedBy,
          joinedAt: m.createdAt.toISOString(),
        })),
        piiRecords: exportedPii,
        governanceAuditLogs: auditLogs.map((entry) => ({
          sequence: entry.sequence,
          action: entry.action,
          subjectType: entry.subjectType,
          subjectId: entry.subjectId,
          metadataHash: entry.metadataHash,
          previousHash: entry.previousHash,
          entryHash: entry.entryHash,
          createdAt: entry.createdAt.toISOString(),
        })),
      };

      const serializedPayload = canonicalJson(archivePayload);
      const checksumSha256 = sha256Hex(serializedPayload);
      const signingSecret = env.MASTER_ENCRYPTION_KEY || 'default_gdpr_signing_key_32_bytes!';
      const signatureHmac = hmacSha256Hex(checksumSha256, signingSecret);

      const manifest = {
        jobId: job.id,
        workspaceId: job.workspaceId,
        scope: job.scope,
        dataResidencyRegion: workspace.dataResidencyRegion,
        generatedAt: new Date().toISOString(),
        recordCounts: {
          members: archivePayload.members.length,
          piiRecords: archivePayload.piiRecords.length,
          governanceAuditLogs: archivePayload.governanceAuditLogs.length,
        },
        checksumAlgorithm: 'SHA-256',
        checksumSha256,
        signatureAlgorithm: 'HMAC-SHA256',
        signatureHmac,
      };

      const completedAt = new Date();
      const expiresAt = new Date(completedAt.getTime() + ttlHours * 60 * 60 * 1000);

      return prisma.gdprExportJob.update({
        where: { id: job.id },
        data: {
          status: 'completed',
          archivePayload: archivePayload as Prisma.InputJsonValue,
          manifest: manifest as Prisma.InputJsonValue,
          checksumSha256,
          signatureHmac,
          completedAt,
          expiresAt,
        },
      });
    } catch (err: any) {
      return prisma.gdprExportJob.update({
        where: { id: job.id },
        data: {
          status: 'failed',
          error: err?.message ?? 'GDPR export failed',
        },
      });
    }
  }

  /**
   * Verifies that a downloaded GDPR export archive's checksum and HMAC signature match.
   */
  verifyGdprArchive(archivePayload: unknown, expectedChecksum: string, expectedSignature: string): boolean {
    const computedChecksum = sha256Hex(canonicalJson(archivePayload));
    if (computedChecksum !== expectedChecksum) return false;
    const signingSecret = env.MASTER_ENCRYPTION_KEY || 'default_gdpr_signing_key_32_bytes!';
    const computedSignature = hmacSha256Hex(computedChecksum, signingSecret);
    const a = Buffer.from(computedSignature, 'hex');
    const b = Buffer.from(expectedSignature, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  async getGdprExportJob(workspaceId: string, jobId: string) {
    const job = await prisma.gdprExportJob.findFirst({
      where: { id: jobId, workspaceId },
    });
    if (!job) {
      throw new NotFoundError('GDPR export job not found');
    }
    return job;
  }
}

export const dataGovernanceService = new DataGovernanceService();
