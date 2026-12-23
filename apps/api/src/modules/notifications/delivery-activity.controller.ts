import { FastifyReply, FastifyRequest } from 'fastify';
import {
  AuthenticationError,
  ValidationError,
  zodValidationError,
} from '../../lib/errors';
import { CursorError } from '../../utils/pagination';
import {
  deliveryActivityIdParamsSchema,
  listDeliveryActivityQuerySchema,
} from './delivery-activity.schema';
import { deliveryActivityService } from './delivery-activity.service';

export class DeliveryActivityController {
  /**
   * GET /notifications/deliveries
   * Workspace-scoped, cursor-paginated notification delivery history (#1212).
   */
  async list(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user || !request.workspaceContext) {
      throw new AuthenticationError('Authentication and active workspace required.', 'AUTH_REQUIRED');
    }

    const parsed = listDeliveryActivityQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw zodValidationError(parsed, 'Invalid delivery history query');
    }

    try {
      const result = await deliveryActivityService.list(
        request.workspaceContext.workspaceId,
        parsed.data,
      );
      return reply.send({
        success: true,
        workspaceId: result.workspaceId,
        deliveries: result.items,
        pagination: result.pagination,
      });
    } catch (err) {
      if (err instanceof CursorError) {
        throw new ValidationError('Invalid cursor', [
          { path: ['cursor'], message: err.message },
        ]);
      }
      throw err;
    }
  }

  /**
   * GET /notifications/deliveries/:id
   * Workspace-scoped detail for a single delivery and its attempts (#1212).
   */
  async getById(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user || !request.workspaceContext) {
      throw new AuthenticationError('Authentication and active workspace required.', 'AUTH_REQUIRED');
    }

    const parsed = deliveryActivityIdParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      throw zodValidationError(parsed, 'Invalid delivery id');
    }

    const delivery = await deliveryActivityService.getById(
      parsed.data.id,
      request.workspaceContext.workspaceId,
    );

    return reply.send({
      success: true,
      workspaceId: request.workspaceContext.workspaceId,
      delivery,
    });
  }

  /**
   * POST /notifications/deliveries/:id/retry
   * Retries an eligible failed/quarantined delivery using the existing
   * idempotent dead-letter replay or dispatch workflow (#1212).
   */
  async retry(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user || !request.workspaceContext) {
      throw new AuthenticationError('Authentication and active workspace required.', 'AUTH_REQUIRED');
    }

    const parsed = deliveryActivityIdParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      throw zodValidationError(parsed, 'Invalid delivery id');
    }

    const result = await deliveryActivityService.retry(
      parsed.data.id,
      request.user.id,
      request.workspaceContext.workspaceId,
    );

    return reply.send(result);
  }
}

export const deliveryActivityController = new DeliveryActivityController();
