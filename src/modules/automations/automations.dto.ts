import { z } from 'zod';
import { paginationQuerySchema } from '../../common/utils/pagination';

export const triggerTypeEnum = z.enum([
  'SCHEDULE_ANNUAL',
  'EVENT_RELATIVE',
  'SCHEDULE_ONCE',
  'EXTERNAL_EVENT',
  'SCHEDULE_RECURRING',
]);

export const automationStatusEnum = z.enum(['Draft', 'Active', 'Paused', 'Disabled']);

export const listAutomationsQuerySchema = paginationQuerySchema.extend({
  customerId: z.string().uuid().optional(),
  status: automationStatusEnum.optional(),
  type: z.string().trim().max(64).optional(),
});

export const automationIdParamsSchema = z.object({
  id: z.string().uuid('Valid automation ID is required'),
});

export const createAutomationDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    templateId: z.string().uuid().nullable().optional(),
    name: z.string().trim().min(2).max(191),
    description: z.string().trim().max(2000).nullable().optional(),
    type: z.string().trim().min(2).max(64),
    triggerType: triggerTypeEnum,
    quietHours: z.record(z.string(), z.unknown()).nullable().optional(),
    conditions: z.record(z.string(), z.unknown()).nullable().optional(),
    audienceConfig: z.record(z.string(), z.unknown()).nullable().optional(),
    variableMappings: z.record(z.string(), z.unknown()).nullable().optional(),
    schedule: z.record(z.string(), z.unknown()).nullable().optional(),
    status: automationStatusEnum.default('Draft'),
  })
  .strict();

export const updateAutomationDtoSchema = createAutomationDtoSchema
  .omit({ customerId: true })
  .partial()
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided to update automation',
  });

export const testAutomationDtoSchema = z
  .object({
    recipientName: z.string().trim().min(1).max(191).default('Test Recipient'),
    recipientPhone: z.string().trim().min(6).max(32),
  })
  .strict();

export type ListAutomationsQuery = z.infer<typeof listAutomationsQuerySchema>;
export type CreateAutomationDto = z.infer<typeof createAutomationDtoSchema>;
export type UpdateAutomationDto = z.infer<typeof updateAutomationDtoSchema>;
export type TestAutomationDto = z.infer<typeof testAutomationDtoSchema>;
