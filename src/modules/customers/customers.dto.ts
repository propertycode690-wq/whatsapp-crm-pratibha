import { z } from 'zod';
import { paginationQuerySchema } from '../../common/utils/pagination';

const isoDateField = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected date as YYYY-MM-DD')
  .refine((v) => {
    const [y, m, d] = v.split('-').map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d!));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
  }, 'Invalid calendar date');

export const planTierEnum = z.enum(['Starter', 'Growth', 'Pro', 'Enterprise']);
export const customerStatusEnum = z.enum(['Active', 'Inactive', 'Suspended']);

export const listCustomersQuerySchema = paginationQuerySchema.extend({
  status: customerStatusEnum.optional(),
  planTier: planTierEnum.optional(),
});

export const customerIdParamsSchema = z.object({
  id: z.string().uuid('Valid customer ID is required'),
});

export const createCustomerDtoSchema = z
  .object({
    workspaceCode: z.string().trim().min(3).max(64).optional(),
    companyName: z.string().trim().min(2).max(191),
    contactPerson: z.string().trim().min(2).max(191),
    email: z.string().trim().email().max(191),
    adminEmail: z.string().trim().email().max(191).optional(),
    adminPassword: z.string().min(8).max(128).optional(),
    phone: z.string().trim().min(6).max(32),
    whatsappNumber: z.string().trim().max(32).optional(),
    assignedSoftware: z.string().trim().max(128).optional(),
    planTier: planTierEnum.default('Starter'),
    industry: z.string().trim().max(128).optional(),
    country: z.string().trim().max(64).optional(),
    activeSeats: z.coerce.number().int().min(1).max(1000).default(1),
    monthlyQuota: z.coerce.number().int().min(100).max(10000000).default(1000),
    subscriptionStartDate: isoDateField.optional(),
    subscriptionDurationMonths: z.coerce.number().int().min(1).max(120).optional(),
    contractAmount: z.coerce.number().min(0).max(9999999999).optional(),
  })
  .strict()
  .refine((v) => !v.subscriptionStartDate || v.subscriptionDurationMonths !== undefined, {
    message: 'subscriptionDurationMonths is required when subscriptionStartDate is provided',
    path: ['subscriptionDurationMonths'],
  });

export const updateCustomerDtoSchema = z
  .object({
    companyName: z.string().trim().min(2).max(191).optional(),
    contactPerson: z.string().trim().min(2).max(191).optional(),
    email: z.string().trim().email().max(191).optional(),
    phone: z.string().trim().min(6).max(32).optional(),
    whatsappNumber: z.string().trim().max(32).nullable().optional(),
    assignedSoftware: z.string().trim().max(128).nullable().optional(),
    planTier: planTierEnum.optional(),
    industry: z.string().trim().max(128).nullable().optional(),
    country: z.string().trim().max(64).nullable().optional(),
    activeSeats: z.coerce.number().int().min(1).max(1000).optional(),
    monthlyQuota: z.coerce.number().int().min(100).max(10000000).optional(),
    subscriptionStartDate: isoDateField.optional(),
    subscriptionDurationMonths: z.coerce.number().int().min(1).max(120).optional(),
    contractAmount: z.coerce.number().min(0).max(9999999999).optional(),
  })
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided to update customer',
  });

export const renewSubscriptionDtoSchema = z
  .object({
    extendMonths: z.coerce.number().int().min(1).max(120),
    contractAmount: z.coerce.number().min(0).max(9999999999).optional(),
  })
  .strict();

export const updateCustomerStatusDtoSchema = z
  .object({
    status: customerStatusEnum,
  })
  .strict();

export const updateCustomerResellingDtoSchema = z
  .object({
    resellingConfig: z.record(z.string(), z.unknown()),
  })
  .strict();

export type RenewSubscriptionDto = z.infer<typeof renewSubscriptionDtoSchema>;
export type ListCustomersQuery = z.infer<typeof listCustomersQuerySchema>;
export type CreateCustomerDto = z.infer<typeof createCustomerDtoSchema>;
export type UpdateCustomerDto = z.infer<typeof updateCustomerDtoSchema>;
export type UpdateCustomerStatusDto = z.infer<typeof updateCustomerStatusDtoSchema>;
export type UpdateCustomerResellingDto = z.infer<typeof updateCustomerResellingDtoSchema>;
