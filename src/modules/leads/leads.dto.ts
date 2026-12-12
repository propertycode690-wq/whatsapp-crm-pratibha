import { z } from 'zod';
import { paginationQuerySchema } from '../../common/utils/pagination';

export const leadStageEnum = z.enum(['New', 'Qualified', 'Follow_up', 'Converted', 'Lost']);
export const consentStatusEnum = z.enum(['Opted_In', 'Consent_Pending', 'Opted_Out']);

export const listLeadsQuerySchema = paginationQuerySchema.extend({
  customerId: z.string().uuid().optional(),
  createdByUserId: z.string().uuid().optional(),
  unassignedOnly: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((v) => v === true || v === 'true')
    .optional(),
  stage: leadStageEnum.optional(),
  source: z.string().trim().max(64).optional(),
  assignedTo: z.string().uuid().optional(),
});

export const leadIdParamsSchema = z.object({
  id: z.string().uuid('Valid lead ID is required'),
});

export const createLeadDtoSchema = z
  .object({
    customerId: z.string().uuid().nullable().optional(),
    name: z.string().trim().min(1).max(191),
    phone: z.string().trim().min(6).max(32),
    email: z.string().trim().email().max(191).nullable().optional(),
    companyName: z.string().trim().max(191).nullable().optional(),
    country: z.string().trim().max(64).nullable().optional(),
    interestedCountry: z.string().trim().max(64).nullable().optional(),
    source: z.string().trim().min(1).max(64).default('Manual'),
    stage: leadStageEnum.default('New'),
    consentStatus: consentStatusEnum.default('Consent_Pending'),
    assignedTo: z.string().uuid().nullable().optional(),
    nextFollowupAt: z.coerce.date().nullable().optional(),
    externalLeadId: z.string().trim().max(128).nullable().optional(),
    externalCampaignId: z.string().trim().max(128).nullable().optional(),
    externalCampaignName: z.string().trim().max(191).nullable().optional(),
    externalAdId: z.string().trim().max(128).nullable().optional(),
    externalFormId: z.string().trim().max(128).nullable().optional(),
  })
  .strict();

export const updateLeadDtoSchema = z
  .object({
    name: z.string().trim().min(1).max(191).optional(),
    phone: z.string().trim().min(6).max(32).optional(),
    email: z.string().trim().email().max(191).nullable().optional(),
    companyName: z.string().trim().max(191).nullable().optional(),
    country: z.string().trim().max(64).nullable().optional(),
    interestedCountry: z.string().trim().max(64).nullable().optional(),
    source: z.string().trim().min(1).max(64).optional(),
    stage: leadStageEnum.optional(),
    consentStatus: consentStatusEnum.optional(),
    nextFollowupAt: z.coerce.date().nullable().optional(),
  })
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided to update lead',
  });

export const bulkImportLeadsDtoSchema = z
  .object({
    source: z.string().trim().min(1).max(64).default('CSV Import'),
    duplicateStrategy: z.enum(['skip', 'update', 'merge']).default('skip'),
    leads: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(191),
          phone: z.string().trim().min(6).max(32),
          email: z.string().trim().email().max(191).nullable().optional(),
          companyName: z.string().trim().max(191).nullable().optional(),
          country: z.string().trim().max(64).nullable().optional(),
          interestedCountry: z.string().trim().max(64).nullable().optional(),
          source: z.string().trim().min(1).max(64).optional(),
          stage: leadStageEnum.optional(),
          consentStatus: consentStatusEnum.optional(),
          externalCampaignId: z.string().trim().max(128).nullable().optional(),
          externalCampaignName: z.string().trim().max(191).nullable().optional(),
          externalAdId: z.string().trim().max(128).nullable().optional(),
          externalFormId: z.string().trim().max(128).nullable().optional(),
        })
      )
      .min(1)
      .max(2000),
  })
  .strict();

export const assignLeadDtoSchema = z
  .object({
    assignedTo: z.string().uuid().nullable(),
  })
  .strict();

export const mergeLeadDtoSchema = z
  .object({
    sourceLeadId: z.string().uuid('Valid sourceLeadId is required'),
  })
  .strict();

export const createLeadNoteDtoSchema = z
  .object({
    content: z.string().trim().min(1).max(2000),
  })
  .strict();

export type ListLeadsQuery = z.infer<typeof listLeadsQuerySchema>;
export type CreateLeadDto = z.infer<typeof createLeadDtoSchema>;
export type UpdateLeadDto = z.infer<typeof updateLeadDtoSchema>;
export type BulkImportLeadsDto = z.infer<typeof bulkImportLeadsDtoSchema>;
export type AssignLeadDto = z.infer<typeof assignLeadDtoSchema>;
export type MergeLeadDto = z.infer<typeof mergeLeadDtoSchema>;
export type CreateLeadNoteDto = z.infer<typeof createLeadNoteDtoSchema>;
