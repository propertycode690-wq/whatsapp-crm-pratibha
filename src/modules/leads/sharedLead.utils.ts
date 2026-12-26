import type { ConsentStatus, Lead, LeadStage, Prisma, PrismaClient } from '@prisma/client';
import { ConflictError, BadRequestError } from '../../common/errors/AppError';

export function normalizeLeadPhoneE164(raw: string): string {
  const trimmed = String(raw || '').trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  return `+${digits}`;
}

export type SharedLeadDuplicateStrategy =
  | 'strict_conflict'
  | 'skip'
  | 'update'
  | 'merge_preserve';

export interface LeadAttributionPayload {
  externalLeadId?: string | null;
  externalCampaignId?: string | null;
  externalCampaignName?: string | null;
  externalAdId?: string | null;
  externalFormId?: string | null;
  platform?: string | null;
  adgroupId?: string | null;
  inquiryMessage?: string | null;
  rawMeta?: Record<string, unknown> | null;
}

export interface UpsertSharedLeadInput {
  customerId?: string | null;
  createdByUserId?: string | null;
  assignedTo?: string | null;
  leadSourceId?: string | null;
  companyName?: string | null;
  name: string;
  phone: string;
  email?: string | null;
  country?: string | null;
  interestedCountry?: string | null;
  source: string;
  stage?: LeadStage;
  consentStatus?: ConsentStatus;
  consentDate?: Date | null;
  nextFollowupAt?: Date | null;
  attribution?: LeadAttributionPayload;
}

export interface UpsertSharedLeadResult {
  lead: Lead;
  leadCreated: boolean;
  action: 'created' | 'skipped' | 'updated' | 'merged';
}

function isPrismaUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return code === 'P2002';
}

function buildTouchpointEntry(input: UpsertSharedLeadInput): Record<string, unknown> {
  const attr = input.attribution || {};
  return {
    source: input.source,
    ...(input.customerId ? { customerId: input.customerId } : {}),
    ...(attr.platform ? { platform: attr.platform } : {}),
    ...(attr.externalLeadId ? { externalLeadId: attr.externalLeadId } : {}),
    ...(attr.externalCampaignId ? { campaignId: attr.externalCampaignId } : {}),
    ...(attr.externalCampaignName ? { campaignName: attr.externalCampaignName } : {}),
    ...(attr.externalAdId ? { adId: attr.externalAdId } : {}),
    ...(attr.externalFormId ? { formId: attr.externalFormId } : {}),
    ...(attr.adgroupId ? { adgroupId: attr.adgroupId } : {}),
    ...(attr.inquiryMessage ? { inquiryMessage: attr.inquiryMessage } : {}),
    receivedAt: new Date().toISOString(),
  };
}

function mergeAttributionMeta(
  existingMeta: unknown,
  input: UpsertSharedLeadInput
): Prisma.InputJsonValue {
  const base =
    existingMeta && typeof existingMeta === 'object' && !Array.isArray(existingMeta)
      ? { ...(existingMeta as Record<string, unknown>) }
      : {};
  const existingTouchpoints = Array.isArray(base.touchpoints)
    ? [...(base.touchpoints as Array<Record<string, unknown>>)]
    : [];
  const nextEntry = buildTouchpointEntry(input);
  const extId = nextEntry.externalLeadId;
  const alreadyRecorded =
    typeof extId === 'string' &&
    extId.length > 0 &&
    existingTouchpoints.some((tp) => tp && tp.externalLeadId === extId);

  if (!alreadyRecorded) {
    existingTouchpoints.push(nextEntry);
  }

  return {
    ...base,
    ...(input.attribution?.rawMeta ? { latestMeta: input.attribution.rawMeta } : {}),
    ...(input.attribution?.inquiryMessage ? { inquiryMessage: input.attribution.inquiryMessage } : {}),
    touchpoints: existingTouchpoints.slice(-50),
  } as Prisma.InputJsonValue;
}

