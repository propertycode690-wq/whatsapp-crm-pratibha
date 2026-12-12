import { z } from 'zod';
import { paginationQuerySchema } from '../../common/utils/pagination';

export const listNotificationsQuerySchema = paginationQuerySchema.extend({
  unreadOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

export const notificationIdParamsSchema = z.object({
  id: z.string().uuid('Valid notification ID is required'),
});

export type ListNotificationsQuery = z.infer<typeof listNotificationsQuerySchema>;
