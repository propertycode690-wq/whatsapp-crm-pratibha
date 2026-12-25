import type { Prisma, PrismaClient } from '@prisma/client';
import { ACTIVE_ROLES, type ActiveRole } from '../../common/constants/roles';
import { BadRequestError, NotFoundError, QuotaExceededError } from '../../common/errors/AppError';
import { buildPaginationMeta } from '../../common/utils/pagination';
import {
  DEFAULT_FAILURE_REASON,
  extractErrorCodeFromReason,
  sanitizeProviderErrorReason,
} from '../../common/utils/errorSanitizer';
import { getPrismaClient } from '../../config/database';
import { enqueueCampaignJob } from '../../queues';
import { realtimeEmitter } from '../../realtime/socket';
import {
  computeNextQuietHoursEndUtc,
  isValidTimeZone,
  isWithinQuietHours,
} from '../automations/automations.service';
import { normalizePhoneE164 } from '../ingest/ingest.service';
import {
  QuotaService,
  QUOTA_PAUSE_REASON,
  quotaExhaustedMessage,
} from '../quota/quota.service';
import type { WhatsAppDispatchService } from '../whatsapp/whatsappDispatch.service';
import type { TelegramDispatchService } from './telegramDispatch.service';
import type {
  CampaignSegmentFilter,
  CreateCampaignDto,
  EstimateCampaignCostDto,
  ImportAudienceCsvDto,
  ListCampaignsQuery,
  ListFailedRecipientsQuery,
  TestSendCampaignDto,
  UpdateCampaignDto,
} from './campaigns.dto';
import {
  buildTemplateSendComponents,
  getBodyPlaceholderKeys,
  type SendableTemplate,
  type TemplateValueMapping,
} from '../templates/templateSend';

export interface CampaignActorContext {
  userId: string;
  role: ActiveRole;
  tenantCustomerId: string | null;
}

interface CampaignTemplateRecipient {
  name: string;
  phone: string;
  email?: string | null;
  city?: string | null;
  companyName?: string | null;
}

