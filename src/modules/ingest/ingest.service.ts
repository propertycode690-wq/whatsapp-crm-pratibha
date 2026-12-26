import crypto from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from '../../common/errors/AppError';
import { decryptSecret, encryptSecret } from '../../common/utils/crypto';
import {
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  generateSigningSecret,
  verifyRequestSignature,
} from '../../common/utils/requestSignature';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { realtimeEmitter } from '../../realtime/socket';
import { AutomationsService } from '../automations/automations.service';
import { upsertSharedLeadSafe, type LeadAttributionPayload } from '../leads/sharedLead.utils';

export const inboundEventTypeEnum = z.enum([
  'customer.upsert',
  'lead.created',
  'appointment.booked',
  'appointment.rescheduled',
  'appointment.cancelled',
  'payment.due',
  'payment.received',
]);

export const inboundEventDtoSchema = z
  .object({
    externalEventId: z.string().trim().min(2).max(191),
    eventType: inboundEventTypeEnum,
    integrationId: z.string().uuid().optional(),
    data: z.record(z.string(), z.unknown()),
  })
  .strict();

export const createWorkspaceApiKeyDtoSchema = z
  .object({
    name: z.string().trim().min(2).max(128),
    integrationId: z.string().uuid().optional(),
    /** INT-2: issue an HMAC signing secret together with the key. */
    enableSigning: z.boolean().optional(),
    /** INT-2: reject unsigned requests for this key (implies enableSigning). */
    signatureRequired: z.boolean().optional(),
  })
  .strict();

export const updateApiKeySigningDtoSchema = z
  .object({
    /** Issue a new signing secret (required the first time; invalidates the previous one). */
    rotateSecret: z.boolean().optional(),
    signatureRequired: z.boolean().optional(),
  })
  .strict();

export const googleAdsLeadWebhookDtoSchema = z
  .object({
    lead_id: z.string().trim().min(1).max(191),
    google_key: z.string().trim().optional(),
    campaign_id: z.union([z.string(), z.number()]).optional(),
    adgroup_id: z.union([z.string(), z.number()]).optional(),
    form_id: z.union([z.string(), z.number()]).optional(),
    user_column_data: z
      .array(
        z.object({
          column_id: z.string().optional(),
          column_name: z.string().optional(),
          string_value: z.string().optional(),
        })
      )
      .optional(),
    name: z.string().optional(),
    phone: z.string().optional(),
    email: z.string().optional(),
  })
  .passthrough();

export const publicLeadDtoSchema = z
  .object({
    name: z.string().trim().min(1).max(191),
    phone: z.string().trim().min(6).max(32),
    email: z.string().trim().email().max(191).nullable().optional(),
    companyName: z.string().trim().max(191).nullable().optional(),
    country: z.string().trim().max(64).nullable().optional(),
    message: z.string().trim().max(2000).nullable().optional(),
    source: z.string().trim().min(1).max(64).default('Website'),
    websiteHoneypot: z.string().trim().max(128).optional(),
  })
  .strict();

function safeTimingEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export type InboundEventDto = z.infer<typeof inboundEventDtoSchema>;

export function normalizePhoneE164(raw: string): string {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  return trimmed.startsWith('+') ? `+${digits}` : `+${digits}`;
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

export interface SigningAwareKey {
  signingSecretEncrypted?: string | null;
  signatureRequired?: boolean | null;
}

/**
 * INT-2 inbound HMAC enforcement for an already-authenticated API key.
 * - signature headers present  -> always verified (never silently ignored)
 * - signatureRequired and none -> 401
 * - otherwise (legacy client)  -> allowed unchanged
 * All failures return one generic message; secrets/signatures are never logged.
 */
export function enforceInboundSignature(params: {
  key: SigningAwareKey;
  rawBody: Buffer | string | undefined;
  getHeader: (name: string) => string | undefined;
  env: AppEnv;
}): void {
  const signature = params.getHeader(SIGNATURE_HEADER);
  const timestamp = params.getHeader(TIMESTAMP_HEADER);
  const provided = Boolean(signature?.trim() || timestamp?.trim());
  const required = params.key.signatureRequired === true;
  if (!provided && !required) return;

  const invalid = () => new UnauthorizedError('Invalid or missing request signature');
  if (!params.key.signingSecretEncrypted) throw invalid();

  let secret: string;
  try {
    secret = decryptSecret(params.key.signingSecretEncrypted, params.env);
  } catch {
    throw invalid();
  }

  const result = verifyRequestSignature({
    secret,
    rawBody: params.rawBody,
    timestampHeader: timestamp,
    signatureHeader: signature,
    toleranceSec: params.env.INBOUND_SIGNATURE_TOLERANCE_SEC,
  });
  if (!result.ok) throw invalid();
}

export function applyFieldMapping(
  rawData: Record<string, unknown>,
  mappings: unknown
): Record<string, unknown> {
  if (!mappings || typeof mappings !== 'object' || Array.isArray(mappings)) {
    return { ...rawData };
  }
  const result: Record<string, unknown> = { ...rawData };
  for (const [sourceField, targetField] of Object.entries(
    mappings as Record<string, unknown>
  )) {
    if (
      typeof targetField === 'string' &&
      targetField.trim() &&
      rawData[sourceField] !== undefined &&
      result[targetField] === undefined
    ) {
      result[targetField] = rawData[sourceField];
    }
  }
  return result;
}

/** Maps a source-provided WhatsApp opt-in answer to a consent status; undefined = not provided. */
export function parseExplicitConsent(value: unknown): 'Opted_In' | 'Opted_Out' | undefined {
  if (typeof value === 'boolean') return value ? 'Opted_In' : 'Opted_Out';
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase();
  if (['yes', 'y', 'true', '1', 'agree', 'i agree', 'accept', 'accepted', 'opt in', 'opted_in', 'checked', 'on'].includes(v)) {
    return 'Opted_In';
  }
  if (['no', 'n', 'false', '0', 'decline', 'declined', 'opt out', 'opted_out', 'unchecked', 'off'].includes(v)) {
    return 'Opted_Out';
  }
  if (/^(yes|i agree|agree|accept|opt[\s_-]?in)\b/.test(v) && !/\b(not|no|never|decline)\b/.test(v)) {
    return 'Opted_In';
  }
  if (/^(no|decline|opt[\s_-]?out)\b/.test(v)) {
    return 'Opted_Out';
  }
  return undefined;
}

/** Parses a source consent timestamp; invalid, pre-2000 or future (>5 min ahead) values yield null. */
export function parseConsentTimestamp(value: unknown): Date | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const raw = value.trim().replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const d = new Date(raw);
  const t = d.getTime();
  if (Number.isNaN(t)) return null;
  if (t < Date.UTC(2000, 0, 1) || t > Date.now() + 5 * 60 * 1000) return null;
  return d;
}

