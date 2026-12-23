import { FastifyInstance } from 'fastify';
import { authenticateHook } from '../../middleware/auth.middleware';
import { requirePlatformRole } from '../../middleware/workspace-auth.middleware';
import { dlqController } from './dlq.controller';
import { healthController } from './health.controller';

export async function adminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticateHook);
  app.addHook(
    'preHandler',
    requirePlatformRole(['platform_admin', 'secops'], {
      errorCode: 'ADMIN_REQUIRED',
      errorMessage: 'Administrator privileges required',
    }),
  );

  app.get('/admin/dlq', dlqController.inspect.bind(dlqController));
  app.post('/admin/dlq/replay', dlqController.replay.bind(dlqController));
  app.post('/admin/dlq/retry', dlqController.retry.bind(dlqController));
  app.post('/admin/dlq/purge', dlqController.purge.bind(dlqController));
  app.delete('/admin/dlq/purge', dlqController.purgeQueue.bind(dlqController));
  app.get('/admin/health/db', healthController.dbhealth);
}