export class CampaignsService {
  private readonly claimLeaseMs: number;
  private readonly telegramDispatch?: TelegramDispatchService;
  private readonly quotaService: QuotaService;

  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly whatsappDispatch?: WhatsAppDispatchService,
    options?: {
      claimLeaseMs?: number;
      telegramDispatch?: TelegramDispatchService;
      quotaService?: QuotaService;
    }
  ) {
    this.quotaService = options?.quotaService ?? new QuotaService(getPrisma);
    this.claimLeaseMs = Math.max(1000, options?.claimLeaseMs ?? 5 * 60 * 1000);
    this.telegramDispatch = options?.telegramDispatch;
  }

  private resolveCustomerId(dtoCustomerId: string | undefined, actor: CampaignActorContext): string {
    const customerId =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? (dtoCustomerId ?? actor.tenantCustomerId)
        : actor.tenantCustomerId;
    if (!customerId) {
      throw new BadRequestError('customerId is required');
    }
    return customerId;
  }

  async list(query: ListCampaignsQuery, actor: CampaignActorContext) {
    const prisma = this.getPrisma();
    const where: Prisma.CampaignWhereInput = {
      deletedAt: null,
      ...(actor.tenantCustomerId ? { customerId: actor.tenantCustomerId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { audienceGroupName: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [items, total] = await Promise.all([
      prisma.campaign.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.campaign.count({ where }),
    ]);

    const campaignIds = items.map((c) => c.id);
    const failedRows =
      campaignIds.length > 0 &&
      typeof (prisma as unknown as { campaignRecipient?: { findMany?: unknown } })
        .campaignRecipient?.findMany === 'function'
        ? await prisma.campaignRecipient.findMany({
            where: {
              campaignId: { in: campaignIds },
              status: 'Failed',
            },
            select: {
              campaignId: true,
              errorReason: true,
            },
            take: 500,
          })
        : [];

    const reasonByCampaign = new Map<string, string>();
    for (const row of failedRows) {
      if (reasonByCampaign.has(row.campaignId)) continue;
      if (row.errorReason && !row.errorReason.startsWith('__CLAIMING__')) {
        reasonByCampaign.set(row.campaignId, sanitizeProviderErrorReason(row.errorReason));
      }
    }

    const getFailedCountFromStats = (stats: unknown): number =>
      stats &&
      typeof stats === 'object' &&
      typeof (stats as Record<string, unknown>).failed === 'number'
        ? ((stats as Record<string, unknown>).failed as number)
        : 0;

    const enrichedItems = items.map((item) => {
      const failedCount = getFailedCountFromStats(item.stats);
      const hasFailures = failedCount > 0 || reasonByCampaign.has(item.id);
      if (!hasFailures) {
        return { ...item, failureSummary: null };
      }
      const reason = reasonByCampaign.get(item.id) ?? DEFAULT_FAILURE_REASON;
      return {
        ...item,
        failureSummary: {
          reason,
          errorCode: extractErrorCodeFromReason(reason),
          failedCount,
        },
      };
    });

    return {
      items: enrichedItems,
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async getById(id: string, actor: CampaignActorContext) {
    const prisma = this.getPrisma();
    const campaign = await prisma.campaign.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
      include: {
        template: { select: { id: true, name: true, title: true, category: true, status: true } },
        recipients: {
          orderBy: { name: 'asc' },
          take: 500,
        },
      },
    });
    if (!campaign) {
      throw new NotFoundError('Campaign not found');
    }

    const recipients = (campaign.recipients ?? []).map((r) => {
      if (r.status !== 'Failed') {
        return { ...r, errorCode: null };
      }
      const reason = r.errorReason
        ? sanitizeProviderErrorReason(r.errorReason)
        : DEFAULT_FAILURE_REASON;
      return {
        ...r,
        errorReason: reason,
        errorCode: extractErrorCodeFromReason(reason),
      };
    });

    const firstFailed = recipients.find((r) => r.status === 'Failed');
    const statsFailedCount =
      campaign.stats &&
      typeof campaign.stats === 'object' &&
      typeof (campaign.stats as Record<string, unknown>).failed === 'number'
        ? ((campaign.stats as Record<string, unknown>).failed as number)
        : 0;
    const failedCount = Math.max(
      statsFailedCount,
      recipients.filter((r) => r.status === 'Failed').length
    );
    const failureSummary =
      failedCount > 0 || firstFailed
        ? {
            reason: firstFailed?.errorReason ?? DEFAULT_FAILURE_REASON,
            errorCode: firstFailed?.errorCode ?? null,
            failedCount,
          }
        : null;

    return {
      ...campaign,
      recipients,
      failureSummary,
    };
  }

  async listFailedRecipients(query: ListFailedRecipientsQuery, actor: CampaignActorContext) {
    const prisma = this.getPrisma();
    const effectiveCustomerId =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? query.customerId
        : actor.tenantCustomerId ?? undefined;

    if (actor.role !== ACTIVE_ROLES.SUPER_ADMIN && !effectiveCustomerId) {
      return {
        items: [],
        meta: buildPaginationMeta(0, query.page, query.limit),
      };
    }

    if (query.campaignId) {
      const ownedCampaign = await prisma.campaign.findFirst({
        where: {
          id: query.campaignId,
          deletedAt: null,
          ...(effectiveCustomerId ? { customerId: effectiveCustomerId } : {}),
        },
        select: { id: true },
      });
      if (!ownedCampaign) {
        throw new NotFoundError('Campaign not found');
      }
    }

    const search = query.search?.trim();
    const where: Prisma.CampaignRecipientWhereInput = {
      status: 'Failed',
      ...(effectiveCustomerId ? { customerId: effectiveCustomerId } : {}),
      ...(query.campaignId ? { campaignId: query.campaignId } : {}),
      campaign: {
        deletedAt: null,
        ...(effectiveCustomerId ? { customerId: effectiveCustomerId } : {}),
      },
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { phone: { contains: search, mode: 'insensitive' } },
              { errorReason: { contains: search, mode: 'insensitive' } },
              { campaign: { name: { contains: search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [rows, total] = await Promise.all([
      prisma.campaignRecipient.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: [{ campaign: { createdAt: 'desc' } }, { name: 'asc' }],
        select: {
          id: true,
          campaignId: true,
          customerId: true,
          name: true,
          phone: true,
          status: true,
          errorReason: true,
          sentAt: true,
          campaign: {
            select: {
              id: true,
              name: true,
              channel: true,
              status: true,
              createdAt: true,
              completedAt: true,
            },
          },
        },
      }),
      prisma.campaignRecipient.count({ where }),
    ]);

    const items = rows.map((row) => {
      const reason = row.errorReason
        ? sanitizeProviderErrorReason(row.errorReason)
        : DEFAULT_FAILURE_REASON;
      return {
        id: row.id,
        campaignId: row.campaignId,
        customerId: row.customerId,
        contactName: row.name,
        phone: row.phone,
        campaignName: row.campaign.name,
        channel: row.campaign.channel,
        status: row.status,
        errorReason: reason,
        errorCode: extractErrorCodeFromReason(reason),
        failedAt: row.sentAt ?? row.campaign.completedAt ?? row.campaign.createdAt,
      };
    });

    return {
      items,
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  private async filterOptedInRecipients(
    customerId: string,
    candidates: Array<{ name: string; phone: string }>
  ): Promise<{ eligible: Array<{ name: string; phone: string }>; suppressedCount: number }> {
    const prisma = this.getPrisma();
    const seenPhones = new Set<string>();
    const normalizedCandidates: Array<{ name: string; phone: string }> = [];
    for (const c of candidates) {
      const phone = normalizePhoneE164(c.phone) || c.phone;
      if (!phone || seenPhones.has(phone)) continue;
      seenPhones.add(phone);
      normalizedCandidates.push({ name: c.name, phone });
    }

    const contactModel = (prisma as unknown as {
      contact?: { findMany?: (args: unknown) => Promise<Array<{ phone: string; consentStatus: string }>> };
    }).contact;
    const convModel = (prisma as unknown as {
      conversation?: { findMany?: (args: unknown) => Promise<Array<{ externalContactId: string; optedOut: boolean }>> };
    }).conversation;

    const optedOutPhones = new Set<string>();
    if (typeof convModel?.findMany === 'function') {
      const convs = await convModel
        .findMany({
          where: { customerId, channel: 'WhatsApp', optedOut: true },
          select: { externalContactId: true, optedOut: true },
        })
        .catch(() => []);
      for (const conv of convs) {
        const p = normalizePhoneE164(conv.externalContactId) || conv.externalContactId;
        if (p) optedOutPhones.add(p);
      }
    }

    let optedInPhones: Set<string> | null = null;
    if (typeof contactModel?.findMany === 'function') {
      const contacts = await contactModel
        .findMany({
          where: { customerId, deletedAt: null },
          select: { phone: true, consentStatus: true },
        })
        .catch(() => []);
      optedInPhones = new Set<string>();
      for (const ct of contacts) {
        if (ct.consentStatus === 'Opted_In') {
          const p = normalizePhoneE164(ct.phone) || ct.phone;
          if (p) optedInPhones.add(p);
        }
      }
    }

    const eligible: Array<{ name: string; phone: string }> = [];
    let suppressedCount = 0;
    for (const item of normalizedCandidates) {
      if (optedOutPhones.has(item.phone)) {
        suppressedCount += 1;
        continue;
      }
      if (optedInPhones !== null && !optedInPhones.has(item.phone)) {
        suppressedCount += 1;
        continue;
      }
      eligible.push(item);
    }

    return { eligible, suppressedCount };
  }

  private async resolveSegmentRecipients(customerId: string, segment?: CampaignSegmentFilter) {
    const prisma = this.getPrisma();
    if (!segment || segment.source === 'MANUAL' || segment.source === 'CSV_IMPORT') {
      return {
        matchedCount: 0,
        optedInCount: 0,
        suppressedCount: 0,
        recipients: [] as Array<{ name: string; phone: string }>,
      };
    }

    if (segment.source === 'AUDIENCE_GROUP') {
      const groupName = segment.groupName?.trim();
      const rows = await prisma.audienceContact.findMany({
        where: {
          customerId,
          ...(groupName && groupName !== 'All Contacts'
            ? { group: { name: groupName } }
            : {}),
        },
        select: { name: true, phone: true },
        take: 10000,
      });
      const { eligible, suppressedCount } = await this.filterOptedInRecipients(customerId, rows);
      return {
        matchedCount: rows.length,
        optedInCount: eligible.length,
        suppressedCount,
        recipients: eligible,
      };
    }

    const contacts = await prisma.contact.findMany({
      where: {
        customerId,
        deletedAt: null,
        ...(segment.label ? { label: segment.label } : {}),
        ...(segment.channel ? { channel: segment.channel } : {}),
        ...(segment.consentStatus ? { consentStatus: segment.consentStatus } : {}),
        ...(segment.search
          ? {
              OR: [
                { name: { contains: segment.search, mode: 'insensitive' } },
                { phone: { contains: segment.search, mode: 'insensitive' } },
                { companyName: { contains: segment.search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      select: { name: true, phone: true, consentStatus: true },
      take: 10000,
    });

    const seenPhones = new Set<string>();
    const optedInCandidates: Array<{ name: string; phone: string }> = [];

    for (const c of contacts) {
      if (c.consentStatus !== 'Opted_In') {
        continue;
      }
      const phone = normalizePhoneE164(c.phone) || c.phone;
      if (!phone || seenPhones.has(phone)) continue;
      seenPhones.add(phone);
      optedInCandidates.push({ name: c.name, phone });
    }

    const { eligible: recipients } = await this.filterOptedInRecipients(customerId, optedInCandidates);
    const suppressedCount = contacts.length - recipients.length;

    return {
      matchedCount: contacts.length,
      optedInCount: recipients.length,
      suppressedCount,
      recipients,
    };
  }

  private async resolveGroupRecipients(
    customerId: string,
    groupIds: string[],
    channel: 'WhatsApp' | 'Telegram'
  ) {
    const prisma = this.getPrisma();
    const uniqueGroupIds = Array.from(new Set(groupIds));
    if (uniqueGroupIds.length === 0) {
      throw new BadRequestError('At least one contact group must be selected');
    }

    const ownedGroups = await prisma.contactGroup.findMany({
      where: {
        id: { in: uniqueGroupIds },
        customerId,
      },
      select: { id: true, name: true },
    });

    if (ownedGroups.length !== uniqueGroupIds.length) {
      throw new BadRequestError(
        'One or more selected contact groups were not found or belong to another workspace'
      );
    }

    const memberships = await prisma.contactGroupMember.findMany({
      where: {
        customerId,
        groupId: { in: uniqueGroupIds },
        contact: {
          customerId,
          deletedAt: null,
        },
      },
      select: {
        contactId: true,
        contact: {
          select: {
            id: true,
            name: true,
            phone: true,
            channel: true,
            consentStatus: true,
          },
        },
      },
    });

    const uniqueByContactId = new Map<
      string,
      { id: string; name: string; phone: string; channel: string; consentStatus: string }
    >();
    for (const m of memberships) {
      if (!m.contact || uniqueByContactId.has(m.contact.id)) continue;
      uniqueByContactId.set(m.contact.id, m.contact);
    }

    const rawMembershipCount = memberships.length;
    const uniqueContactCount = uniqueByContactId.size;
    const duplicatesRemoved = Math.max(0, rawMembershipCount - uniqueContactCount);

    if (channel === 'Telegram') {
      const convModel = (prisma as unknown as {
        conversation?: {
          findMany?: (args: unknown) => Promise<Array<{ externalContactId: string; optedOut: boolean }>>;
        };
      }).conversation;
      const convs =
        typeof convModel?.findMany === 'function'
          ? await convModel
              .findMany({
                where: { customerId, channel: 'Telegram' },
                select: { externalContactId: true, optedOut: true },
              })
              .catch(() => [])
          : [];
      const optedOutChatIds = new Set<string>();
      for (const conv of convs) {
        if (conv.optedOut) {
          const cid = conv.externalContactId.replace(/^tg:/i, '').trim();
          if (cid) optedOutChatIds.add(cid);
        }
      }

      const seenChatIds = new Set<string>();
      const eligible: Array<{ name: string; phone: string }> = [];
      for (const contact of uniqueByContactId.values()) {
        if (contact.consentStatus !== 'Opted_In') continue;
        const chatId = contact.phone.replace(/^tg:/i, '').trim();
        if (!chatId || optedOutChatIds.has(chatId) || seenChatIds.has(chatId)) continue;
        seenChatIds.add(chatId);
        eligible.push({ name: contact.name, phone: chatId });
      }

      return {
        groupNames: ownedGroups.map((g) => g.name),
        rawMembershipCount,
        uniqueContactCount,
        duplicatesRemoved,
        eligibleCount: eligible.length,
        ineligibleCount: Math.max(0, uniqueContactCount - eligible.length),
        recipients: eligible,
      };
    }

    const seenPhones = new Set<string>();
    const optedInCandidates: Array<{ name: string; phone: string }> = [];
    for (const contact of uniqueByContactId.values()) {
      if (contact.consentStatus !== 'Opted_In') continue;
      const normalizedPhone = normalizePhoneE164(contact.phone) || contact.phone;
      if (!normalizedPhone || seenPhones.has(normalizedPhone)) continue;
      seenPhones.add(normalizedPhone);
      optedInCandidates.push({ name: contact.name, phone: normalizedPhone });
    }

    const { eligible } = await this.filterOptedInRecipients(customerId, optedInCandidates);
    return {
      groupNames: ownedGroups.map((g) => g.name),
      rawMembershipCount,
      uniqueContactCount,
      duplicatesRemoved,
      eligibleCount: eligible.length,
      ineligibleCount: Math.max(0, uniqueContactCount - eligible.length),
      recipients: eligible,
    };
  }

  async estimateCost(dto: EstimateCampaignCostDto, actor: CampaignActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);

    const groupResult = dto.groupIds?.length
      ? await this.resolveGroupRecipients(customerId, dto.groupIds, dto.channel)
      : null;

    const segResult =
      !groupResult && dto.segment
        ? await this.resolveSegmentRecipients(customerId, dto.segment)
        : null;

    const recipientCount = groupResult
      ? groupResult.eligibleCount
      : segResult && dto.recipientsCount === undefined
      ? segResult.optedInCount
      : (dto.recipientsCount ?? 0);

    const template = dto.templateId
      ? await prisma.whatsAppTemplate.findFirst({
          where: { id: dto.templateId, customerId, deletedAt: null },
          select: { category: true, name: true, status: true },
        })
      : null;

    const pricingCategory = template?.category ?? 'Marketing';
    const pricing = await prisma.messagePricing.findUnique({
      where: { category: pricingCategory },
      select: { unitPrice: true },
    });
    const unitPrice = dto.channel === 'Telegram' ? 0 : Number(pricing?.unitPrice ?? 0.045);
    const estimatedTotalCost = Number((recipientCount * unitPrice).toFixed(4));

    const customer = await prisma.customer.findUnique({
      where: { id: customerId },
      select: { walletBalance: true },
    });
    const walletBalance = Number(customer?.walletBalance ?? 0);

    // Monthly WhatsApp quota (Telegram is not quota-limited).
    const quota =
      dto.channel === 'Telegram'
        ? null
        : await this.quotaService.getUsage(customerId).catch(() => null);

    return {
      quota: quota
        ? {
            monthlyQuota: quota.monthlyQuota,
            used: quota.used + quota.reserved,
            remaining: quota.remaining,
            state: quota.state,
            resetsAt: quota.resetsAt,
            sufficientQuota: quota.remaining >= recipientCount,
            willExceedBy: Math.max(0, recipientCount - quota.remaining),
          }
        : null,
      totalMatching: groupResult?.uniqueContactCount ?? segResult?.matchedCount ?? recipientCount,
      optedInCount: recipientCount,
      suppressedCount: groupResult?.ineligibleCount ?? segResult?.suppressedCount ?? 0,
      duplicatesRemoved: groupResult?.duplicatesRemoved ?? 0,
      rawMembershipCount: groupResult?.rawMembershipCount ?? recipientCount,
      pricingCategory,
      unitPrice,
      estimatedTotalCost,
      currency: 'USD',
      walletBalance,
      sufficientBalance: walletBalance >= estimatedTotalCost,
    };
  }

  async testSend(dto: TestSendCampaignDto, actor: CampaignActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);
    const normalizedPhone = normalizePhoneE164(dto.phone);
    if (!normalizedPhone || normalizedPhone.replace(/\D/g, '').length < 7) {
      throw new BadRequestError('Valid test recipient phone number is required');
    }

    if (!this.whatsappDispatch) {
      throw new BadRequestError('WhatsApp dispatch service is not configured');
    }

    const template = dto.templateId
      ? await prisma.whatsAppTemplate.findFirst({
          where: { id: dto.templateId, customerId, deletedAt: null },
        })
      : null;

    if (dto.templateId && !template) {
      throw new NotFoundError('Selected WhatsApp template not found');
    }

    let bodyText = dto.message || template?.body || 'Test broadcast message from WhatsApp CRM';
    let templateComponents: unknown[] | undefined;
    if (template) {
      const samples = Array.isArray(template.variables) ? template.variables : [];
      const resolved = this.resolveTemplateMessage({
        template,
        variableMappings: dto.variableMappings,
        recipient: { name: dto.name, phone: normalizedPhone },
        // A test must reach the phone even before every value is filled in
        bodyFallback: (index) => {
          const sample = samples[index] as string | { sample?: unknown } | null | undefined;
          const sampleText = typeof sample === 'string' ? sample : sample?.sample;
          return (
            dto.variables?.[index] ||
            (typeof sampleText === 'string' && sampleText.trim()) ||
            (index === 0 ? dto.name : `Sample ${index + 1}`)
          );
        },
      });
      if (!resolved.ok) throw new BadRequestError(resolved.errorReason);
      bodyText = resolved.bodyText;
      templateComponents = resolved.components;
    } else {
      (dto.variables?.length ? dto.variables : [dto.name]).forEach((val, idx) => {
        bodyText = bodyText.replaceAll(`{{${idx + 1}}}`, () => val);
      });
    }

    const dispatchRes = await this.whatsappDispatch.sendDirectMessage({
      customerId,
      phone: normalizedPhone,
      contactName: dto.name,
      type: template ? 'template' : 'text',
      body: bodyText,
      templateName: template?.name,
      templateLanguage: template?.language,
      templateComponents,
      pricingCategory: template?.category ?? 'Marketing',
      note: 'Campaign Test Send',
    });

    if (!dispatchRes.ok) {
      throw new BadRequestError(dispatchRes.errorReason || 'Failed to send test message');
    }

    return {
      ok: true,
      phone: normalizedPhone,
      externalMessageId: dispatchRes.externalMessageId ?? null,
      templateName: template?.name ?? null,
    };
  }

  private async resolveTelegramRecipients(
    customerId: string,
    audienceMode: 'ALL_OPTED_IN' | 'SELECTED' | undefined,
    selectedRecipients: Array<{ name: string; phone: string }>
  ): Promise<Array<{ name: string; phone: string }>> {
    if (audienceMode !== 'ALL_OPTED_IN' && audienceMode !== 'SELECTED') {
      throw new BadRequestError(
        'Telegram campaigns require explicit audience selection (ALL_OPTED_IN or SELECTED)'
      );
    }

    if (audienceMode === 'SELECTED' && selectedRecipients.length === 0) {
      throw new BadRequestError(
        'At least one opted-in Telegram subscriber must be selected when audience mode is SELECTED'
      );
    }

    const prisma = this.getPrisma();
    const convModel = (prisma as unknown as {
      conversation?: {
        findMany?: (args: unknown) => Promise<
          Array<{ externalContactId: string; optedOut: boolean; lead?: { name?: string | null } | null }>
        >;
      };
    }).conversation;
    const contactModel = (prisma as unknown as {
      contact?: {
        findMany?: (args: unknown) => Promise<Array<{ name: string; phone: string; consentStatus: string }>>;
      };
    }).contact;

    const [convs, cts] = await Promise.all([
      typeof convModel?.findMany === 'function'
        ? convModel
            .findMany({
              where: { customerId, channel: 'Telegram' },
              select: { externalContactId: true, optedOut: true, lead: { select: { name: true } } },
            })
            .catch(() => [])
        : Promise.resolve([]),
      typeof contactModel?.findMany === 'function'
        ? contactModel
            .findMany({
              where: { customerId, channel: 'Telegram', deletedAt: null },
              select: { name: true, phone: true, consentStatus: true },
            })
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    const optedOutIds = new Set<string>();
    const optedInMap = new Map<string, { name: string; phone: string }>();

    for (const ct of cts) {
      const chatId = ct.phone.replace(/^tg:/i, '').trim();
      if (!chatId) continue;
      if (ct.consentStatus === 'Opted_Out') {
        optedOutIds.add(chatId);
        continue;
      }
      if (ct.consentStatus === 'Opted_In' && !optedInMap.has(chatId)) {
        optedInMap.set(chatId, { name: ct.name, phone: chatId });
      }
    }

    for (const conv of convs) {
      const chatId = conv.externalContactId.replace(/^tg:/i, '').trim();
      if (!chatId) continue;
      if (conv.optedOut) {
        optedOutIds.add(chatId);
        optedInMap.delete(chatId);
        continue;
      }
      if (!optedOutIds.has(chatId) && !optedInMap.has(chatId)) {
        optedInMap.set(chatId, {
          name: conv.lead?.name || `Telegram User (${chatId})`,
          phone: chatId,
        });
      }
    }

    if (audienceMode === 'ALL_OPTED_IN') {
      return Array.from(optedInMap.values());
    }

    const seen = new Set<string>();
    const result: Array<{ name: string; phone: string }> = [];
    for (const r of selectedRecipients) {
      const chatId = r.phone.replace(/^tg:/i, '').trim();
      if (!chatId || optedOutIds.has(chatId) || !optedInMap.has(chatId)) {
        throw new BadRequestError(
          `Subscriber "${r.phone}" is invalid, opted out, blocked, or does not belong to this workspace`
        );
      }
      if (seen.has(chatId)) continue;
      seen.add(chatId);
      const eligible = optedInMap.get(chatId)!;
      result.push({ name: r.name || eligible.name, phone: chatId });
    }
    return result;
  }

  async create(dto: CreateCampaignDto, actor: CampaignActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);
    let recipients = dto.recipients ?? [];
    let resolvedGroupNames: string[] = [];

    if (dto.groupIds?.length) {
      const groupResult = await this.resolveGroupRecipients(
        customerId,
        dto.groupIds,
        dto.channel
      );
      recipients = groupResult.recipients;
      resolvedGroupNames = groupResult.groupNames;
      if (dto.channel === 'Telegram') {
        const text = dto.description?.trim() ?? '';
        if (!text) {
          throw new BadRequestError('Telegram broadcast message text is required');
        }
        if (text.length > 4096) {
          throw new BadRequestError('Telegram broadcast message cannot exceed 4096 characters');
        }
      }
    } else if (dto.channel === 'Telegram') {
      const text = dto.description?.trim() ?? '';
      if (!text) {
        throw new BadRequestError('Telegram broadcast message text is required');
      }
      if (text.length > 4096) {
        throw new BadRequestError('Telegram broadcast message cannot exceed 4096 characters');
      }
      if (dto.telegramAudienceMode === 'GROUPS') {
        throw new BadRequestError('At least one contact group must be selected');
      }
      const explicitMode: 'ALL_OPTED_IN' | 'SELECTED' | undefined =
        dto.telegramAudienceMode ??
        (dto.audienceSource === 'ALL_OPTED_IN' || dto.audienceSource === 'SELECTED'
          ? dto.audienceSource
          : undefined);
      recipients = await this.resolveTelegramRecipients(customerId, explicitMode, recipients);
    } else if (recipients.length === 0 && dto.segment) {
      const seg = await this.resolveSegmentRecipients(customerId, dto.segment);
      recipients = seg.recipients;
    } else if (recipients.length > 0) {
      const filtered = await this.filterOptedInRecipients(customerId, recipients);
      recipients = filtered.eligible;
    }

    if (recipients.length === 0) {
      throw new BadRequestError(
        'No eligible opted-in recipients found for this campaign. Ensure contacts are opted in and not unsubscribed.'
      );
    }

    return prisma.$transaction(async (tx) => {
      const campaign = await tx.campaign.create({
        data: {
          customerId,
          templateId: dto.channel === 'Telegram' ? null : (dto.templateId ?? null),
          channel: dto.channel,
          name: dto.name,
          description: dto.description ?? null,
          type: dto.type,
          status: dto.scheduledFor ? 'Scheduled' : 'Draft',
          audienceSource: dto.audienceSource,
          audienceGroupName:
            dto.audienceGroupName ??
            (resolvedGroupNames.length > 0
              ? resolvedGroupNames.join(', ').slice(0, 128)
              : dto.segment?.groupName ?? null),
          variableMappings: (dto.variableMappings ??
            (dto.groupIds?.length
              ? { groupIds: dto.groupIds }
              : dto.segment
              ? { segment: dto.segment }
              : null)) as Prisma.InputJsonValue,
          totalRecipients: recipients.length,
          scheduledFor: dto.scheduledFor ?? null,
          timezone: dto.timezone ?? null,
          stats: { sent: 0, delivered: 0, read: 0, failed: 0 },
        },
      });

      if (recipients.length > 0) {
        for (let i = 0; i < recipients.length; i += 500) {
          const chunk = recipients.slice(i, i + 500);
          await tx.campaignRecipient.createMany({
            data: chunk.map((r) => ({
              customerId,
              campaignId: campaign.id,
              name: r.name,
              phone: r.phone,
              status: 'Pending',
            })),
          });
        }
      }

      return campaign;
    });
  }

  private async findScopedCampaign(id: string, actor: CampaignActorContext) {
    const prisma = this.getPrisma();
    const campaign = await prisma.campaign.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
    });
    if (!campaign) {
      throw new NotFoundError('Campaign not found');
    }
    return campaign;
  }

  async transition(
    id: string,
    action: 'send' | 'pause' | 'resume' | 'cancel',
    actor: CampaignActorContext
  ) {
    const prisma = this.getPrisma();
    const campaign = await this.findScopedCampaign(id, actor);

    const allowedFrom: Record<typeof action, string[]> = {
      send: ['Draft', 'Scheduled'],
      pause: ['Running', 'Scheduled'],
      resume: ['Paused'],
      cancel: ['Draft', 'Scheduled', 'Running', 'Paused'],
    };

    if (!allowedFrom[action].includes(campaign.status)) {
      throw new BadRequestError(`Cannot ${action} campaign in ${campaign.status} status`);
    }

    if ((action === 'send' || action === 'resume') && campaign.channel !== 'Telegram' && campaign.templateId) {
      const tpl = await prisma.whatsAppTemplate.findFirst({
        where: { id: campaign.templateId, customerId: campaign.customerId, deletedAt: null },
        select: { status: true },
      });
      if (!tpl || tpl.status !== 'Approved') {
        throw new BadRequestError(
          `Cannot ${action} campaign: WhatsApp template status is ${tpl?.status ?? 'missing'} (must be Approved)`
        );
      }
    }

    if (action === 'send' || action === 'resume') {
      const recipientCount = await prisma.campaignRecipient.count({
        where: { campaignId: campaign.id },
      });
      if (recipientCount === 0) {
        throw new BadRequestError(`Cannot ${action} campaign with 0 recipients`);
      }
    }

    let quotaInfo: { remaining: number; pendingRecipients: number; willPause: boolean } | null = null;
    if ((action === 'send' || action === 'resume') && campaign.channel !== 'Telegram') {
      const usage = await this.quotaService.getUsage(campaign.customerId);
      if (usage) {
        if (usage.remaining <= 0) {
          throw new QuotaExceededError(quotaExhaustedMessage(usage));
        }
        const pending = await prisma.campaignRecipient.count({
          where: { campaignId: campaign.id, status: 'Pending' },
        });
        quotaInfo = {
          remaining: usage.remaining,
          pendingRecipients: pending,
          willPause: pending > usage.remaining,
        };
      }
    }

    const isFutureSchedule =
      action === 'resume' &&
      Boolean(campaign.scheduledFor) &&
      new Date(campaign.scheduledFor as Date | string) > new Date();

    const nextStatus =
      action === 'send'
        ? 'Running'
        : action === 'resume'
        ? isFutureSchedule
          ? 'Scheduled'
          : 'Running'
        : action === 'pause'
        ? 'Paused'
        : 'Cancelled';

    const resumeStats =
      action === 'resume' || action === 'send'
        ? (() => {
            const s = { ...((campaign.stats as Record<string, unknown> | null) ?? {}) };
            delete s.pauseReason;
            delete s.pauseMessage;
            return s;
          })()
        : undefined;
    const updatedRow = await prisma.campaign.update({
      where: { id },
      data: {
        status: nextStatus,
        ...(resumeStats && (campaign.stats as Record<string, unknown> | null)?.pauseReason
          ? { stats: resumeStats as Prisma.InputJsonValue }
          : {}),
      },
    });
    const updated = quotaInfo ? Object.assign(updatedRow, { quota: quotaInfo }) : updatedRow;

    if (nextStatus === 'Running') {
      enqueueCampaignJob({
        customerId: updated.customerId,
        campaignId: updated.id,
      }).catch(() => {});
    }

    return updated;
  }

  async listAudiences(actor: CampaignActorContext) {
    const prisma = this.getPrisma();
    return prisma.audienceGroup.findMany({
      where: {
        ...(actor.tenantCustomerId ? { customerId: actor.tenantCustomerId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      include: {
        _count: { select: { contacts: true } },
      },
    });
  }

  async importAudienceCsv(dto: ImportAudienceCsvDto, actor: CampaignActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);

    return prisma.$transaction(async (tx) => {
      const group = await tx.audienceGroup.upsert({
        where: {
          customerId_name: {
            customerId,
            name: dto.groupName,
          },
        },
        update: {},
        create: {
          customerId,
          name: dto.groupName,
        },
      });

      let importedCount = 0;
      for (const c of dto.contacts) {
        await tx.audienceContact.upsert({
          where: {
            customerId_phone: {
              customerId,
              phone: c.phone,
            },
          },
          update: {
            groupId: group.id,
            name: c.name,
            email: c.email ?? null,
            city: c.city ?? null,
            dob: c.dob ?? null,
            importSource: 'CSV',
          },
          create: {
            customerId,
            groupId: group.id,
            name: c.name,
            phone: c.phone,
            email: c.email ?? null,
            city: c.city ?? null,
            dob: c.dob ?? null,
            importSource: 'CSV',
          },
        });
        importedCount += 1;
      }

      return {
        group,
        importedCount,
      };
    });
  }

  async update(id: string, dto: UpdateCampaignDto, actor: CampaignActorContext) {
    const prisma = this.getPrisma();
    const existing = await prisma.campaign.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundError('Campaign not found');
    }

    return prisma.campaign.update({
      where: { id: existing.id },
      data: {
        ...(dto.templateId !== undefined ? { templateId: dto.templateId } : {}),
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.description !== undefined ? { description: dto.description } : {}),
        ...(dto.audienceGroupName !== undefined ? { audienceGroupName: dto.audienceGroupName } : {}),
        ...(dto.scheduledFor !== undefined ? { scheduledFor: dto.scheduledFor } : {}),
        ...(dto.timezone !== undefined ? { timezone: dto.timezone } : {}),
        ...(dto.variableMappings !== undefined
          ? { variableMappings: dto.variableMappings as Prisma.InputJsonValue }
          : {}),
      },
      include: {
        template: { select: { id: true, name: true, title: true, category: true } },
        _count: { select: { recipients: true } },
      },
    });
  }

  async remove(id: string, actor: CampaignActorContext) {
    const prisma = this.getPrisma();
    const existing = await prisma.campaign.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundError('Campaign not found');
    }

    await prisma.campaign.update({
      where: { id: existing.id },
      data: { deletedAt: new Date() },
    });
  }

  async deleteAudience(id: string, actor: CampaignActorContext) {
    const prisma = this.getPrisma();
    const tenantWhere =
      actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
        ? { customerId: actor.tenantCustomerId }
        : {};

    const contact = await prisma.audienceContact.findFirst({
      where: { id, ...tenantWhere },
      select: { id: true },
    });
    if (contact) {
      await prisma.audienceContact.delete({ where: { id: contact.id } });
      return;
    }

    const group = await prisma.audienceGroup.findFirst({
      where: { id, ...tenantWhere },
      select: { id: true },
    });
    if (group) {
      await prisma.audienceGroup.delete({ where: { id: group.id } });
      return;
    }

    throw new NotFoundError('Audience record not found');
  }

  private extractVariableMappingsList(raw: unknown): Array<{
    key: string;
    source: string;
    customValue?: string;
    fallback?: string;
  }> {
    if (Array.isArray(raw)) {
      return raw.filter((m): m is { key: string; source: string; customValue?: string; fallback?: string } =>
        Boolean(m && typeof m === 'object' && 'key' in m)
      );
    }
    if (raw && typeof raw === 'object' && 'mappings' in raw && Array.isArray((raw as { mappings: unknown }).mappings)) {
      return this.extractVariableMappingsList((raw as { mappings: unknown }).mappings);
    }
    return [];
  }

  private resolveMappedValue(
    mapping: TemplateValueMapping | undefined,
    source: string,
    recipient: CampaignTemplateRecipient
  ): string {
    let value = '';
    if (source === 'name') value = recipient.name || '';
    else if (source === 'phone') value = recipient.phone || '';
    else if (source === 'email') value = recipient.email || '';
    else if (source === 'city') value = recipient.city || '';
    else if (source === 'company' || source === 'companyName') value = recipient.companyName || '';
    else if (source === 'custom') value = mapping?.customValue || '';
    return value.trim() ? value : mapping?.fallback || '';
  }

  /** Fills in the body, header and button values of a template for one recipient. */
  private resolveTemplateMessage(params: {
    template: SendableTemplate & { body: string };
    variableMappings: unknown;
    recipient: CampaignTemplateRecipient;
    bodyFallback?: (index: number) => string;
  }):
    | { ok: true; bodyText: string; components: unknown[] | undefined }
    | { ok: false; errorReason: string } {
    const mappings = this.extractVariableMappingsList(params.variableMappings);
    const mappingFor = (key: string) => mappings.find((m) => String(m.key) === key);
    const bodyParameters: string[] = [];
    let bodyText = params.template.body;

    for (const [index, key] of getBodyPlaceholderKeys(params.template.body).entries()) {
      const mapping = mappingFor(key);
      const source = mapping?.source || (key === '1' ? 'name' : 'custom');
      let value = this.resolveMappedValue(mapping, source, params.recipient);
      if (!value.trim()) value = params.bodyFallback?.(index) ?? '';
      if (!value.trim()) {
        return { ok: false, errorReason: `Missing required template variable {{${key}}}` };
      }
      bodyParameters.push(value);
      bodyText = bodyText.replaceAll(`{{${key}}}`, () => value);
    }

    const built = buildTemplateSendComponents({
      template: params.template,
      bodyParameters,
      resolveExtra: (key) => {
        const mapping = mappingFor(key);
        return this.resolveMappedValue(mapping, mapping?.source || 'custom', params.recipient);
      },
    });
    return built.ok ? { ok: true, bodyText, components: built.components } : built;
  }

  async processCampaignDispatch(campaignId: string): Promise<void> {
    const prisma = this.getPrisma();
    const campaign = await prisma.campaign.findFirst({
      where: { id: campaignId, deletedAt: null },
      include: { template: true },
    });

    if (!campaign) return;

    if (campaign.channel === 'Telegram') {
      if (this.telegramDispatch) {
        await this.telegramDispatch.processTelegramCampaign(campaignId);
      }
      return;
    }

    if (campaign.status === 'Scheduled') {
      const now = new Date();
      if (!campaign.scheduledFor || new Date(campaign.scheduledFor) > now) {
        return;
      }
      if (typeof prisma.campaign.updateMany === 'function') {
        const transitioned = await prisma.campaign.updateMany({
          where: {
            id: campaign.id,
            status: 'Scheduled',
            scheduledFor: { lte: now },
          },
          data: { status: 'Running' },
        });
        if (transitioned.count === 0) {
          return;
        }
      } else {
        await prisma.campaign.update({
          where: { id: campaign.id },
          data: { status: 'Running' },
        });
      }
      campaign.status = 'Running';
    }

    if (campaign.status !== 'Running') return;
    if (campaign.template && campaign.template.status !== 'Approved') {
      await prisma.campaign.update({
        where: { id: campaign.id },
        data: { status: 'Paused' },
      });
      return;
    }
    if (!this.whatsappDispatch) return;

    // Fix 5: Respect configured tenant quiet hours without inventing timezone or quiet hours
    const customerModel = (prisma as unknown as {
      customer?: { findFirst?: (args: unknown) => Promise<{ brandingConfig?: unknown } | null> };
    }).customer;
    let tenantQuietHours: unknown = null;
    let tenantTz: string | null = null;
    if (typeof customerModel?.findFirst === 'function') {
      const cust = await customerModel
        .findFirst({
          where: { id: campaign.customerId, deletedAt: null },
          select: { brandingConfig: true },
        })
        .catch(() => null);
      if (cust?.brandingConfig && typeof cust.brandingConfig === 'object') {
        const bc = cust.brandingConfig as { timezone?: string; quietHours?: unknown };
        tenantQuietHours = bc.quietHours ?? null;
        tenantTz = typeof bc.timezone === 'string' ? bc.timezone : null;
      }
    }
    const qhTz =
      tenantQuietHours && typeof tenantQuietHours === 'object' && 'timezone' in tenantQuietHours
        ? (tenantQuietHours as { timezone?: string }).timezone
        : null;
    const effectiveTz = isValidTimeZone(campaign.timezone)
      ? campaign.timezone.trim()
      : isValidTimeZone(tenantTz)
      ? tenantTz.trim()
      : isValidTimeZone(qhTz)
      ? qhTz.trim()
      : null;

    if (tenantQuietHours && effectiveTz) {
      const now = new Date();
      if (isWithinQuietHours(tenantQuietHours, now, effectiveTz)) {
        const nextAllowedAt = computeNextQuietHoursEndUtc(tenantQuietHours, now, effectiveTz);
        await prisma.campaign.update({
          where: { id: campaign.id },
          data: { status: 'Scheduled', scheduledFor: nextAllowedAt },
        });
        await enqueueCampaignJob(
          { customerId: campaign.customerId, campaignId: campaign.id },
          { delayMs: Math.max(1000, nextAllowedAt.getTime() - now.getTime()) }
        ).catch(() => {});
        return;
      }
    }

    const pendingRecipients = await prisma.campaignRecipient.findMany({
      where: { campaignId: campaign.id, status: 'Pending' },
      orderBy: { name: 'asc' },
    });

    let sentCount = 0;
    let failedCount = 0;
    let quotaPaused = false;

    for (const recipient of pendingRecipients) {
      // Fix 3: Atomic row-level claim with timestamped lease for crash recovery
      if (typeof prisma.campaignRecipient.updateMany === 'function') {
        const existingReason = (recipient as { errorReason?: string | null }).errorReason ?? null;
        const nowMs = Date.now();
        if (existingReason && existingReason.startsWith('__CLAIMING__')) {
          const parts = existingReason.split(':');
          const claimedAtMs = parts.length > 1 ? Number(parts[1]) : Number.NaN;
          if (Number.isFinite(claimedAtMs) && nowMs - claimedAtMs < this.claimLeaseMs) {
            // Active claim held by another worker within lease window
            continue;
          }
        } else if (existingReason !== null) {
          continue;
        }

        const claimMarker = `__CLAIMING__:${nowMs}`;
        const claim = await prisma.campaignRecipient.updateMany({
          where: { id: recipient.id, status: 'Pending', errorReason: existingReason },
          data: { errorReason: claimMarker },
        });
        if (claim.count === 0) {
          continue;
        }
      }

      const latest = await prisma.campaign.findUnique({
        where: { id: campaign.id },
        select: { status: true },
      });
      if (!latest || latest.status !== 'Running') {
        await prisma.campaignRecipient
          .update({ where: { id: recipient.id }, data: { errorReason: null } })
          .catch(() => {});
        break;
      }

      // Fix 6: Strict opt-in re-check immediately before dispatch
      const { eligible } = await this.filterOptedInRecipients(campaign.customerId, [
        { name: recipient.name, phone: recipient.phone },
      ]);
      if (eligible.length === 0) {
        failedCount += 1;
        await prisma.campaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: 'Failed',
            errorReason: 'Skipped: Contact is not Opted_In or has opted out (STOP)',
          },
        });
        continue;
      }

      // Load optional contact metadata for variable mappings
      // Note: Contact schema does not have a `city` column; hydrate `city` from AudienceContact when available.
      let extraMeta: { email?: string | null; city?: string | null; companyName?: string | null } = {};
      const contactModel = (prisma as unknown as {
        contact?: { findFirst?: (args: unknown) => Promise<{ email?: string | null; companyName?: string | null } | null> };
      }).contact;
      if (typeof contactModel?.findFirst === 'function') {
        const ct = await contactModel
          .findFirst({
            where: { customerId: campaign.customerId, phone: recipient.phone, deletedAt: null },
            select: { email: true, companyName: true },
          })
          .catch(() => null);
        if (ct) extraMeta = { ...extraMeta, email: ct.email, companyName: ct.companyName };
      }
      const audienceContactModel = (prisma as unknown as {
        audienceContact?: {
          findFirst?: (args: unknown) => Promise<{ email?: string | null; city?: string | null } | null>;
        };
      }).audienceContact;
      if (typeof audienceContactModel?.findFirst === 'function') {
        const ac = await audienceContactModel
          .findFirst({
            where: { customerId: campaign.customerId, phone: recipient.phone },
            select: { email: true, city: true },
          })
          .catch(() => null);
        if (ac) {
          extraMeta = {
            ...extraMeta,
            email: extraMeta.email ?? ac.email,
            city: ac.city ?? extraMeta.city,
          };
        }
      }

      let bodyText = campaign.description || campaign.name;
      let templateComponents: unknown[] | undefined;

      if (campaign.template) {
        const resolvedVars = this.resolveTemplateMessage({
          template: campaign.template,
          variableMappings: campaign.variableMappings,
          recipient: {
            name: recipient.name,
            phone: recipient.phone,
            ...extraMeta,
          },
        });
        if (!resolvedVars.ok) {
          failedCount += 1;
          await prisma.campaignRecipient.update({
            where: { id: recipient.id },
            data: {
              status: 'Failed',
              errorReason: resolvedVars.errorReason.slice(0, 255),
            },
          });
          continue;
        }
        bodyText = resolvedVars.bodyText;
        templateComponents = resolvedVars.components;
      }

      const dispatchRes = await this.whatsappDispatch.sendDirectMessage({
        customerId: campaign.customerId,
        phone: recipient.phone,
        contactName: recipient.name,
        type: campaign.template ? 'template' : 'text',
        body: bodyText,
        templateName: campaign.template?.name,
        templateLanguage: campaign.template?.language,
        templateComponents,
        pricingCategory: campaign.template?.category ?? 'Marketing',
        campaignId: campaign.id,
        note: `Campaign: ${campaign.name}`,
      });

      if (dispatchRes.ok) {
        sentCount += 1;
        await prisma.campaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: 'Sent',
            externalMessageId: dispatchRes.externalMessageId ?? null,
            sentAt: new Date(),
            errorReason: null,
          },
        });
      } else if (dispatchRes.errorCode === 'QUOTA_EXHAUSTED') {
        // Monthly quota ran out: keep this recipient (and all remaining ones) Pending and pause
        // the campaign so nothing is discarded; it resumes once quota is available again.
        quotaPaused = true;
        await prisma.campaignRecipient.update({
          where: { id: recipient.id },
          data: { status: 'Pending', errorReason: null },
        });
        if (typeof prisma.campaign.updateMany === 'function') {
          await prisma.campaign.updateMany({
            where: { id: campaign.id, status: 'Running' },
            data: { status: 'Paused' },
          });
        } else {
          await prisma.campaign.update({ where: { id: campaign.id }, data: { status: 'Paused' } });
        }
        break;
      } else {
        failedCount += 1;
        await prisma.campaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: 'Failed',
            errorReason: sanitizeProviderErrorReason(dispatchRes.errorReason, {
              fallback: 'Dispatch failed',
            }),
          },
        });
      }
    }

    const [totalSent, totalDelivered, totalRead, totalFailed, remainingPending] =
      await Promise.all([
        prisma.campaignRecipient.count({
          where: { campaignId: campaign.id, status: { in: ['Sent', 'Delivered', 'Read'] } },
        }),
        prisma.campaignRecipient.count({
          where: { campaignId: campaign.id, status: { in: ['Delivered', 'Read'] } },
        }),
        prisma.campaignRecipient.count({
          where: { campaignId: campaign.id, status: 'Read' },
        }),
        prisma.campaignRecipient.count({
          where: { campaignId: campaign.id, status: 'Failed' },
        }),
        prisma.campaignRecipient.count({
          where: { campaignId: campaign.id, status: 'Pending' },
        }),
      ]);

    const currentCampaign = await prisma.campaign.findUnique({
      where: { id: campaign.id },
      select: { status: true, totalRecipients: true },
    });

    const hasRecipients =
      (currentCampaign?.totalRecipients ?? 0) > 0 ||
      totalSent + totalDelivered + totalRead + totalFailed + remainingPending > 0;

    const outcome = !hasRecipients
      ? 'Failed'
      : remainingPending > 0
      ? 'Processing'
      : totalSent === 0 && totalFailed > 0
      ? 'Failed'
      : totalSent > 0 && totalFailed > 0
      ? 'Partially Completed'
      : 'Completed';

    const nextStatus =
      currentCampaign?.status === 'Running' && remainingPending === 0
        ? hasRecipients
          ? 'Completed'
          : 'Draft'
        : currentCampaign?.status;

    const nextStats = {
      sent: totalSent,
      delivered: totalDelivered,
      read: totalRead,
      failed: totalFailed,
      pending: remainingPending,
      outcome,
      ...(quotaPaused
        ? {
            pauseReason: QUOTA_PAUSE_REASON,
            pauseMessage:
              'Paused: monthly message quota exhausted. Unsent recipients are kept and will resume when the quota is increased or the next billing month starts.',
          }
        : {}),
    };

    const updatedCampaign = await prisma.campaign.update({
      where: { id: campaign.id },
      data: {
        ...(nextStatus ? { status: nextStatus } : {}),
        ...(nextStatus === 'Completed' && remainingPending === 0 ? { completedAt: new Date() } : {}),
        stats: nextStats,
      },
    });
    const targetCustomerId = updatedCampaign?.customerId ?? campaign.customerId;
    if (targetCustomerId) {
      realtimeEmitter.emitToTenant(targetCustomerId, 'campaign:updated', {
        id: campaign.id,
        customerId: targetCustomerId,
        status: updatedCampaign?.status ?? nextStatus,
        stats: updatedCampaign?.stats ?? nextStats,
      });
    }
  }

  async runDueScheduledCampaigns(): Promise<number> {
    const prisma = this.getPrisma();
    const dueCampaigns = await prisma.campaign.findMany({
      where: {
        status: 'Scheduled',
        deletedAt: null,
        scheduledFor: { lte: new Date() },
      },
      select: { id: true, customerId: true },
      take: 20,
    });

    let triggered = 0;
    const now = new Date();
    for (const camp of dueCampaigns) {
      if (typeof prisma.campaign.updateMany === 'function') {
        const transitioned = await prisma.campaign.updateMany({
          where: { id: camp.id, status: 'Scheduled', scheduledFor: { lte: now } },
          data: { status: 'Running' },
        });
        if (transitioned.count === 0) {
          continue;
        }
      } else {
        await prisma.campaign.update({
          where: { id: camp.id },
          data: { status: 'Running' },
        });
      }
      await enqueueCampaignJob({ customerId: camp.customerId, campaignId: camp.id }).catch(
        () => {}
      );
      triggered += 1;
    }
    return triggered;
  }

  async retryFailedRecipients(
    id: string,
    recipientId: string | undefined,
    actor: CampaignActorContext
  ) {
    const prisma = this.getPrisma();
    const existing = await prisma.campaign.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
      select: { id: true, customerId: true },
    });
    if (!existing) {
      throw new NotFoundError('Campaign not found');
    }

    const updatedRecipients = await prisma.campaignRecipient.updateMany({
      where: {
        campaignId: existing.id,
        customerId: existing.customerId,
        status: 'Failed',
        ...(recipientId ? { id: recipientId } : {}),
      },
      data: {
        status: 'Pending',
        errorReason: null,
      },
    });

    if (updatedRecipients.count > 0) {
      await prisma.campaign.update({
        where: { id: existing.id },
        data: { status: 'Running' },
      });
      await enqueueCampaignJob({
        customerId: existing.customerId,
        campaignId: existing.id,
      }).catch(() => {});
    }

    return {
      campaignId: existing.id,
      retriedCount: updatedRecipients.count,
    };
  }
}
