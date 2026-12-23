import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateHook } from '../../middleware/auth.middleware';
import { zodValidationError } from '../../lib/errors';
import {
  TaxCurrency,
  TaxJurisdiction,
  taxPackGeneratorService,
} from '../freelancer/tax-pack.service';
import { CostBasisMethod } from '../freelancer/cost-basis';

const querySchema = z.object({
  year: z.coerce.number().int().min(2014).max(2100).optional(),
  workspaceId: z.string().min(1).optional(),
  jurisdiction: z
    .enum(['US_IRS', 'UK_HMRC', 'EU_DAC8', 'CA_CRA', 'AU_ATO', 'GLOBAL'])
    .optional()
    .default('US_IRS'),
  currency: z.enum(['USD', 'EUR', 'GBP', 'CAD', 'AUD']).optional().default('USD'),
  method: z.enum(['FIFO', 'LIFO']).optional().default('FIFO'),
});

const generateBodySchema = querySchema.extend({
  fxRates: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  format: z.enum(['json', 'csv', '1099-da', 'pdf']).optional().default('json'),
});

export async function taxPackRoutes(app: FastifyInstance) {
  app.register(async (authed) => {
    authed.addHook('preHandler', authenticateHook);

    authed.get('/exports/tax-pack/summary', async (request, reply) => {
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success) throw zodValidationError(parsed);

      const summary = await taxPackGeneratorService.generateSummary({
        userId: request.user?.id,
        workspaceId: parsed.data.workspaceId,
        taxYear: parsed.data.year ?? new Date().getUTCFullYear(),
        jurisdiction: parsed.data.jurisdiction as TaxJurisdiction,
        currency: parsed.data.currency as TaxCurrency,
        method: parsed.data.method as CostBasisMethod,
      });

      return reply.send({ data: summary });
    });

    authed.get('/exports/tax-pack/csv', async (request, reply) => {
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success) throw zodValidationError(parsed);

      const taxYear = parsed.data.year ?? new Date().getUTCFullYear();
      const summary = await taxPackGeneratorService.generateSummary({
        userId: request.user?.id,
        workspaceId: parsed.data.workspaceId,
        taxYear,
        jurisdiction: parsed.data.jurisdiction as TaxJurisdiction,
        currency: parsed.data.currency as TaxCurrency,
        method: parsed.data.method as CostBasisMethod,
      });

      const csv = taxPackGeneratorService.generateIncomeCsv(summary);
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="stellar-tax-income-${taxYear}.csv"`)
        .send(csv);
    });

    authed.get('/exports/tax-pack/1099-da', async (request, reply) => {
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success) throw zodValidationError(parsed);

      const taxYear = parsed.data.year ?? new Date().getUTCFullYear();
      const summary = await taxPackGeneratorService.generateSummary({
        userId: request.user?.id,
        workspaceId: parsed.data.workspaceId,
        taxYear,
        jurisdiction: 'US_IRS',
        currency: parsed.data.currency as TaxCurrency,
        method: parsed.data.method as CostBasisMethod,
      });

      const csv = taxPackGeneratorService.generateForm1099DaCsv(summary);
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="stellar-form-1099-da-${taxYear}.csv"`)
        .send(csv);
    });

    authed.get('/exports/tax-pack/pdf', async (request, reply) => {
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success) throw zodValidationError(parsed);

      const taxYear = parsed.data.year ?? new Date().getUTCFullYear();
      const summary = await taxPackGeneratorService.generateSummary({
        userId: request.user?.id,
        workspaceId: parsed.data.workspaceId,
        taxYear,
        jurisdiction: parsed.data.jurisdiction as TaxJurisdiction,
        currency: parsed.data.currency as TaxCurrency,
        method: parsed.data.method as CostBasisMethod,
      });

      const pdfBuffer = await taxPackGeneratorService.generatePdfBuffer(summary);
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `attachment; filename="stellar-tax-pack-${taxYear}.pdf"`)
        .send(pdfBuffer);
    });

    authed.post('/exports/tax-pack/generate', async (request, reply) => {
      const parsed = generateBodySchema.safeParse(request.body);
      if (!parsed.success) throw zodValidationError(parsed);

      const taxYear = parsed.data.year ?? new Date().getUTCFullYear();
      const summary = await taxPackGeneratorService.generateSummary({
        userId: request.user?.id,
        workspaceId: parsed.data.workspaceId,
        taxYear,
        jurisdiction: parsed.data.jurisdiction as TaxJurisdiction,
        currency: parsed.data.currency as TaxCurrency,
        method: parsed.data.method as CostBasisMethod,
        fxRates: parsed.data.fxRates,
      });

      switch (parsed.data.format) {
        case 'csv':
          return reply
            .header('Content-Type', 'text/csv; charset=utf-8')
            .header('Content-Disposition', `attachment; filename="stellar-tax-income-${taxYear}.csv"`)
            .send(taxPackGeneratorService.generateIncomeCsv(summary));
        case '1099-da':
          return reply
            .header('Content-Type', 'text/csv; charset=utf-8')
            .header('Content-Disposition', `attachment; filename="stellar-form-1099-da-${taxYear}.csv"`)
            .send(taxPackGeneratorService.generateForm1099DaCsv(summary));
        case 'pdf': {
          const pdfBuffer = await taxPackGeneratorService.generatePdfBuffer(summary);
          return reply
            .header('Content-Type', 'application/pdf')
            .header('Content-Disposition', `attachment; filename="stellar-tax-pack-${taxYear}.pdf"`)
            .send(pdfBuffer);
        }
        case 'json':
        default:
          return reply.send({ data: summary });
      }
    });
  });
}
