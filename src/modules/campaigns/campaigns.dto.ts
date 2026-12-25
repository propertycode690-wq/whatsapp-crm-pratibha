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

export const listFailedRecipientsQuerySchema = paginationQuerySchema.extend({
  customerId: z.string().uuid().optional(),
  campaignId: z.string().uuid().optional(),
  search: z.string().trim().max(120).optional(),
});
export type ListFailedRecipientsQuery = z.infer<typeof listFailedRecipientsQuerySchema>;

export const campaignIdParamsSchema = z.object({
  id: z.string().uuid('Valid campaign ID is required'),
});

export const campaignSegmentFilterSchema = z
  .object({
    source: z
      .enum(['ALL_CONTACTS', 'CONTACTS_FILTER', 'AUDIENCE_GROUP', 'CSV_IMPORT', 'MANUAL'])
      .default('AUDIENCE_GROUP'),
    groupName: z.string().trim().max(128).nullable().optional(),
    label: z.string().trim().max(64).nullable().optional(),
    channel: z.string().trim().max(32).nullable().optional(),
    consentStatus: z.enum(['Opted_In', 'Consent_Pending', 'Opted_Out']).nullable().optional(),
    search: z.string().trim().max(120).nullable().optional(),
  })
  .strict();

export const createCampaignDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    templateId: z.string().uuid().nullable().optional(),
    channel: z.enum(['WhatsApp', 'Telegram']).default('WhatsApp'),
    name: z.string().trim().min(2).max(191),
    description: z.string().trim().max(4096).nullable().optional(),
    type: z.enum(['Bulk', 'Manual']).default('Bulk'),
    audienceSource: z.string().trim().min(1).max(32).default('GROUP'),
    telegramAudienceMode: z.enum(['ALL_OPTED_IN', 'SELECTED', 'GROUPS']).optional(),
    audienceGroupName: z.string().trim().max(128).nullable().optional(),
    groupIds: z.array(z.string().uuid()).max(100).optional(),
    scheduledFor: z.coerce.date().nullable().optional(),
    timezone: z.string().trim().max(64).nullable().optional(),
    segment: campaignSegmentFilterSchema.optional(),
    variableMappings: z.record(z.string(), z.unknown()).nullable().optional(),
    recipients: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(191),
          phone: z.string().trim().min(1).max(32),
        })
      )
      .max(1000)
      .optional(),
  })
  .strict();

export const estimateCampaignCostDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    templateId: z.string().uuid().nullable().optional(),
    channel: z.enum(['WhatsApp', 'Telegram']).default('WhatsApp'),
    segment: campaignSegmentFilterSchema.optional(),
    groupIds: z.array(z.string().uuid()).max(100).optional(),
    recipientsCount: z.coerce.number().int().min(0).max(50000).optional(),
  })
  .strict();

export const testSendCampaignDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    templateId: z.string().uuid().nullable().optional(),
    phone: z.string().trim().min(6).max(32),
    name: z.string().trim().min(1).max(191).default('Test Recipient'),
    message: z.string().trim().max(2000).optional(),
    variables: z.array(z.string().max(500)).max(20).optional(),
    /** Same shape a campaign saves, so the test uses the values chosen in the form. */
    variableMappings: z.record(z.string(), z.unknown()).nullable().optional(),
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
          phone: z.string().trim().min(1).max(32),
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
    description: z.string().trim().max(4096).nullable().optional(),
    audienceGroupName: z.string().trim().max(128).nullable().optional(),
    scheduledFor: z.coerce.date().nullable().optional(),
    timezone: z.string().trim().max(64).nullable().optional(),
    variableMappings: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided to update campaign',
  });

export type ListCampaignsQuery = z.infer<typeof listCampaignsQuerySchema>;
export type CreateCampaignDto = z.infer<typeof createCampaignDtoSchema>;
export type UpdateCampaignDto = z.infer<typeof updateCampaignDtoSchema>;
export type ImportAudienceCsvDto = z.infer<typeof importAudienceCsvDtoSchema>;
export type CampaignSegmentFilter = z.infer<typeof campaignSegmentFilterSchema>;
export type EstimateCampaignCostDto = z.infer<typeof estimateCampaignCostDtoSchema>;
export type TestSendCampaignDto = z.infer<typeof testSendCampaignDtoSchema>;
