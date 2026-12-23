import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { DataResidencyRegion } from '../../../generated/prisma/client';
import { authenticateHook } from '../../middleware/auth.middleware';
import { zodValidationError } from '../../lib/errors';
import { dataGovernanceService } from './data-governance.service';

const pinResidencySchema = z.object({
  region: z.nativeEnum(DataResidencyRegion),
});

const retentionPolicySchema = z.object({
  webhookLogsTtlDays: z.number().int().min(1).max(3650).optional(),
  alertHistoryTtlDays: z.number().int().min(1).max(3650).optional(),
  exportArtifactsTtlDays: z.number().int().min(1).max(3650).optional(),
  invoiceMemosTtlDays: z.number().int().min(1).max(3650).optional(),
  autoEnforce: z.boolean().optional(),
});

const shredKeySchema = z.object({
  keyId: z.string().min(1).optional(),
  reason: z.string().min(1).max(500).optional(),
});

const gdprExportSchema = z.object({
  scope: z.enum(['user', 'workspace']),
  targetUserId: z.string().min(1).optional(),
  ttlHours: z.number().int().min(1).max(720).optional(),
});

export async function dataGovernanceRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticateHook);

  app.put('/workspaces/:workspaceId/governance/residency', async (request, reply) => {
    const { workspaceId } = request.params as { workspaceId: string };
    const parsed = pinResidencySchema.safeParse(request.body);
    if (!parsed.success) throw zodValidationError(parsed);

    const workspace = await dataGovernanceService.pinDataResidency(
      workspaceId,
      request.user!.id,
      parsed.data.region
    );
    return reply.send(workspace);
  });

  app.get('/workspaces/:workspaceId/governance/retention', async (request, reply) => {
    const { workspaceId } = request.params as { workspaceId: string };
    const policy = await dataGovernanceService.getRetentionPolicy(workspaceId);
    return reply.send({ policy });
  });

  app.put('/workspaces/:workspaceId/governance/retention', async (request, reply) => {
    const { workspaceId } = request.params as { workspaceId: string };
    const parsed = retentionPolicySchema.safeParse(request.body);
    if (!parsed.success) throw zodValidationError(parsed);

    const policy = await dataGovernanceService.configureRetentionPolicy(
      workspaceId,
      request.user!.id,
      parsed.data
    );
    return reply.send(policy);
  });

  app.post('/workspaces/:workspaceId/governance/keys/rotate', async (request, reply) => {
    const { workspaceId } = request.params as { workspaceId: string };
    const key = await dataGovernanceService.rotateWorkspaceKey(workspaceId, request.user!.id);
    return reply.code(201).send({
      id: key.id,
      keyVersion: key.keyVersion,
      dekFingerprint: key.dekFingerprint,
      status: key.status,
      createdAt: key.createdAt,
    });
  });

  app.post('/workspaces/:workspaceId/governance/keys/shred', async (request, reply) => {
    const { workspaceId } = request.params as { workspaceId: string };
    const parsed = shredKeySchema.safeParse(request.body ?? {});
    if (!parsed.success) throw zodValidationError(parsed);

    const result = await dataGovernanceService.shredWorkspaceKey({
      workspaceId,
      keyId: parsed.data.keyId,
      actorUserId: request.user!.id,
      reason: parsed.data.reason,
    });
    return reply.send(result);
  });

  app.get('/workspaces/:workspaceId/governance/audit/verify', async (request, reply) => {
    const { workspaceId } = request.params as { workspaceId: string };
    const result = await dataGovernanceService.verifyAuditChain(workspaceId);
    return reply.send(result);
  });

  app.post('/workspaces/:workspaceId/governance/gdpr-exports', async (request, reply) => {
    const { workspaceId } = request.params as { workspaceId: string };
    const parsed = gdprExportSchema.safeParse(request.body);
    if (!parsed.success) throw zodValidationError(parsed);

    const job = await dataGovernanceService.requestGdprExport({
      workspaceId,
      requestedById: request.user!.id,
      scope: parsed.data.scope,
      targetUserId: parsed.data.targetUserId,
      ttlHours: parsed.data.ttlHours,
    });
    return reply.code(202).send(job);
  });

  app.get('/workspaces/:workspaceId/governance/gdpr-exports/:jobId', async (request, reply) => {
    const { workspaceId, jobId } = request.params as { workspaceId: string; jobId: string };
    const job = await dataGovernanceService.getGdprExportJob(workspaceId, jobId);
    return reply.send(job);
  });
}