export class IngestService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly automationsService: AutomationsService = new AutomationsService(getPrisma)
  ) {}

  private async ensureActiveWorkspaceAndLicense(customerId: string) {
    const prisma = this.getPrisma();
    const customer = await prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { id: true, status: true },
    });
    if (!customer || customer.status !== 'Active') {
      throw new ForbiddenError('Workspace is inactive or suspended');
    }

    const license = await prisma.integrationLicense.findUnique({
      where: { customerId },
      select: { id: true, status: true },
    });
    if (!license || license.status !== 'Active') {
      throw new ForbiddenError(
        'An active external integration license is required to manage or use API keys'
      );
    }

    return { customer, license };
  }

  async createApiKey(
    customerId: string,
    dto: z.infer<typeof createWorkspaceApiKeyDtoSchema>
  ) {
    const prisma = this.getPrisma();
    await this.ensureActiveWorkspaceAndLicense(customerId);

    const rawSecret = `wcrm_live_${crypto.randomBytes(24).toString('hex')}`;
    const keyPrefix = rawSecret.slice(0, 18);
    const keyHash = hashApiKey(rawSecret);
    const wantsSigning = dto.enableSigning === true || dto.signatureRequired === true;
    const signingSecret = wantsSigning ? generateSigningSecret() : null;

    const record = await prisma.workspaceApiKey.create({
      data: {
        customerId,
        integrationId: dto.integrationId ?? null,
        name: dto.name,
        keyPrefix,
        keyHash,
        ...(signingSecret
          ? {
              signingSecretEncrypted: encryptSecret(signingSecret, this.env),
              signatureRequired: dto.signatureRequired === true,
            }
          : {}),
      },
      select: {
        id: true,
        customerId: true,
        integrationId: true,
        name: true,
        keyPrefix: true,
        lastUsedAt: true,
        revokedAt: true,
        createdAt: true,
        signingSecretEncrypted: true,
        signatureRequired: true,
      },
    });

    const baseUrl = `${this.env.APP_PUBLIC_URL.replace(/\/+$/, '')}${this.env.API_PREFIX}`;
    return {
      ...this.publicKeyView(record),
      status: 'active' as const,
      apiKey: rawSecret,
      ...(signingSecret ? { signingSecret } : {}),
      ingestUrl: `${baseUrl}/ingest/events`,
      externalContactsUrl: `${baseUrl}/external/contacts`,
    };
  }

  /** Strips the ciphertext; exposes only whether signing is enabled/required. */
  private publicKeyView<T extends SigningAwareKey>(
    key: T
  ): Omit<T, 'signingSecretEncrypted'> & { signingEnabled: boolean; signatureRequired: boolean } {
    const { signingSecretEncrypted, ...rest } = key;
    return {
      ...rest,
      signingEnabled: Boolean(signingSecretEncrypted),
      signatureRequired: key.signatureRequired === true,
    };
  }

  async updateApiKeySigning(
    customerId: string,
    keyId: string,
    dto: z.infer<typeof updateApiKeySigningDtoSchema>
  ) {
    const prisma = this.getPrisma();
    const existing = await prisma.workspaceApiKey.findFirst({
      where: { id: keyId, customerId },
      select: { id: true, revokedAt: true, signingSecretEncrypted: true, signatureRequired: true },
    });
    if (!existing) throw new NotFoundError('API key not found');
    if (existing.revokedAt) throw new BadRequestError('Cannot change signing for a revoked API key');

    const issue = dto.rotateSecret === true || !existing.signingSecretEncrypted;
    const nextRequired = dto.signatureRequired ?? existing.signatureRequired === true;
    if (!issue && dto.signatureRequired === undefined) {
      throw new BadRequestError('Nothing to update: set rotateSecret and/or signatureRequired');
    }
    if (!existing.signingSecretEncrypted && dto.rotateSecret !== true && dto.signatureRequired !== true) {
      throw new BadRequestError('Signing is not enabled for this key; set rotateSecret to issue a secret');
    }

    const signingSecret = issue ? generateSigningSecret() : null;
    const updated = await prisma.workspaceApiKey.update({
      where: { id: existing.id },
      data: {
        ...(signingSecret ? { signingSecretEncrypted: encryptSecret(signingSecret, this.env) } : {}),
        signatureRequired: nextRequired,
      },
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        signingSecretEncrypted: true,
        signatureRequired: true,
      },
    });
    return { ...this.publicKeyView(updated), ...(signingSecret ? { signingSecret } : {}) };
  }

  async listApiKeys(customerId: string) {
    const prisma = this.getPrisma();
    const keys = await prisma.workspaceApiKey.findMany({
      where: { customerId },
      select: {
        id: true,
        customerId: true,
        integrationId: true,
        name: true,
        keyPrefix: true,
        lastUsedAt: true,
        revokedAt: true,
        createdAt: true,
        signingSecretEncrypted: true,
        signatureRequired: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    const baseUrl = `${this.env.APP_PUBLIC_URL.replace(/\/+$/, '')}${this.env.API_PREFIX}`;
    return {
      keys: keys.map((k) => ({
        ...this.publicKeyView(k),
        status: k.revokedAt ? ('revoked' as const) : ('active' as const),
      })),
      ingestUrl: `${baseUrl}/ingest/events`,
      externalContactsUrl: `${baseUrl}/external/contacts`,
    };
  }

  async revokeApiKey(customerId: string, keyId: string) {
    const prisma = this.getPrisma();
    const existing = await prisma.workspaceApiKey.findFirst({
      where: { id: keyId, customerId },
      select: { id: true, revokedAt: true },
    });
    if (!existing) throw new NotFoundError('API key not found');

    const updated = await prisma.workspaceApiKey.update({
      where: { id: existing.id },
      data: { revokedAt: existing.revokedAt ?? new Date() },
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        revokedAt: true,
      },
    });
    return {
      ...updated,
      status: 'revoked' as const,
    };
  }

  async regenerateApiKey(customerId: string, keyId: string) {
    const prisma = this.getPrisma();
    const existing = await prisma.workspaceApiKey.findFirst({
      where: { id: keyId, customerId },
      select: {
        id: true,
        name: true,
        integrationId: true,
        revokedAt: true,
        signingSecretEncrypted: true,
        signatureRequired: true,
      },
    });
    if (!existing) throw new NotFoundError('API key not found');

    await this.ensureActiveWorkspaceAndLicense(customerId);

    const rawSecret = `wcrm_live_${crypto.randomBytes(24).toString('hex')}`;
    const keyPrefix = rawSecret.slice(0, 18);
    const keyHash = hashApiKey(rawSecret);
    // Signing config carries over to the regenerated key, with a freshly issued secret.
    const signingSecret = existing.signingSecretEncrypted ? generateSigningSecret() : null;

    const record = await prisma.$transaction(async (tx) => {
      if (!existing.revokedAt) {
        await tx.workspaceApiKey.update({
          where: { id: existing.id },
          data: { revokedAt: new Date() },
        });
      }
      return tx.workspaceApiKey.create({
        data: {
          customerId,
          integrationId: existing.integrationId,
          name: existing.name,
          keyPrefix,
          keyHash,
          ...(signingSecret
            ? {
                signingSecretEncrypted: encryptSecret(signingSecret, this.env),
                signatureRequired: existing.signatureRequired === true,
              }
            : {}),
        },
        select: {
          id: true,
          customerId: true,
          integrationId: true,
          name: true,
          keyPrefix: true,
          lastUsedAt: true,
          revokedAt: true,
          createdAt: true,
          signingSecretEncrypted: true,
          signatureRequired: true,
        },
      });
    });

    const baseUrl = `${this.env.APP_PUBLIC_URL.replace(/\/+$/, '')}${this.env.API_PREFIX}`;
    return {
      ...this.publicKeyView(record),
      status: 'active' as const,
      apiKey: rawSecret,
      ...(signingSecret ? { signingSecret } : {}),
      ingestUrl: `${baseUrl}/ingest/events`,
      externalContactsUrl: `${baseUrl}/external/contacts`,
    };
  }

  async authenticateApiKey(rawKey: string | undefined) {
    if (!rawKey || !rawKey.trim()) {
      throw new UnauthorizedError('Missing x-api-key or Bearer API key');
    }
    const prisma = this.getPrisma();
    const keyHash = hashApiKey(rawKey.trim());
    const keyRecord = await prisma.workspaceApiKey.findUnique({
      where: { keyHash },
    });

    if (!keyRecord || keyRecord.revokedAt) {
      throw new UnauthorizedError('Invalid or revoked API key');
    }

    await prisma.workspaceApiKey
      .update({
        where: { id: keyRecord.id },
        data: { lastUsedAt: new Date() },
      })
      .catch(() => {});

    return keyRecord;
  }

  private async upsertContactAndLead(params: {
    customerId: string;
    name: string;
    phone: string;
    email?: string | null;
    companyName?: string | null;
    country?: string | null;
    source: string;
    leadSourceId?: string | null;
    dateOfBirth?: Date | null;
    label?: string | null;
    triggerLeadAutomation?: boolean;
    attribution?: LeadAttributionPayload;
    /** Explicit WhatsApp opt-in captured by the source (e.g. a lead-form consent question). Defaults to Opted_In (legacy). */
    consentStatus?: 'Opted_In' | 'Opted_Out';
    /**
     * Status to use when the source supplied NO explicit consent. Defaults to the legacy 'Opted_In'
     * (public lead form / ad webhooks); evidence-based sources pass 'Consent_Pending' so consent is
     * never assumed.
     */
    defaultConsent?: 'Opted_In' | 'Consent_Pending';
    /** Explicit consent timestamp supplied by the lead source (null when missing so no timestamp is fabricated). */
    consentDate?: Date | null;
  }) {
    const prisma = this.getPrisma();
    const normalizedPhone = normalizePhoneE164(params.phone);
    if (!normalizedPhone) {
      throw new BadRequestError('Valid phone number is required');
    }

    let contact = await prisma.contact.findFirst({
      where: { customerId: params.customerId, phone: normalizedPhone, deletedAt: null },
    });

    const resolvedConsent: 'Opted_In' | 'Opted_Out' | 'Consent_Pending' =
      params.consentStatus ?? params.defaultConsent ?? 'Opted_In';

    if (contact) {
      contact = await prisma.contact.update({
        where: { id: contact.id },
        data: {
          // An explicit opt-out is always honoured; an opt-in never overrides an earlier opt-out.
          ...(resolvedConsent === 'Opted_Out'
            ? { consentStatus: 'Opted_Out' as const }
            : params.consentStatus === 'Opted_In' && contact.consentStatus === 'Consent_Pending'
            ? { consentStatus: 'Opted_In' as const }
            : {}),
          name: params.name || contact.name,
          ...(params.email ? { email: params.email } : {}),
          ...(params.companyName ? { companyName: params.companyName } : {}),
          ...(params.dateOfBirth ? { dateOfBirth: params.dateOfBirth } : {}),
          ...(params.label ? { label: params.label } : {}),
        },
      });
    } else {
      contact = await prisma.contact.create({
        data: {
          customerId: params.customerId,
          name: params.name,
          phone: normalizedPhone,
          email: params.email ?? null,
          companyName: params.companyName ?? null,
          channel: 'WhatsApp',
          source: params.source,
          label: params.label ?? null,
          consentStatus: resolvedConsent,
          dateOfBirth: params.dateOfBirth ?? null,
          customerSince: new Date(),
        },
      });
    }

    const { lead, leadCreated, action } = await upsertSharedLeadSafe(
      prisma,
      {
        customerId: params.customerId,
        leadSourceId: params.leadSourceId ?? null,
        companyName: params.companyName ?? null,
        name: params.name,
        phone: normalizedPhone,
        email: params.email ?? null,
        country: params.country ?? null,
        source: params.source,
        stage: 'New',
        consentStatus: resolvedConsent,
        ...(params.consentDate !== undefined ? { consentDate: params.consentDate } : {}),
        attribution: params.attribution,
      },
      'merge_preserve'
    );

    if (!contact.leadId) {
      await prisma.contact
        .update({
          where: { id: contact.id },
          data: { leadId: lead.id },
        })
        .catch(() => {});
    }

    if (leadCreated) {
      if (lead.customerId) {
        realtimeEmitter.emitToTenant(lead.customerId, 'lead:created', lead);
      } else {
        realtimeEmitter.emitToSuperAdmins('lead:created', lead);
      }
      if (params.triggerLeadAutomation) {
        await this.automationsService
          .fireEventTrigger({
            customerId: params.customerId,
            eventType: 'lead.created',
            recipientName: lead.name,
            recipientPhone: lead.phone,
            duplicateKey: `lead.created:${lead.id}`,
            variables: { name: lead.name, source: params.source },
          })
          .catch(() => {});
      }
    }

    return { contact, lead, leadCreated, dedupeAction: action };
  }

  async processInboundEvent(params: {
    /**
     * Server-side trust marker (NOT part of the public DTO). Only the verified Meta Lead Ads pipeline
     * sets this; it is the only caller allowed to record verified consent evidence/timestamps.
     */
    consentSource?: 'meta_lead_ads';
    customerId: string;
    integrationId?: string | null;
    leadSourceId?: string | null;
    dto: InboundEventDto;
  }) {
    const prisma = this.getPrisma();
    const { customerId, dto } = params;
    const effectiveIntegrationId = dto.integrationId ?? params.integrationId ?? null;

    // 1. Duplicate event prevention
    const existingReceipt = await prisma.inboundEventReceipt.findUnique({
      where: {
        customerId_externalEventId: {
          customerId,
          externalEventId: dto.externalEventId,
        },
      },
    });

    if (existingReceipt) {
      return {
        duplicate: true,
        externalEventId: dto.externalEventId,
        eventType: dto.eventType,
        receiptId: existingReceipt.id,
        previousSummary: existingReceipt.responseSummary,
      };
    }

    // 2. Resolve integration config & field mappings
    const integration = effectiveIntegrationId
      ? await prisma.externalIntegration.findFirst({
          where: { id: effectiveIntegrationId, customerId, deletedAt: null },
        })
      : await prisma.externalIntegration.findFirst({
          where: { customerId, enabled: true, deletedAt: null },
          orderBy: { updatedAt: 'desc' },
        });

    const mapped = applyFieldMapping(dto.data, integration?.mappings);
    const explicitSource =
      typeof mapped.source === 'string' && mapped.source.trim() ? mapped.source.trim() : null;
    const sourceLabel = explicitSource || integration?.softwareName || 'External Software API';

    const name = String(
      mapped.name ?? mapped.customerName ?? mapped.clientName ?? 'Customer'
    ).trim();
    const rawPhone = String(mapped.phone ?? mapped.whatsapp ?? mapped.mobile ?? '').trim();
    const email = typeof mapped.email === 'string' && mapped.email.trim() ? mapped.email.trim() : null;
    const companyName =
      typeof mapped.companyName === 'string' && mapped.companyName.trim()
        ? mapped.companyName.trim()
        : null;
    const country =
      typeof mapped.country === 'string' && mapped.country.trim() ? mapped.country.trim() : null;

    const dobRaw = mapped.dateOfBirth ?? mapped.dob;
    const parsedDob =
      typeof dobRaw === 'string' && dobRaw.trim() && !Number.isNaN(new Date(dobRaw).getTime())
        ? new Date(dobRaw)
        : null;

    const payloadHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(dto))
      .digest('hex');

    const trustedConsent = params.consentSource === 'meta_lead_ads';
    const explicitConsent = parseExplicitConsent(mapped.whatsappOptIn);
    // Evidence fields from untrusted callers (authenticated external API clients) are ignored so they
    // cannot forge verified Meta consent evidence.
    const consentText =
      trustedConsent && typeof mapped.consentText === 'string' && mapped.consentText.trim()
        ? mapped.consentText.trim()
        : null;
    const consentField =
      trustedConsent && typeof mapped.consentField === 'string' && mapped.consentField.trim()
        ? mapped.consentField.trim()
        : null;
    const consentRawValue =
      trustedConsent && typeof mapped.consentRawValue === 'string' && mapped.consentRawValue.trim()
        ? mapped.consentRawValue.trim()
        : null;
    const consentTimestampRaw = mapped.consentTimestamp ?? mapped.consentDate;
    const parsedConsentDate = trustedConsent ? parseConsentTimestamp(consentTimestampRaw) : null;
    const hasConsentEvidence =
      explicitConsent !== undefined ||
      Boolean(consentText || consentField || consentRawValue || parsedConsentDate);

    try {
      const { contact, lead, leadCreated, dedupeAction } = await this.upsertContactAndLead({
        customerId,
        name,
        phone: rawPhone,
        email,
        companyName,
        country,
        source: sourceLabel,
        leadSourceId: params.leadSourceId ?? null,
        dateOfBirth: parsedDob,
        label: typeof mapped.label === 'string' ? mapped.label : null,
        consentStatus: explicitConsent,
        // No explicit consent => Consent_Pending and no consentDate (never assumed or fabricated).
        defaultConsent: 'Consent_Pending',
        consentDate: explicitConsent === 'Opted_In' ? parsedConsentDate : null,
        triggerLeadAutomation:
          dto.eventType === 'lead.created' || dto.eventType === 'customer.upsert',
        attribution: {
          externalLeadId:
            typeof mapped.externalLeadId === 'string' ? mapped.externalLeadId : dto.externalEventId,
          externalCampaignId:
            typeof mapped.externalCampaignId === 'string' ? mapped.externalCampaignId : null,
          externalCampaignName:
            typeof mapped.externalCampaignName === 'string' ? mapped.externalCampaignName : null,
          externalAdId: typeof mapped.externalAdId === 'string' ? mapped.externalAdId : null,
          externalFormId: typeof mapped.externalFormId === 'string' ? mapped.externalFormId : null,
          platform: typeof mapped.platform === 'string' ? mapped.platform : null,
          ...(hasConsentEvidence
            ? {
                rawMeta: {
                  consentEvidence: {
                    status: explicitConsent ?? null,
                    fieldName: consentField,
                    rawValue: consentRawValue,
                    consentText,
                    consentTimestamp: parsedConsentDate ? parsedConsentDate.toISOString() : null,
                    verified: trustedConsent,
                    source: sourceLabel,
                  },
                },
              }
            : {}),
        },
      });

      let eventSummary: Record<string, unknown> = {
        contactId: contact.id,
        leadId: lead.id,
        leadCreated,
        dedupeAction,
      };

      if (dto.eventType === 'appointment.booked') {
        const scheduledDate = String(mapped.scheduledDate ?? mapped.date ?? '').trim();
        const scheduledTime = String(mapped.scheduledTime ?? mapped.time ?? '09:00').trim();
        const appointmentType = String(
          mapped.appointmentType ?? mapped.service ?? 'Consultation'
        ).trim();
        const externalAppointmentId = mapped.externalAppointmentId
          ? String(mapped.externalAppointmentId)
          : mapped.appointmentId
          ? String(mapped.appointmentId)
          : dto.externalEventId;

        if (!scheduledDate) {
          throw new BadRequestError('scheduledDate is required for appointment.booked');
        }

        const appointment = await prisma.appointment.create({
          data: {
            customerId,
            contactId: contact.id,
            externalAppointmentId,
            customerName: contact.name,
            phone: contact.phone,
            appointmentType,
            counselorName:
              typeof mapped.counselorName === 'string' ? mapped.counselorName : null,
            scheduledDate,
            scheduledTime,
            timezone: typeof mapped.timezone === 'string' ? mapped.timezone : null,
            source: sourceLabel,
            status: 'Scheduled',
            notes: typeof mapped.notes === 'string' ? mapped.notes : null,
          },
        });

        await this.automationsService.handleAppointmentBooked(appointment).catch(() => {});
        eventSummary = { ...eventSummary, appointmentId: appointment.id, status: appointment.status };
      } else if (dto.eventType === 'appointment.rescheduled') {
        const scheduledDate = String(mapped.scheduledDate ?? mapped.date ?? '').trim();
        const scheduledTime = String(mapped.scheduledTime ?? mapped.time ?? '09:00').trim();
        const externalApptId = mapped.externalAppointmentId
          ? String(mapped.externalAppointmentId)
          : mapped.appointmentId
          ? String(mapped.appointmentId)
          : null;

        if (!scheduledDate) {
          throw new BadRequestError('scheduledDate is required for appointment.rescheduled');
        }

        const existingAppt = externalApptId
          ? await prisma.appointment.findFirst({
              where: {
                customerId,
                OR: [{ id: externalApptId }, { externalAppointmentId: externalApptId }],
              },
            })
          : await prisma.appointment.findFirst({
              where: { customerId, phone: contact.phone, status: { not: 'Cancelled' } },
              orderBy: { createdAt: 'desc' },
            });

        if (!existingAppt) {
          throw new NotFoundError('Appointment to reschedule was not found');
        }

        const updatedAppt = await prisma.appointment.update({
          where: { id: existingAppt.id },
          data: {
            scheduledDate,
            scheduledTime,
            status: 'Rescheduled',
          },
        });

        const reminderSync = await this.automationsService
          .handleAppointmentRescheduled(updatedAppt)
          .catch(() => ({ cancelledPrevious: 0, scheduledNext: 0 }));

        eventSummary = {
          ...eventSummary,
          appointmentId: updatedAppt.id,
          status: updatedAppt.status,
          ...reminderSync,
        };
      } else if (dto.eventType === 'appointment.cancelled') {
        const externalApptId = mapped.externalAppointmentId
          ? String(mapped.externalAppointmentId)
          : mapped.appointmentId
          ? String(mapped.appointmentId)
          : null;

        const existingAppt = externalApptId
          ? await prisma.appointment.findFirst({
              where: {
                customerId,
                OR: [{ id: externalApptId }, { externalAppointmentId: externalApptId }],
              },
            })
          : await prisma.appointment.findFirst({
              where: { customerId, phone: contact.phone, status: { not: 'Cancelled' } },
              orderBy: { createdAt: 'desc' },
            });

        if (!existingAppt) {
          throw new NotFoundError('Appointment to cancel was not found');
        }

        const cancelledAppt = await prisma.appointment.update({
          where: { id: existingAppt.id },
          data: { status: 'Cancelled' },
        });

        const cancelSync = await this.automationsService
          .handleAppointmentCancelled(cancelledAppt)
          .catch(() => ({ cancelledPrevious: 0 }));

        eventSummary = {
          ...eventSummary,
          appointmentId: cancelledAppt.id,
          status: cancelledAppt.status,
          ...cancelSync,
        };
      } else if (dto.eventType === 'payment.due' || dto.eventType === 'payment.received') {
        const invoiceNumber = String(
          mapped.invoiceNumber ?? mapped.invoiceId ?? `INV-${dto.externalEventId}`
        ).trim();
        const totalAmount = Number(mapped.totalAmount ?? mapped.amount ?? 0);
        const paidAmountInput = Number(
          mapped.paidAmount ?? (dto.eventType === 'payment.received' ? totalAmount : 0)
        );
        const currency = String(mapped.currency ?? 'INR').trim().toUpperCase();
        const dueDateVal =
          mapped.dueDate && !Number.isNaN(new Date(String(mapped.dueDate)).getTime())
            ? new Date(String(mapped.dueDate))
            : new Date();

        if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
          throw new BadRequestError('Positive totalAmount or amount is required for payment events');
        }

        const existingInvoice = await prisma.paymentInvoice.findUnique({
          where: { customerId_invoiceNumber: { customerId, invoiceNumber } },
        });

        const finalTotal = existingInvoice ? Number(existingInvoice.totalAmount) : totalAmount;
        const finalPaid = existingInvoice
          ? Math.min(
              finalTotal,
              dto.eventType === 'payment.received'
                ? Number(existingInvoice.paidAmount) + paidAmountInput
                : Number(existingInvoice.paidAmount)
            )
          : Math.min(finalTotal, paidAmountInput);
        const outstanding = Math.max(0, Number((finalTotal - finalPaid).toFixed(4)));
        const invStatus =
          outstanding === 0 ? 'Paid' : finalPaid > 0 ? 'Partially_Paid' : 'Pending';

        const invoice = existingInvoice
          ? await prisma.paymentInvoice.update({
              where: { id: existingInvoice.id },
              data: {
                paidAmount: finalPaid.toFixed(4),
                outstandingAmount: outstanding.toFixed(4),
                status: invStatus,
              },
            })
          : await prisma.paymentInvoice.create({
              data: {
                customerId,
                contactId: contact.id,
                invoiceNumber,
                clientName: contact.name,
                phone: contact.phone,
                email: contact.email,
                totalAmount: finalTotal.toFixed(4),
                paidAmount: finalPaid.toFixed(4),
                outstandingAmount: outstanding.toFixed(4),
                currency,
                dueDate: dueDateVal,
                status: invStatus,
                sourceId: integration?.id ?? null,
              },
            });

        await this.automationsService
          .handlePaymentEvent({
            customerId,
            invoiceId: invoice.id,
            invoiceNumber: invoice.invoiceNumber,
            clientName: invoice.clientName,
            phone: invoice.phone,
            eventType: dto.eventType,
            amount: dto.eventType === 'payment.received' ? paidAmountInput : outstanding,
            currency: invoice.currency,
            dueDate: invoice.dueDate,
          })
          .catch(() => {});

        eventSummary = {
          ...eventSummary,
          invoiceId: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          status: invoice.status,
        };
      }

      const receipt = await prisma.inboundEventReceipt.create({
        data: {
          customerId,
          integrationId: integration?.id ?? null,
          externalEventId: dto.externalEventId,
          eventType: dto.eventType,
          status: 'Success',
          payloadHash,
          responseSummary: eventSummary as Prisma.InputJsonValue,
        },
      });

      if (integration) {
        await prisma.externalIntegration.update({
          where: { id: integration.id },
          data: { lastSyncAt: new Date(), lastSyncStatus: 'Success' },
        });
      }
      if (
        typeof (prisma as unknown as { externalSyncLog?: { create?: unknown } }).externalSyncLog
          ?.create === 'function'
      ) {
        await prisma.externalSyncLog
          .create({
            data: {
              customerId,
              integrationId: integration?.id ?? null,
              action: dto.eventType,
              recordsProcessed: 1,
              successRecords: 1,
              failedRecords: 0,
              status: 'Success',
              message: `Processed ${dto.eventType} (${dto.externalEventId})`,
            },
          })
          .catch(() => {});
      }

      return {
        duplicate: false,
        externalEventId: dto.externalEventId,
        eventType: dto.eventType,
        receiptId: receipt.id,
        summary: eventSummary,
      };
    } catch (err) {
      if (
        typeof (prisma as unknown as { externalSyncLog?: { create?: unknown } }).externalSyncLog
          ?.create === 'function'
      ) {
        await prisma.externalSyncLog
          .create({
            data: {
              customerId,
              integrationId: integration?.id ?? null,
              action: dto.eventType,
              recordsProcessed: 1,
              successRecords: 0,
              failedRecords: 1,
              status: 'Failed',
              message: err instanceof Error ? err.message.slice(0, 500) : 'Inbound event failed',
            },
          })
          .catch(() => {});
      }
      throw err;
    }
  }

  async ingestGoogleAdsWebhook(
    customerId: string,
    payload: z.infer<typeof googleAdsLeadWebhookDtoSchema>
  ) {
    const prisma = this.getPrisma();
    const googleAdsSource =
      typeof (prisma as unknown as { leadSource?: { findUnique?: unknown } }).leadSource
        ?.findUnique === 'function'
        ? await prisma.leadSource.findUnique({
            where: { customerId_sourceKey: { customerId, sourceKey: 'google_ads' } },
          })
        : null;

    if (googleAdsSource && googleAdsSource.enabled === false) {
      throw new ForbiddenError('Google Ads lead source is disabled for this workspace');
    }

    let expectedKey: string | null = null;
    if (googleAdsSource?.credentialsEncrypted && typeof googleAdsSource.credentialsEncrypted === 'object') {
      const cipher = (googleAdsSource.credentialsEncrypted as { encrypted?: unknown }).encrypted;
      if (typeof cipher === 'string' && cipher) {
        try {
          const parsed = JSON.parse(decryptSecret(cipher, this.env)) as { webhookKey?: string };
          expectedKey = parsed.webhookKey || null;
        } catch {
          expectedKey = null;
        }
      }
    }

    if (!expectedKey) {
      throw new ForbiddenError(
        'Google Ads webhook secret key is not configured for this workspace'
      );
    }
    if (!payload.google_key || !safeTimingEqual(payload.google_key, expectedKey)) {
      throw new UnauthorizedError('Invalid Google Ads webhook key');
    }

    const externalEventId = `gads_${payload.lead_id}`;
    const hasReceiptModel =
      typeof (prisma as unknown as { inboundEventReceipt?: { findUnique?: unknown } })
        .inboundEventReceipt?.findUnique === 'function';

    if (hasReceiptModel) {
      const existingReceipt = await prisma.inboundEventReceipt.findUnique({
        where: { customerId_externalEventId: { customerId, externalEventId } },
      });
      if (existingReceipt) {
        return {
          duplicate: true,
          source: 'Google Ads',
          externalEventId,
          previousSummary: existingReceipt.responseSummary,
        };
      }
    }

    const columns = payload.user_column_data ?? [];
    const columnMap: Record<string, string> = {};
    for (const c of columns) {
      const val = c.string_value?.trim();
      if (!val) continue;
      if (c.column_id) columnMap[c.column_id] = val;
      if (c.column_name) columnMap[c.column_name] = val;
    }
    const mappedColumns = applyFieldMapping(columnMap, googleAdsSource?.fieldMapping);
    const lookup = (keys: string[]) => {
      const found = columns.find((c) => {
        const cid = (c.column_id || c.column_name || '').toLowerCase();
        return keys.some((k) => cid.includes(k));
      });
      return found?.string_value?.trim();
    };

    const name =
      (typeof mappedColumns.name === 'string' && mappedColumns.name.trim()) ||
      payload.name?.trim() ||
      lookup(['name', 'full_name']) ||
      'Google Ads Lead';
    const rawPhone =
      (typeof mappedColumns.phone === 'string' && mappedColumns.phone.trim()) ||
      payload.phone?.trim() ||
      lookup(['phone', 'mobile']) ||
      '';
    const email =
      (typeof mappedColumns.email === 'string' && mappedColumns.email.trim()) ||
      payload.email?.trim() ||
      lookup(['email']) ||
      null;
    const country =
      typeof mappedColumns.country === 'string' && mappedColumns.country.trim()
        ? mappedColumns.country.trim()
        : null;

    if (!rawPhone) {
      throw new BadRequestError('Google Ads payload missing phone number');
    }

    const result = await this.upsertContactAndLead({
      customerId,
      name,
      phone: rawPhone,
      email,
      country,
      source: 'Google Ads',
      leadSourceId: googleAdsSource?.id ?? null,
      triggerLeadAutomation: true,
      attribution: {
        externalLeadId: payload.lead_id,
        externalCampaignId:
          payload.campaign_id !== undefined ? String(payload.campaign_id) : null,
        externalFormId: payload.form_id !== undefined ? String(payload.form_id) : null,
        adgroupId: payload.adgroup_id !== undefined ? String(payload.adgroup_id) : null,
        platform: 'Google Ads',
      },
    });

    if (
      typeof (prisma as unknown as { inboundEventReceipt?: { create?: unknown } })
        .inboundEventReceipt?.create === 'function'
    ) {
      const payloadHash = crypto
        .createHash('sha256')
        .update(JSON.stringify({ lead_id: payload.lead_id, campaign_id: payload.campaign_id }))
        .digest('hex');
      await prisma.inboundEventReceipt
        .create({
          data: {
            customerId,
            externalEventId,
            eventType: 'lead.created',
            status: 'Success',
            payloadHash,
            responseSummary: {
              leadId: result.lead.id,
              contactId: result.contact.id,
              leadCreated: result.leadCreated,
              dedupeAction: result.dedupeAction,
            } as Prisma.InputJsonValue,
          },
        })
        .catch(() => {});
    }

    await prisma.leadSource
      .upsert({
        where: { customerId_sourceKey: { customerId, sourceKey: 'google_ads' } },
        update: {
          receivedCount: { increment: result.leadCreated ? 1 : 0 },
          lastSyncAt: new Date(),
          lastTestStatus: 'Success',
          connected: true,
        },
        create: {
          customerId,
          sourceKey: 'google_ads',
          name: 'Google Ads',
          connected: true,
          enabled: true,
          receivedCount: result.leadCreated ? 1 : 0,
          lastSyncAt: new Date(),
          lastTestStatus: 'Success',
        },
      })
      .catch(() => {});

    return {
      source: 'Google Ads',
      leadId: result.lead.id,
      contactId: result.contact.id,
      leadCreated: result.leadCreated,
      dedupeAction: result.dedupeAction,
    };
  }

  async ingestPublicLead(dto: z.infer<typeof publicLeadDtoSchema>) {
    if (dto.websiteHoneypot && dto.websiteHoneypot.trim().length > 0) {
      return { accepted: true, leadCreated: false };
    }

    const prisma = this.getPrisma();
    const res = await upsertSharedLeadSafe(
      prisma,
      {
        customerId: null,
        createdByUserId: null,
        name: dto.name,
        phone: dto.phone,
        email: dto.email ?? null,
        companyName: dto.companyName ?? null,
        country: dto.country ?? null,
        source: dto.source || 'Website',
        stage: 'New',
        consentStatus: 'Opted_In',
        attribution: {
          platform: 'Website',
          inquiryMessage: dto.message ?? null,
        },
      },
      'merge_preserve'
    );

    if (res.leadCreated) {
      if (res.lead.customerId) {
        realtimeEmitter.emitToTenant(res.lead.customerId, 'lead:created', res.lead);
      } else {
        realtimeEmitter.emitToSuperAdmins('lead:created', res.lead);
      }
    }

    return {
      accepted: true,
      leadId: res.lead.id,
      leadCreated: res.leadCreated,
      dedupeAction: res.action,
    };
  }
}