async function findActiveLeadByPhone(
  prisma: Prisma.TransactionClient | PrismaClient,
  customerId: string | null,
  normalizedPhone: string,
  rawPhone: string
): Promise<Lead | null> {
  const byNormalized = await prisma.lead.findFirst({
    where: { customerId, phoneNormalized: normalizedPhone, deletedAt: null },
  });
  if (byNormalized) return byNormalized;

  return prisma.lead.findFirst({
    where: { customerId, phone: normalizedPhone, deletedAt: null },
  }).then(async (exactNorm) => {
    if (exactNorm) return exactNorm;
    if (rawPhone && rawPhone !== normalizedPhone) {
      return prisma.lead.findFirst({ where: { customerId, phone: rawPhone.trim(), deletedAt: null } });
    }
    return null;
  });
}

async function applyDuplicateRule(
  prisma: Prisma.TransactionClient | PrismaClient,
  existing: Lead,
  input: UpsertSharedLeadInput,
  normalizedPhone: string,
  strategy: SharedLeadDuplicateStrategy
): Promise<UpsertSharedLeadResult> {
  if (strategy === 'strict_conflict') {
    throw new ConflictError('A lead with this phone number already exists in this workspace', [
      { field: 'existingLeadId', message: existing.id },
      { field: 'existingLeadName', message: existing.name },
    ]);
  }

  if (strategy === 'skip' || typeof prisma.lead.update !== 'function') {
    return { lead: existing, leadCreated: false, action: 'skipped' };
  }

  const nextAttributionMeta = mergeAttributionMeta(existing.attributionMeta, input);
  const attr = input.attribution || {};
  const shouldUpgradeConsent =
    input.consentStatus === 'Opted_In' &&
    existing.consentStatus !== 'Opted_In' &&
    // Never silently re-opt-in a lead that opted out.
    existing.consentStatus !== 'Opted_Out';
  // An explicit opt-out is always honoured on an existing lead.
  const shouldDowngradeConsent =
    input.consentStatus === 'Opted_Out' && existing.consentStatus !== 'Opted_Out';
  const resolvedConsentDate =
    input.consentDate instanceof Date
      ? input.consentDate
      : input.consentDate === null
      ? undefined
      : new Date();

  if (strategy === 'update') {
    const updated = await prisma.lead.update({
      where: { id: existing.id },
      data: {
        ...(input.name ? { name: input.name } : {}),
        ...(existing.phoneNormalized ? {} : { phoneNormalized: normalizedPhone }),
        ...(input.email ? { email: input.email } : {}),
        ...(input.companyName ? { companyName: input.companyName } : {}),
        ...(input.country ? { country: input.country } : {}),
        ...(input.interestedCountry ? { interestedCountry: input.interestedCountry } : {}),
        ...(shouldDowngradeConsent ? { consentStatus: 'Opted_Out' as const } : {}),
        ...(shouldUpgradeConsent
          ? {
              consentStatus: 'Opted_In',
              ...(resolvedConsentDate ? { consentDate: resolvedConsentDate } : {}),
            }
          : !existing.consentDate && input.consentDate instanceof Date
          ? { consentDate: input.consentDate }
          : {}),
        ...(input.nextFollowupAt !== undefined ? { nextFollowupAt: input.nextFollowupAt } : {}),
        externalLeadId: existing.externalLeadId ?? attr.externalLeadId ?? null,
        externalCampaignId: existing.externalCampaignId ?? attr.externalCampaignId ?? null,
        externalCampaignName: existing.externalCampaignName ?? attr.externalCampaignName ?? null,
        externalAdId: existing.externalAdId ?? attr.externalAdId ?? null,
        externalFormId: existing.externalFormId ?? attr.externalFormId ?? null,
        attributionMeta: nextAttributionMeta,
      },
    });
    return { lead: updated, leadCreated: false, action: 'updated' };
  }

  // merge_preserve: keep canonical source, stage, assignee, creator, and primary attribution;
  // backfill blank fields and append secondary source/campaign touchpoint safely.
  const merged = await prisma.lead.update({
    where: { id: existing.id },
    data: {
      ...(existing.phoneNormalized ? {} : { phoneNormalized: normalizedPhone }),
      email: existing.email ?? input.email ?? null,
      companyName: existing.companyName ?? input.companyName ?? null,
      country: existing.country ?? input.country ?? null,
      interestedCountry: existing.interestedCountry ?? input.interestedCountry ?? null,
      ...(shouldDowngradeConsent ? { consentStatus: 'Opted_Out' as const } : {}),
      ...(shouldUpgradeConsent
        ? {
            consentStatus: 'Opted_In',
            ...(resolvedConsentDate ? { consentDate: resolvedConsentDate } : {}),
          }
        : !existing.consentDate && input.consentDate instanceof Date
        ? { consentDate: input.consentDate }
        : {}),
      externalLeadId: existing.externalLeadId ?? attr.externalLeadId ?? null,
      externalCampaignId: existing.externalCampaignId ?? attr.externalCampaignId ?? null,
      externalCampaignName: existing.externalCampaignName ?? attr.externalCampaignName ?? null,
      externalAdId: existing.externalAdId ?? attr.externalAdId ?? null,
      externalFormId: existing.externalFormId ?? attr.externalFormId ?? null,
      attributionMeta: nextAttributionMeta,
    },
  });
  return { lead: merged, leadCreated: false, action: 'merged' };
}

