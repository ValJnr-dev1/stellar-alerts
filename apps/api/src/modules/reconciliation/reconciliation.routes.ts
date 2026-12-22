import type { FastifyInstance } from 'fastify';
import {
  ProviderNormalizerService,
  type OnChainStellarPayment,
} from './provider-normalizer.service';

export interface ReconciliationRouteDeps {
  normalizer?: ProviderNormalizerService;
  getProviderSecret(provider: string): Promise<string>;
  getOnChainPayments(workspaceId?: string): Promise<OnChainStellarPayment[]>;
}

export function registerReconciliationRoutes(
  app: FastifyInstance,
  deps: ReconciliationRouteDeps,
) {
  const normalizer = deps.normalizer ?? new ProviderNormalizerService();

  app.post('/reconciliation/webhooks/:provider', async (request: any, reply) => {
    const provider = String(request.params.provider);
    const rawBody =
      typeof request.body === 'string' ? request.body : JSON.stringify(request.body ?? {});
    const signatureHeader =
      (request.headers['x-provider-signature'] as string | undefined) ??
      (request.headers['x-signature'] as string | undefined);

    const secret = await deps.getProviderSecret(provider);
    const payments = await deps.getOnChainPayments();

    try {
      const result = normalizer.ingestAndReconcile({
        provider,
        rawBody,
        signatureHeader,
        secret,
        onChainPayments: payments,
      });
      return reply.code(result.duplicate ? 200 : 201).send(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Reconciliation error';
      const code = message.includes('signature') ? 401 : 400;
      return reply.code(code).send({ error: message });
    }
  });
}
