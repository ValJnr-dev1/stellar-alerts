import { z } from 'zod';
import { cursorSchema, limitSchema } from '../../utils/pagination';

export const DELIVERY_ACTIVITY_STATUS_FILTERS = [
  'queued',
  'retrying',
  'delivered',
  'quarantined',
  'terminal_failure',
  'suppressed',
  'skipped',
  // Raw persisted NotificationDelivery.status aliases for API ergonomics
  'pending',
  'in_progress',
  'failed',
  'exhausted',
] as const;

export type DeliveryActivityStatusFilter = (typeof DELIVERY_ACTIVITY_STATUS_FILTERS)[number];

export const deliveryActivityIdParamsSchema = z.object({
  id: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/, 'Invalid notification delivery id'),
});

export const listDeliveryActivityQuerySchema = z
  .object({
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    channel: z.string().trim().min(1).max(60).optional(),
    walletId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{1,64}$/, 'Invalid wallet id')
      .optional(),
    status: z.enum(DELIVERY_ACTIVITY_STATUS_FILTERS).optional(),
    q: z.string().trim().max(200).optional(),
    limit: limitSchema,
    cursor: cursorSchema,
  })
  .refine(
    (data) => {
      if (!data.from || !data.to) return true;
      return Date.parse(data.from) <= Date.parse(data.to);
    },
    {
      message: '`from` must be earlier than or equal to `to`',
      path: ['from'],
    },
  );

export type ListDeliveryActivityQuery = z.infer<typeof listDeliveryActivityQuerySchema>;