export async function upsertSharedLeadSafe(
  prisma: Prisma.TransactionClient | PrismaClient,
  input: UpsertSharedLeadInput,
  strategy: SharedLeadDuplicateStrategy = 'merge_preserve'
): Promise<UpsertSharedLeadResult> {
  const normalizedPhone = normalizeLeadPhoneE164(input.phone);
  if (!normalizedPhone) {
    throw new BadRequestError('Valid phone number is required');
  }

  const targetCustomerId = input.customerId ?? null;
  const existing = await findActiveLeadByPhone(prisma, targetCustomerId, normalizedPhone, input.phone);
  if (existing) {
    return applyDuplicateRule(prisma, existing, input, normalizedPhone, strategy);
  }

  const attr = input.attribution || {};
  const initialTouchpoints = [buildTouchpointEntry(input)];

  try {
    const created = await prisma.lead.create({
      data: {
        customerId: input.customerId ?? null,
        createdByUserId: input.createdByUserId ?? null,
        assignedTo: input.assignedTo ?? null,
        leadSourceId: input.leadSourceId ?? null,
        companyName: input.companyName ?? null,
        name: input.name,
        phone: normalizedPhone,
        phoneNormalized: normalizedPhone,
        email: input.email ?? null,
        country: input.country ?? null,
        interestedCountry: input.interestedCountry ?? null,
        source: input.source,
        stage: input.stage ?? 'New',
        consentStatus: input.consentStatus ?? 'Consent_Pending',
        ...(input.consentDate instanceof Date
          ? { consentDate: input.consentDate }
          : input.consentDate === null
          ? {}
          : input.consentStatus === 'Opted_In'
          ? { consentDate: new Date() }
          : {}),
        ...(input.nextFollowupAt ? { nextFollowupAt: input.nextFollowupAt } : {}),
        externalLeadId: attr.externalLeadId ?? null,
        externalCampaignId: attr.externalCampaignId ?? null,
        externalCampaignName: attr.externalCampaignName ?? null,
        externalAdId: attr.externalAdId ?? null,
        externalFormId: attr.externalFormId ?? null,
        attributionMeta: {
          ...(attr.rawMeta ? { latestMeta: attr.rawMeta } : {}),
          ...(attr.inquiryMessage ? { inquiryMessage: attr.inquiryMessage } : {}),
          touchpoints: initialTouchpoints,
        } as Prisma.InputJsonValue,
      },
    });
    return { lead: created, leadCreated: true, action: 'created' };
  } catch (err) {
    if (!isPrismaUniqueConstraintError(err)) {
      throw err;
    }
    const winner = await findActiveLeadByPhone(prisma, targetCustomerId, normalizedPhone, input.phone);
    if (!winner) {
      throw err;
    }
    return applyDuplicateRule(prisma, winner, input, normalizedPhone, strategy);
  }
}

