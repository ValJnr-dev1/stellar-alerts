import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticate, requireScopes } from '../../middleware/rbac.middleware';
import { ValidationError, zodValidationError } from '../../lib/errors';
import {
  TransformError,
  getSampleTransformEvent,
  webhookTransformEngine,
} from './transform-engine';

const unknownRecord = z.record(z.string(), z.unknown());
const expressionSchema = z.union([z.string().max(16 * 1024), unknownRecord]);

export const webhookTransformPreviewSchema = z
  .object({
    expression: expressionSchema.optional(),
    mapping: unknownRecord.optional(),
    template: z.string().max(16 * 1024).optional(),
    eventType: z.enum(['payment', 'soroban']).optional(),
    payload: unknownRecord.optional(),
    event: unknownRecord.optional(),
    sample: unknownRecord.optional(),
  })
  .strict()
  .refine((data) => data.expression !== undefined || data.mapping !== undefined || data.template !== undefined, {
    message: 'expression, mapping, or template is required',
    path: ['expression'],
  });

export type WebhookTransformPreviewInput = z.infer<typeof webhookTransformPreviewSchema>;

export class WebhookTransformController {
  async preview(request: FastifyRequest, reply: FastifyReply) {
    const parsed = webhookTransformPreviewSchema.safeParse(request.body);
    if (!parsed.success) {
      throw zodValidationError(parsed, 'Invalid transform preview request');
    }

    const input = parsed.data;
    const expression = input.expression ?? input.mapping ?? input.template;
    const eventType = input.eventType ?? 'payment';
    const envelope = input.payload ?? input.event ?? input.sample ?? getSampleTransformEvent(eventType);

    try {
      const result = webhookTransformEngine.preview(envelope, expression as string | Record<string, unknown>);
      return reply.send({
        success: true,
        eventType,
        input: envelope,
        output: result.output,
        payload: result.output,
        bytes: result.bytes,
        durationMs: result.durationMs,
        limits: {
          maxTimeMs: webhookTransformEngine.maxTimeMs,
          maxOutputBytes: webhookTransformEngine.maxOutputBytes,
        },
      });
    } catch (error) {
      if (error instanceof TransformError) {
        throw new ValidationError(error.message, { code: error.code }, error.code);
      }
      throw error;
    }
  }

  async validate(request: FastifyRequest, reply: FastifyReply) {
    const parsed = webhookTransformPreviewSchema.safeParse(request.body);
    if (!parsed.success) {
      throw zodValidationError(parsed, 'Invalid transform validation request');
    }
    const input = parsed.data;
    const expression = input.expression ?? input.mapping ?? input.template;
    const validation = webhookTransformEngine.validateExpression(expression);
    return reply.send({ success: validation.valid, ...validation });
  }
}

export const webhookTransformController = new WebhookTransformController();

/**
 * Durable webhook transform preview API (#1174). Registered both under the
 * documented `/api/v1/webhooks/transforms/preview` path and the legacy
 * `/webhooks/...` path used by other webhook routes.
 */
export async function webhookTransformRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate);
  const adminScope = requireScopes('webhooks:admin');

  for (const path of [
    '/api/v1/webhooks/transforms/preview',
    '/webhooks/transforms/preview',
    '/webhooks/transforms/test',
  ]) {
    app.post(
      path,
      { preHandler: [adminScope] },
      webhookTransformController.preview.bind(webhookTransformController),
    );
  }

  for (const path of ['/api/v1/webhooks/transforms/validate', '/webhooks/transforms/validate']) {
    app.post(
      path,
      { preHandler: [adminScope] },
      webhookTransformController.validate.bind(webhookTransformController),
    );
  }
}
