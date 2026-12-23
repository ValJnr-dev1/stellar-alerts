import { prisma } from '../lib/prisma';
import { createLogger } from '../lib/logger';
import { dataGovernanceService } from '../modules/workspaces/data-governance.service';

const log = createLogger({ worker: 'RetentionEnforcerWorker' });

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface WorkspaceRetentionResult {
  workspaceId: string;
  purgedWebhookLogs: number;
  purgedAlertHistory: number;
  purgedExportArtifacts: number;
  erasedInvoiceMemos: number;
  enforcedAt: Date;
}

export class RetentionEnforcerWorker {
  /**
   * Enforces the configured retention policy for a single workspace across:
   * - webhook delivery logs
   * - alert history (notification delivery attempts & dead letters)
   * - export artifacts (ExportJob & GdprExportJob)
   * - encrypted invoice memos
   *
   * Audit log hash chains are preserved intact; an immutable `retention_enforced`
   * entry is appended whenever records are pruned.
   */
  async enforceForWorkspace(workspaceId: string, now: Date = new Date()): Promise<WorkspaceRetentionResult> {
    const policy = await prisma.workspaceRetentionPolicy.findUnique({
      where: { workspaceId },
    });

    if (!policy || !policy.autoEnforce) {
      return {
        workspaceId,
        purgedWebhookLogs: 0,
        purgedAlertHistory: 0,
        purgedExportArtifacts: 0,
        erasedInvoiceMemos: 0,
        enforcedAt: now,
      };
    }

    const members = await prisma.workspaceMember.findMany({
      where: { workspaceId },
      select: { userId: true },
    });
    const memberUserIds = members.map((m) => m.userId);

    const webhookCutoff = new Date(now.getTime() - policy.webhookLogsTtlDays * MS_PER_DAY);
    const alertCutoff = new Date(now.getTime() - policy.alertHistoryTtlDays * MS_PER_DAY);
    const exportCutoff = new Date(now.getTime() - policy.exportArtifactsTtlDays * MS_PER_DAY);
    const memoCutoff = new Date(now.getTime() - policy.invoiceMemosTtlDays * MS_PER_DAY);

    let purgedWebhookLogs = 0;
    let purgedAlertHistory = 0;
    let purgedExportArtifacts = 0;

    if (memberUserIds.length > 0) {
      const deletedWebhookLogs = await prisma.webhookLog.deleteMany({
        where: {
          webhook: { userId: { in: memberUserIds } },
          createdAt: { lt: webhookCutoff },
        },
      });
      purgedWebhookLogs = deletedWebhookLogs.count;

      const deletedDeliveries = await prisma.notificationDeliveryAttempt.deleteMany({
        where: {
          userId: { in: memberUserIds },
          createdAt: { lt: alertCutoff },
        },
      });
      const deletedDeadLetters = await prisma.deadLetter.deleteMany({
        where: {
          userId: { in: memberUserIds },
          createdAt: { lt: alertCutoff },
        },
      });
      purgedAlertHistory = deletedDeliveries.count + deletedDeadLetters.count;

      const expiredExports = await prisma.exportJob.updateMany({
        where: {
          userId: { in: memberUserIds },
          createdAt: { lt: exportCutoff },
          status: { in: ['completed', 'failed'] },
        },
        data: {
          status: 'expired',
          fileName: null,
        },
      });
      purgedExportArtifacts += expiredExports.count;
    }

    const expiredGdprExports = await prisma.gdprExportJob.updateMany({
      where: {
        workspaceId,
        createdAt: { lt: exportCutoff },
        status: { in: ['completed', 'failed'] },
      },
      data: {
        status: 'expired',
        archivePayload: undefined,
      },
    });
    purgedExportArtifacts += expiredGdprExports.count;

    // Redact expired invoice memo PII ciphertext while keeping structural contentHash intact.
    const erasedMemos = await prisma.encryptedPiiRecord.updateMany({
      where: {
        workspaceId,
        subjectType: 'invoice_memo',
        isErased: false,
        createdAt: { lt: memoCutoff },
      },
      data: {
        ciphertext: '',
        iv: '',
        authTag: '',
        isErased: true,
        erasedAt: now,
      },
    });
    const erasedInvoiceMemos = erasedMemos.count;

    await prisma.workspaceRetentionPolicy.update({
      where: { workspaceId },
      data: { lastEnforcedAt: now },
    });

    const totalAffected =
      purgedWebhookLogs + purgedAlertHistory + purgedExportArtifacts + erasedInvoiceMemos;

    if (totalAffected > 0) {
      await dataGovernanceService.appendAuditLog({
        workspaceId,
        actorUserId: null,
        action: 'retention_enforced',
        subjectType: 'retention_policy',
        subjectId: policy.id,
        metadata: {
          purgedWebhookLogs,
          purgedAlertHistory,
          purgedExportArtifacts,
          erasedInvoiceMemos,
          enforcedAt: now.toISOString(),
        },
      });
    }

    log.info(
      {
        workspaceId,
        purgedWebhookLogs,
        purgedAlertHistory,
        purgedExportArtifacts,
        erasedInvoiceMemos,
      },
      'Completed workspace retention enforcement pass'
    );

    return {
      workspaceId,
      purgedWebhookLogs,
      purgedAlertHistory,
      purgedExportArtifacts,
      erasedInvoiceMemos,
      enforcedAt: now,
    };
  }

  /**
   * Runs retention enforcement across all workspaces with auto-enforced policies.
   */
  async runSweep(now: Date = new Date()): Promise<WorkspaceRetentionResult[]> {
    const policies = await prisma.workspaceRetentionPolicy.findMany({
      where: { autoEnforce: true },
      select: { workspaceId: true },
    });

    const results: WorkspaceRetentionResult[] = [];
    for (const policy of policies) {
      try {
        results.push(await this.enforceForWorkspace(policy.workspaceId, now));
      } catch (err) {
        log.error({ err, workspaceId: policy.workspaceId }, 'Retention enforcement failed for workspace');
      }
    }
    return results;
  }
}

export const retentionEnforcerWorker = new RetentionEnforcerWorker();
