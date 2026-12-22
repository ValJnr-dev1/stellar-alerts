import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateHook } from '../../middleware/auth.middleware';
import { requirePlatformRole } from '../../middleware/platform-role.middleware';
import { ValidationError } from '../../lib/errors';
import {
  ComplianceEvidenceBundle,
  ComplianceEvidenceService,
  complianceEvidenceService,
  verifyComplianceBundle,
} from './compliance-evidence.service';

const generateBundleSchema = z.object({
  from: z.string().datetime(),
  to: z.string().datetime(),
});

const verifyBundleSchema = z.object({
  bundle: z.object({
    manifest: z.object({
      schemaVersion: z.literal('1.0.0'),
      framework: z.literal('SOC2_TYPE_II'),
      bundleId: z.string().min(1),
      period: z.object({
        from: z.string().min(1),
        to: z.string().min(1),
      }),
      generatedAt: z.string().min(1),
      signingKeyId: z.string().min(1),
      publicKeyPem: z.string().min(1),
      signatureAlgorithm: z.literal('Ed25519'),
      files: z.array(
        z.object({
          path: z.string().min(1),
          sha256: z.string().length(64),
          bytes: z.number().int().nonnegative(),
          contentType: z.string().min(1),
        })
      ),
      signature: z.string().min(1),
    }),
    files: z.record(z.string(), z.string()),
  }),
  trustedPublicKeyPem: z.string().min(1).optional(),
});

export function createComplianceEvidenceRoutes(
  service: ComplianceEvidenceService = complianceEvidenceService
) {
  return async function complianceEvidenceRoutes(app: FastifyInstance) {
    const gate = [
      authenticateHook,
      requirePlatformRole(['secops', 'platform_admin']),
    ];

    for (const prefix of ['/internal/compliance/evidence', '/secops/compliance/evidence']) {
      app.get(`${prefix}/public-key`, { preHandler: gate }, async () => {
        return service.getPublicKeyInfo();
      });

      app.post(prefix, { preHandler: gate }, async (request, reply) => {
        const parsed = generateBundleSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError(
            'Invalid compliance evidence period payload.',
            parsed.error.flatten()
          );
        }

        const from = new Date(parsed.data.from);
        const to = new Date(parsed.data.to);
        if (from.getTime() > to.getTime()) {
          throw new ValidationError(
            'Audit period "from" must be earlier than or equal to "to".'
          );
        }

        const user = request.user as { id: string; platformRole?: string };
        const bundle = await service.generateBundle(
          { from, to },
          {
            actor: { id: user.id, role: user.platformRole ?? 'secops' },
            recordAuditLog: true,
          }
        );

        return reply.code(201).send(bundle);
      });

      app.post(`${prefix}/verify`, { preHandler: gate }, async (request, reply) => {
        const parsed = verifyBundleSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError(
            'Invalid compliance evidence bundle payload.',
            parsed.error.flatten()
          );
        }

        const result = verifyComplianceBundle(
          parsed.data.bundle as ComplianceEvidenceBundle,
          { trustedPublicKeyPem: parsed.data.trustedPublicKeyPem }
        );

        return reply.code(result.valid ? 200 : 422).send(result);
      });
    }
  };
}

export const complianceEvidenceRoutes = createComplianceEvidenceRoutes();
