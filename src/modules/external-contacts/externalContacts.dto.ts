import { z } from 'zod';

export const MAX_EXTERNAL_CONTACTS_BATCH = 500;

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
 * Strict per-contact schema: only `name` and `phone` are permitted.
 */
export const externalContactItemSchema = z
  .object({
    name: z.string().trim().min(1, 'name is required').max(191, 'name must be at most 191 characters'),
    phone: z.string().trim().min(6, 'phone is too short').max(32, 'phone must be at most 32 characters'),
  })
  .strict();

export type ExternalContactsPushEnvelope = z.infer<typeof externalContactsPushEnvelopeSchema>;
export type ExternalContactItem = z.infer<typeof externalContactItemSchema>;
