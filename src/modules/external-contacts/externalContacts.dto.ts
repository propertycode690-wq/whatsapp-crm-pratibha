import { z } from 'zod';

export const MAX_EXTERNAL_CONTACTS_BATCH = 500;

function isValidIsoDate(val: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m! - 1 &&
    dt.getUTCDate() === d
  );
}

const isoDateSchema = z
  .string()
  .trim()
  .refine(isValidIsoDate, 'Expected valid ISO date (YYYY-MM-DD)');

const time24Schema = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, 'Expected valid 24-hour time (HH:MM)');

const httpUrlSchema = z
  .string()
  .trim()
  .url('Expected valid URL')
  .max(512, 'URL must be at most 512 characters')
  .refine(
    (u) => u.startsWith('https://') || u.startsWith('http://'),
    'URL must use http:// or https://'
  );

export const externalAppointmentStatusEnum = z.enum([
  'SCHEDULED',
  'CONFIRMED',
  'COMPLETED',
  'MISSED',
  'NO_SHOW',
  'RESCHEDULED',
  'CANCELLED',
]);

export const externalMembershipStatusEnum = z.enum([
  'ACTIVE',
  'EXPIRED',
  'CANCELLED',
  'PENDING',
]);

export const externalPaymentStatusEnum = z.enum([
  'PENDING',
  'PAID',
  'PARTIALLY_PAID',
  'OVERDUE',
]);

export const externalAppointmentItemSchema = z
  .object({
    externalId: z.string().trim().min(1, 'appointment externalId is required').max(128),
    bookingId: z.string().trim().min(1).max(128).optional(),
    serviceName: z.string().trim().min(1, 'serviceName is required').max(128),
    appointmentDate: isoDateSchema,
    appointmentTime: time24Schema,
    staffName: z.string().trim().min(1).max(191).optional(),
    location: z.string().trim().min(1).max(191).optional(),
    status: externalAppointmentStatusEnum.default('CONFIRMED'),
  })
  .strict();

export const externalMembershipItemSchema = z
  .object({
    externalId: z.string().trim().min(1, 'membership externalId is required').max(128),
    planName: z.string().trim().min(1, 'planName is required').max(191),
    startDate: isoDateSchema.optional(),
    expiryDate: isoDateSchema.optional(),
    status: externalMembershipStatusEnum.default('ACTIVE'),
  })
  .strict();

export const externalPaymentItemSchema = z
  .object({
    externalId: z.string().trim().min(1, 'payment externalId is required').max(128),
    invoiceNo: z.string().trim().min(1).max(64).optional(),
    amount: z.number().finite().nonnegative('amount must be a non-negative number'),
    currency: z.string().trim().min(3).max(16).default('INR'),
    dueDate: isoDateSchema,
    paymentLink: httpUrlSchema.optional(),
    status: externalPaymentStatusEnum.default('PENDING'),
  })
  .strict()
  .refine(
    (p) => Boolean(p.invoiceNo) || p.externalId.length <= 64,
    {
      message: 'invoiceNo is required when payment externalId exceeds 64 characters',
      path: ['invoiceNo'],
    }
  );

/**
 * Top-level envelope schema for POST /api/v1/external/contacts.
 * Individual items are validated with `externalContactItemSchema` inside the service
 * so that invalid rows can be reported without rejecting valid contacts in the batch.
 */
export const externalContactsPushEnvelopeSchema = z
  .object({
    contacts: z
      .array(z.unknown())
      .min(1, 'At least 1 contact is required')
      .max(MAX_EXTERNAL_CONTACTS_BATCH, `Maximum ${MAX_EXTERNAL_CONTACTS_BATCH} contacts allowed per request`),
  })
  .strict();

/**
 * Unified external contact schema: only `name` and `phone` are mandatory.
 * All scalar profile fields and nested arrays (`appointments`, `memberships`, `payments`) are optional.
 */
export const externalContactItemSchema = z
  .object({
    name: z.string().trim().min(1, 'name is required').max(191, 'name must be at most 191 characters'),
    phone: z.string().trim().min(6, 'phone is too short').max(32, 'phone must be at most 32 characters'),
    email: z.string().trim().email('email must be valid').max(191).optional(),
    organization: z.string().trim().min(1).max(191).optional(),
    label: z.string().trim().min(1).max(64).optional(),
    source: z.string().trim().min(1).max(64).optional(),
    externalId: z.string().trim().min(1).max(128).optional(),
    dateOfBirth: isoDateSchema.optional(),
    description: z.string().trim().max(2000).optional(),
    preferredLanguage: z.string().trim().min(2).max(16).optional(),
    timezone: z.string().trim().min(2).max(64).optional(),
    address: z.string().trim().max(512).optional(),
    appointments: z.array(externalAppointmentItemSchema).max(100).optional(),
    memberships: z.array(externalMembershipItemSchema).max(50).optional(),
    payments: z.array(externalPaymentItemSchema).max(100).optional(),
  })
  .strict();

export type ExternalContactsPushEnvelope = z.infer<typeof externalContactsPushEnvelopeSchema>;
export type ExternalContactItem = z.infer<typeof externalContactItemSchema>;
