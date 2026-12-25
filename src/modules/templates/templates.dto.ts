import { z } from 'zod';
import { paginationQuerySchema } from '../../common/utils/pagination';
import { normalizeTemplateLanguage } from './templateMeta';

export const templateCategoryEnum = z.enum(['Marketing', 'Utility', 'Authentication']);
export const templateStatusEnum = z.enum(['Draft', 'Pending', 'Approved', 'Rejected']);

export const listTemplatesQuerySchema = paginationQuerySchema.extend({
  customerId: z.string().uuid().optional(),
  category: templateCategoryEnum.optional(),
  status: templateStatusEnum.optional(),
});

export const templateIdParamsSchema = z.object({
  id: z.string().uuid('Valid template ID is required'),
});

export const syncTemplatesDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
  })
  .optional();

export const createTemplateDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    name: z
      .string()
      .trim()
      .min(2)
      .max(128)
      .regex(/^[a-z0-9_]+$/, 'Template name must be lowercase alphanumeric with underscores'),
    title: z.string().trim().min(2).max(191),
    category: templateCategoryEnum,
    language: z.string().trim().min(2).max(32).default('en_US').transform(normalizeTemplateLanguage),
    header: z.record(z.string(), z.unknown()).nullable().optional(),
    body: z.string().trim().min(1).max(1024),
    footer: z.string().trim().max(128).nullable().optional(),
    variables: z.array(z.string().trim().max(255)).max(20).optional(),
    buttons: z.array(z.record(z.string(), z.unknown())).max(5).optional(),
  })
  .strict();

export const updateTemplateDtoSchema = z
  .object({
    title: z.string().trim().min(2).max(191).optional(),
    category: templateCategoryEnum.optional(),
    header: z.record(z.string(), z.unknown()).nullable().optional(),
    body: z.string().trim().min(1).max(1024).optional(),
    footer: z.string().trim().max(128).nullable().optional(),
    variables: z.array(z.string().trim().max(255)).max(20).optional(),
    buttons: z.array(z.record(z.string(), z.unknown())).max(5).optional(),
  })
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided to update template',
  });

export type ListTemplatesQuery = z.infer<typeof listTemplatesQuerySchema>;
export type CreateTemplateDto = z.infer<typeof createTemplateDtoSchema>;
export type UpdateTemplateDto = z.infer<typeof updateTemplateDtoSchema>;
