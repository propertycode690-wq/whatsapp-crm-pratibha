import { z } from 'zod';
import { paginationQuerySchema } from '../../common/utils/pagination';
import { consentStatusEnum } from '../leads/leads.dto';

export const listContactsQuerySchema = paginationQuerySchema.extend({
  customerId: z.string().uuid().optional(),
  label: z.string().trim().max(64).optional(),
  channel: z.string().trim().max(32).optional(),
});

export const contactIdParamsSchema = z.object({
  id: z.string().uuid('Valid contact ID is required'),
});

export const createContactDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    leadId: z.string().uuid().nullable().optional(),
    assignedTo: z.string().uuid().nullable().optional(),
    name: z.string().trim().min(1).max(191),
    phone: z.string().trim().min(6).max(32),
    email: z.string().trim().email().max(191).nullable().optional(),
    companyName: z.string().trim().max(191).nullable().optional(),
    channel: z.string().trim().max(32).default('WhatsApp'),
    source: z.string().trim().max(64).nullable().optional(),
    label: z.string().trim().max(64).nullable().optional(),
    consentStatus: consentStatusEnum.default('Consent_Pending'),
    dateOfBirth: z.coerce.date().nullable().optional(),
  })
  .strict();

export const updateContactDtoSchema = z
  .object({
    name: z.string().trim().min(1).max(191).optional(),
    phone: z.string().trim().min(6).max(32).optional(),
    email: z.string().trim().email().max(191).nullable().optional(),
    companyName: z.string().trim().max(191).nullable().optional(),
    channel: z.string().trim().max(32).optional(),
    label: z.string().trim().max(64).nullable().optional(),
    consentStatus: consentStatusEnum.optional(),
    dateOfBirth: z.coerce.date().nullable().optional(),
  })
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided to update contact',
  });

export const bulkImportContactsDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    contacts: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(191),
          phone: z.string().trim().min(6).max(32),
          email: z.string().trim().email().max(191).nullable().optional(),
          companyName: z.string().trim().max(191).nullable().optional(),
          channel: z.string().trim().max(32).default('WhatsApp'),
          label: z.string().trim().max(64).nullable().optional(),
          dateOfBirth: z.coerce.date().nullable().optional(),
        })
      )
      .min(1)
      .max(2000),
  })
  .strict();

export type ListContactsQuery = z.infer<typeof listContactsQuerySchema>;
export type CreateContactDto = z.infer<typeof createContactDtoSchema>;
export type UpdateContactDto = z.infer<typeof updateContactDtoSchema>;
export type BulkImportContactsDto = z.infer<typeof bulkImportContactsDtoSchema>;
