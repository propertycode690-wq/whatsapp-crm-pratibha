import type { PrismaClient } from '@prisma/client';
import { getPrismaClient } from '../../config/database';
import { normalizePhoneE164 } from '../ingest/ingest.service';
import { externalContactItemSchema } from './externalContacts.dto';

export interface ExternalContactErrorDetail {
  index: number;
  name?: string;
  phone?: string;
  error: string;
}

export interface ExternalContactsPushResult {
  success: boolean;
  syncLogId: string | null;
  totalReceived: number;
  created: number;
  updated: number;
  failed: number;
  errors: ExternalContactErrorDetail[];
}

export interface ExternalContactsPushContext {
  customerId: string;
  integrationId: string | null;
}

/**
 * Validates and normalizes an incoming phone string without guessing a country code.
 * Returns E.164-formatted `+<digits>` when valid, or `null` if invalid.
 */
function normalizeAndValidatePhone(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^\+?[0-9\s\-().]+$/.test(trimmed)) {
    return null;
  }
  const normalized = normalizePhoneE164(trimmed);
  const digits = normalized.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return null;
  }
  return normalized;
}

export class ExternalContactsService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  getPrismaClientInstance(): PrismaClient {
    return this.getPrisma();
  }

  async pushContacts(
    rawItems: unknown[],
    context: ExternalContactsPushContext
  ): Promise<ExternalContactsPushResult> {
    const prisma = this.getPrisma();
    const totalReceived = rawItems.length;
    let created = 0;
    let updated = 0;
    let failed = 0;
    const errors: ExternalContactErrorDetail[] = [];

    for (let index = 0; index < rawItems.length; index += 1) {
      const rawItem = rawItems[index];
      const parsed = externalContactItemSchema.safeParse(rawItem);

      if (!parsed.success) {
        const rawObj =
          rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)
            ? (rawItem as Record<string, unknown>)
            : {};
        failed += 1;
        errors.push({
          index,
          ...(typeof rawObj.name === 'string' ? { name: rawObj.name } : {}),
          ...(typeof rawObj.phone === 'string' ? { phone: rawObj.phone } : {}),
          error: parsed.error.issues.map((i) => i.message).join('; '),
        });
        continue;
      }

      const { name, phone } = parsed.data;
      const normalizedPhone = normalizeAndValidatePhone(phone);
      if (!normalizedPhone) {
        failed += 1;
        errors.push({
          index,
          name,
          phone,
          error: 'Invalid phone number format; expected 7 to 15 digits (e.g. +919876543210)',
        });
        continue;
      }

      try {
        const existing = await prisma.contact.findFirst({
          where: {
            customerId: context.customerId,
            phone: normalizedPhone,
            deletedAt: null,
          },
          select: { id: true },
        });

        if (existing) {
          await prisma.contact.update({
            where: { id: existing.id },
            data: { name },
          });
          updated += 1;
        } else {
          await prisma.contact.create({
            data: {
              customerId: context.customerId,
              name,
              phone: normalizedPhone,
              channel: 'WhatsApp',
              source: 'External Software API',
              consentStatus: 'Consent_Pending',
              customerSince: new Date(),
            },
          });
          created += 1;
        }
      } catch (err) {
        failed += 1;
        errors.push({
          index,
          name,
          phone,
          error: err instanceof Error ? err.message : 'Failed to save contact',
        });
      }
    }

    const successCount = created + updated;
    const status =
      failed === 0 ? 'Synced' : successCount > 0 ? 'Partial Failed' : 'Failed';

    let syncLogId: string | null = null;
    try {
      const log = await prisma.externalSyncLog.create({
        data: {
          customerId: context.customerId,
          integrationId: context.integrationId,
          action: 'external_contacts_push',
          recordsProcessed: totalReceived,
          successRecords: successCount,
          failedRecords: failed,
          status,
          message: `External contacts push: ${created} created, ${updated} updated, ${failed} failed.`,
        },
        select: { id: true },
      });
      syncLogId = log.id;
    } catch {
      // Do not fail contact sync if audit log write encounters a transient error
    }

    return {
      success: successCount > 0 || failed === 0,
      syncLogId,
      totalReceived,
      created,
      updated,
      failed,
      errors,
    };
  }
}
