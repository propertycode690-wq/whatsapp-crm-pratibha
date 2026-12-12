import { z } from 'zod';
import { paginationQuerySchema } from '../../common/utils/pagination';

export const campaignStatusEnum = z.enum([
  'Draft',
  'Scheduled',
  'Running',
  'Paused',
  'Completed',
  'Cancelled',
]);

export const listCampaignsQuerySchema = paginationQuerySchema.extend({
  customerId: z.string().uuid().optional(),
  status: campaignStatusEnum.optional(),
});

export const campaignIdParamsSchema = z.object({
  id: z.string().uuid('Valid campaign ID is required'),
});

export const createCampaignDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    templateId: z.string().uuid().nullable().optional(),
    channel: z.enum(['WhatsApp', 'Telegram']).default('WhatsApp'),
    name: z.string().trim().min(2).max(191),
    description: z.string().trim().max(2000).nullable().optional(),
    type: z.enum(['Bulk', 'Manual']).default('Bulk'),
    audienceSource: z.string().trim().min(1).max(32).default('GROUP'),
    audienceGroupName: z.string().trim().max(128).nullable().optional(),
    scheduledFor: z.coerce.date().nullable().optional(),
    timezone: z.string().trim().max(64).nullable().optional(),
    recipients: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(191),
          phone: z.string().trim().min(6).max(32),
        })
      )
      .max(1000)
      .optional(),
  })
  .strict();

export const importAudienceCsvDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    groupName: z.string().trim().min(2).max(128),
    contacts: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(191),
          phone: z.string().trim().min(6).max(32),
          email: z.string().trim().email().max(191).nullable().optional(),
          city: z.string().trim().max(64).nullable().optional(),
          dob: z.string().trim().max(32).nullable().optional(),
        })
      )
      .min(1)
      .max(5000),
  })
  .strict();

export const updateCampaignDtoSchema = z
  .object({
    templateId: z.string().uuid().nullable().optional(),
    name: z.string().trim().min(2).max(191).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    audienceGroupName: z.string().trim().max(128).nullable().optional(),
    scheduledFor: z.coerce.date().nullable().optional(),
    timezone: z.string().trim().max(64).nullable().optional(),
  })
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided to update campaign',
  });

export type ListCampaignsQuery = z.infer<typeof listCampaignsQuerySchema>;
export type CreateCampaignDto = z.infer<typeof createCampaignDtoSchema>;
export type UpdateCampaignDto = z.infer<typeof updateCampaignDtoSchema>;
export type ImportAudienceCsvDto = z.infer<typeof importAudienceCsvDtoSchema>;
