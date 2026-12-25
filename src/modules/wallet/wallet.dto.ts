import { z } from 'zod';
import { paginationQuerySchema } from '../../common/utils/pagination';

export const walletTxTypeEnum = z.enum([
  'Recharge',
  'Deduction',
  'Debit',
  'Credit',
  'Hold',
  'Release',
]);

export const walletTxStatusEnum = z.enum(['Success', 'Failed', 'Held', 'Released']);

export const pricingCategoryEnum = z.enum([
  'Marketing',
  'Utility',
  'Authentication',
  'Service',
  'AI_Chat',
  'LeadFinder_Search',
]);

export const listWalletTxQuerySchema = paginationQuerySchema.extend({
  type: walletTxTypeEnum.optional(),
  status: walletTxStatusEnum.optional(),
  category: pricingCategoryEnum.optional(),
  dateFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'dateFrom must be YYYY-MM-DD')
    .optional(),
  dateTo: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'dateTo must be YYYY-MM-DD')
    .optional(),
});

export const walletStatementQuerySchema = z.object({
  dateFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'dateFrom must be YYYY-MM-DD')
    .optional(),
  dateTo: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'dateTo must be YYYY-MM-DD')
    .optional(),
  format: z.enum(['json', 'csv']).default('json'),
});

export const updateWalletAutomationDtoSchema = z
  .object({
    autoRechargeEnabled: z.boolean().optional(),
    autoRechargeThreshold: z.coerce.number().min(0).max(100000).optional(),
    autoRechargeAmount: z.coerce.number().min(1).max(100000).optional(),
    monthlySpendCap: z.coerce.number().min(0).max(1000000).optional(),
    autoPauseOnZero: z.boolean().optional(),
  })
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one automation setting field must be provided',
  });

export const rechargeIntentDtoSchema = z
  .object({
    amount: z.coerce.number().positive('Amount must be greater than 0').max(100000),
    paymentMethod: z.string().trim().min(2).max(64).default('Razorpay'),
    currency: z.string().trim().min(3).max(8).default('INR'),
  })
  .strict();

export const razorpayVerifyDtoSchema = z
  .object({
    razorpayOrderId: z.string().trim().min(4).max(191),
    razorpayPaymentId: z.string().trim().min(4).max(191),
    razorpaySignature: z.string().trim().min(8).max(256),
    amount: z.coerce.number().positive('Amount must be greater than 0').max(100000),
    currency: z.string().trim().min(3).max(8).default('INR'),
  })
  .strict();

export const walletWebhookDtoSchema = z
  .object({
    customerId: z.string().uuid('Valid customerId is required'),
    gatewayReference: z.string().trim().min(4).max(191),
    orderId: z.string().trim().min(4).max(191).optional(),
    amount: z.coerce.number().positive('Amount must be greater than 0').max(100000),
    currency: z.string().trim().min(3).max(16).optional(),
    paymentMethod: z.string().trim().min(2).max(64).default('Razorpay'),
    status: z.enum(['Success', 'Failed']).default('Success'),
    invoiceNumber: z.string().trim().max(64).optional(),
    note: z.string().trim().max(255).optional(),
  })
  .strict();

export type ListWalletTxQuery = z.infer<typeof listWalletTxQuerySchema>;
export type WalletStatementQuery = z.infer<typeof walletStatementQuerySchema>;
export type UpdateWalletAutomationDto = z.infer<typeof updateWalletAutomationDtoSchema>;
export type RechargeIntentDto = z.infer<typeof rechargeIntentDtoSchema>;
export type RazorpayVerifyDto = z.infer<typeof razorpayVerifyDtoSchema>;
export type WalletWebhookDto = z.infer<typeof walletWebhookDtoSchema>;
