import { z } from 'zod';
import { pricingCategoryEnum } from '../wallet/wallet.dto';

export const adjustBillingDtoSchema = z
  .object({
    customerId: z.string().uuid('Valid customerId is required'),
    type: z.enum(['Credit', 'Debit']),
    amount: z.coerce.number().positive('Amount must be greater than 0').max(1000000),
    note: z.string().trim().min(2).max(255),
  })
  .strict();

export const updatePricingDtoSchema = z
  .object({
    category: pricingCategoryEnum,
    unitPrice: z.coerce.number().min(0).max(1000),
    description: z.string().trim().min(2).max(255).optional(),
  })
  .strict();

export type AdjustBillingDto = z.infer<typeof adjustBillingDtoSchema>;
export type UpdatePricingDto = z.infer<typeof updatePricingDtoSchema>;
