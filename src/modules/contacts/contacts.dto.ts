import { z } from 'zod';
import { paginationQuerySchema } from '../../common/utils/pagination';
import { consentStatusEnum } from '../leads/leads.dto';

export const listContactsQuerySchema = paginationQuerySchema.extend({
  customerId: z.string().uuid().optional(),
  label: z.string().trim().max(64).optional(),
  channel: z.string().trim().max(32).optional(),
  source: z.string().trim().max(64).optional(),
  consentStatus: consentStatusEnum.optional(),
  origin: z.enum(['external']).optional(),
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

export const listContactGroupsQuerySchema = paginationQuerySchema.extend({
  customerId: z.string().uuid().optional(),
  search: z.string().trim().max(120).optional(),
});

export const groupIdParamsSchema = z.object({
  groupId: z.string().uuid('Valid group ID is required'),
});

export const groupMemberParamsSchema = z.object({
  groupId: z.string().uuid('Valid group ID is required'),
  contactId: z.string().uuid('Valid contact ID is required'),
});

export const createContactGroupDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    name: z.string().trim().min(1, 'Group name is required').max(128),
    description: z.string().trim().max(512).nullable().optional(),
  })
  .strict();

export const updateContactGroupDtoSchema = z
  .object({
    name: z.string().trim().min(1, 'Group name cannot be empty').max(128).optional(),
    description: z.string().trim().max(512).nullable().optional(),
  })
  .strict();

export const addGroupMembersDtoSchema = z
  .object({
    contactIds: z
      .array(z.string().uuid('Valid contact ID is required'))
      .min(1, 'At least one contact ID is required')
      .max(500),
  })
  .strict();

export type ListContactsQuery = z.infer<typeof listContactsQuerySchema>;
export type CreateContactDto = z.infer<typeof createContactDtoSchema>;
export type UpdateContactDto = z.infer<typeof updateContactDtoSchema>;
export type BulkImportContactsDto = z.infer<typeof bulkImportContactsDtoSchema>;
export type ListContactGroupsQuery = z.infer<typeof listContactGroupsQuerySchema>;
export type CreateContactGroupDto = z.infer<typeof createContactGroupDtoSchema>;
export type UpdateContactGroupDto = z.infer<typeof updateContactGroupDtoSchema>;
export type AddGroupMembersDto = z.infer<typeof addGroupMembersDtoSchema>;
