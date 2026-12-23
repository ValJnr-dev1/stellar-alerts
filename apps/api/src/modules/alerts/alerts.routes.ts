import type { FastifyInstance } from 'fastify';
import {
  registerSseAlertStreamRoutes,
  type SseRouteOptions,
} from './sse-stream.controller';
import { registerSagaRoutes } from './saga.routes';
import { registerSep1DriftRoutes, type Sep1DriftRouteOptions } from './sep1-drift.routes';

/** Alert routes mounted at /api/v1 (see app.ts). */
export async function alertsRoutes(
  app: FastifyInstance,
  options: SseRouteOptions & Sep1DriftRouteOptions = {},
): Promise<void> {
  await registerSseAlertStreamRoutes(app, options);
  await registerSagaRoutes(app);
  await registerSep1DriftRoutes(app, options);
}
