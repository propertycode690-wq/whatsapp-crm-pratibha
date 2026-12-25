import crypto from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { ACTIVE_ROLES, type ActiveRole } from '../../common/constants/roles';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, UnauthorizedError } from '../../common/errors/AppError';
import { GoogleAdsClient, GoogleAdsError } from '../../common/services/googleAdsClient';
import { extractMetaLeadCount, MetaGraphClient, MetaGraphError } from '../../common/services/metaGraphClient';
import { decryptSecret, encryptSecret } from '../../common/utils/crypto';
import { buildPaginationMeta } from '../../common/utils/pagination';
import { getPrismaClient } from '../../config/database';
import { DEFAULT_META_GRAPH_API_VERSION, getEnv, type AppEnv } from '../../config/env';
import type { AutomationsService } from '../automations/automations.service';
import { normalizePhoneE164 } from '../ingest/ingest.service';
import { resolveWorkspaceBusinessPhone } from '../instagram/instagram.service';
import { renderReplyWithWhatsAppLink } from '../instagram/whatsappLink';
import { upsertSharedLeadSafe } from '../leads/sharedLead.utils';
import { realtimeEmitter } from '../../realtime/socket';

export const upsertLeadSourceDtoSchema = z
  .object({
    name: z.string().trim().min(2).max(128).optional(),
    connected: z.boolean().optional(),
    enabled: z.boolean().optional(),
    credentials: z.record(z.string(), z.unknown()).optional(),
    fieldMapping: z.record(z.string(), z.unknown()).nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .strict();

export const upsertMetaAdsDtoSchema = z
  .object({
    connected: z.boolean().optional(),
    adAccountId: z.string().trim().max(64).nullable().optional(),
    pageName: z.string().trim().max(191).nullable().optional(),
    dailySpendCap: z.coerce.number().min(0).max(100000).nullable().optional(),
    conversionFeedback: z.boolean().optional(),
  })
  .strict();

export const connectMetaAdsDtoSchema = z
  .object({
    code: z.string().trim().min(6).max(4096).optional(),
    accessToken: z.string().trim().min(10).max(4096).optional(),
    redirectUri: z.string().trim().url().optional(),
    adAccountId: z.string().trim().max(64).optional(),
    pixelId: z.string().trim().min(4).max(64).optional(),
  })
  .strict()
  .refine((val) => Boolean(val.code || val.accessToken), {
    message: 'Either OAuth code or accessToken is required',
  });

export const sendMetaConversionEventDtoSchema = z
  .object({
    eventName: z.enum(['Lead', 'Purchase', 'Schedule', 'CompleteRegistration', 'Contact']).default('Lead'),
    eventId: z.string().trim().min(4).max(128),
    leadId: z.string().uuid().optional(),
    pixelId: z.string().trim().min(4).max(64).optional(),
    phone: z.string().trim().max(32).optional(),
    email: z.string().trim().email().optional(),
    ctwaClid: z.string().trim().max(255).optional(),
    value: z.coerce.number().min(0).max(10000000).optional(),
    currency: z.string().trim().length(3).optional(),
  })
  .strict()
  .refine((val) => Boolean(val.leadId || val.phone || val.email || val.ctwaClid), {
    message: 'leadId or at least one user identifier (phone, email, or ctwaClid) is required for Meta CAPI',
  });

export const updateAdCampaignDtoSchema = z
  .object({
    platform: z.enum(['meta', 'google']).optional(),
    status: z.enum(['ACTIVE', 'PAUSED']).optional(),
    dailyBudget: z.coerce.number().positive().max(1000000).optional(),
  })
  .strict()
  .refine((val) => val.status !== undefined || val.dailyBudget !== undefined, {
    message: 'status or dailyBudget is required',
  });

export const syncMetaAdsDtoSchema = z
  .object({
    startDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'startDate must be YYYY-MM-DD')
      .optional(),
    endDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'endDate must be YYYY-MM-DD')
      .optional(),
    datePreset: z
      .enum(['today', 'yesterday', 'last_7d', 'last_14d', 'last_30d', 'this_month', 'last_month', 'maximum'])
      .optional(),
    background: z.boolean().optional(),
  })
  .strict();

export const metaAdsAnalyticsQuerySchema = z.object({
  startDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'startDate must be YYYY-MM-DD')
    .optional(),
  endDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'endDate must be YYYY-MM-DD')
    .optional(),
  campaignId: z.string().trim().min(1).max(128).optional(),
  refresh: z.enum(['true', 'false']).optional(),
});

export const metaOAuthPagesDtoSchema = z
  .object({
    code: z.string().trim().min(6).max(4096).optional(),
    accessToken: z.string().trim().min(10).max(4096).optional(),
    redirectUri: z.string().trim().url().optional(),
  })
  .strict()
  .refine((val) => Boolean(val.code || val.accessToken), {
    message: 'Either OAuth code or accessToken is required',
  });

export const metaConnectPageDtoSchema = z
  .object({
    userAccessToken: z.string().trim().min(10).max(4096),
    pageId: z.string().trim().min(2).max(128),
  })
  .strict();

export const createExternalIntegrationDtoSchema = z
  .object({
    softwareName: z.string().trim().min(2).max(128),
    category: z.string().trim().min(2).max(64),
    apiEndpoint: z.string().trim().url().max(255),
    authType: z.string().trim().min(2).max(32),
    apiKey: z.string().trim().min(4).max(512).optional(),
    enabled: z.boolean().default(true),
    mappings: z.record(z.string(), z.unknown()).nullable().optional(),
    syncPreferences: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .strict();

export const createInstagramRuleDtoSchema = z
  .object({
    keyword: z.string().trim().min(1).max(128),
    publicReply: z.string().trim().max(1000).nullable().optional(),
    privateReply: z.string().trim().min(1).max(1000),
    /** Which Instagram event fires the rule: a post comment, a direct message, or both. */
    trigger: z.enum(['comment', 'dm', 'both']).default('comment'),
    enabled: z.boolean().default(true),
  })
  .strict();

export const updateExternalIntegrationDtoSchema = createExternalIntegrationDtoSchema
  .partial()
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided to update external integration',
  });

export const updateInstagramRuleDtoSchema = createInstagramRuleDtoSchema
  .partial()
  // Without these, the create defaults leak into updates: disabling a DM rule reset it to comment-only.
  .extend({
    trigger: z.enum(['comment', 'dm', 'both']).optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided to update Instagram rule',
  });

export const assignIntegrationLicenseDtoSchema = z
  .object({
    customerId: z.string().uuid(),
    softwareName: z.string().trim().min(2).max(128).default('External Software'),
    status: z.enum(['Active', 'Inactive']).default('Active'),
    notes: z.string().trim().max(255).nullable().optional(),
  })
  .strict();

export const listExternalMembershipsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(128).optional(),
  status: z.enum(['ACTIVE', 'EXPIRED', 'CANCELLED', 'PENDING']).optional(),
  contactId: z.string().uuid().optional(),
  customerId: z.string().uuid().optional(),
});

export interface IntegrationActorContext {
  userId: string;
  role: ActiveRole;
  tenantCustomerId: string | null;
}

export class IntegrationsService {
  private readonly metaClient: MetaGraphClient;
  private readonly googleAdsClient: GoogleAdsClient;
  private readonly adsSyncInFlight = new Set<string>();
  private readonly capiSentEvents = new Set<string>();

  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly automationsService?: AutomationsService,
    googleAdsClient?: GoogleAdsClient
  ) {
    this.metaClient = new MetaGraphClient(env, fetchImpl);
    this.googleAdsClient = googleAdsClient ?? new GoogleAdsClient(env, fetchImpl);
  }

  private requireCustomerId(actor: IntegrationActorContext): string {
    if (!actor.tenantCustomerId) {
      throw new BadRequestError('customerId is required');
    }
    return actor.tenantCustomerId;
  }

  private requireSuperAdmin(actor: IntegrationActorContext): void {
    if (actor.role !== ACTIVE_ROLES.SUPER_ADMIN) {
      throw new ForbiddenError('Only Super Admin can manage integration licenses');
    }
  }

  // --- External Memberships (Read-Only Workspace Scoped) ---
  async listExternalMemberships(
    query: z.infer<typeof listExternalMembershipsQuerySchema>,
    actor: IntegrationActorContext
  ) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    const skip = (query.page - 1) * query.limit;

    const where: Prisma.ContactMembershipWhereInput = {
      customerId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.contactId ? { contactId: query.contactId } : {}),
      ...(query.search
        ? {
            OR: [
              { planName: { contains: query.search, mode: 'insensitive' } },
              { externalId: { contains: query.search, mode: 'insensitive' } },
              { contact: { name: { contains: query.search, mode: 'insensitive' } } },
              { contact: { phone: { contains: query.search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      prisma.contactMembership.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { updatedAt: 'desc' },
        include: {
          contact: {
            select: {
              id: true,
              name: true,
              phone: true,
              email: true,
              externalId: true,
            },
          },
        },
      }),
      prisma.contactMembership.count({ where }),
    ]);

    return {
      items,
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  // --- Super Admin Integration License Management ---
  async listIntegrationLicenses(
    actor: IntegrationActorContext,
    filters: { customerId?: string; status?: 'Active' | 'Inactive' | 'Revoked' } = {}
  ) {
    this.requireSuperAdmin(actor);
    const prisma = this.getPrisma();
    return prisma.integrationLicense.findMany({
      where: {
        ...(filters.customerId ? { customerId: filters.customerId } : {}),
        ...(filters.status ? { status: filters.status } : {}),
      },
      include: {
        customer: {
          select: {
            id: true,
            companyName: true,
            workspaceCode: true,
            status: true,
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });
  }

  async getIntegrationLicense(customerId: string, actor: IntegrationActorContext) {
    if (actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId !== customerId) {
      throw new ForbiddenError('Cross-tenant integration license access denied');
    }
    const prisma = this.getPrisma();
    const license = await prisma.integrationLicense.findUnique({
      where: { customerId },
      include: {
        customer: {
          select: {
            id: true,
            companyName: true,
            workspaceCode: true,
            status: true,
          },
        },
      },
    });
    if (!license) {
      return {
        customerId,
        assigned: false,
        status: null,
        isUsable: false,
      };
    }
    return {
      ...license,
      assigned: true,
      isUsable:
        license.status === 'Active' &&
        license.customer?.status === 'Active',
    };
  }

  async assignIntegrationLicense(
    dto: z.infer<typeof assignIntegrationLicenseDtoSchema>,
    actor: IntegrationActorContext
  ) {
    this.requireSuperAdmin(actor);
    const prisma = this.getPrisma();
    const customer = await prisma.customer.findFirst({
      where: { id: dto.customerId, deletedAt: null },
      select: { id: true },
    });
    if (!customer) {
      throw new NotFoundError('Target workspace not found');
    }

    const existing = await prisma.integrationLicense.findUnique({
      where: { customerId: dto.customerId },
      select: { id: true, status: true },
    });
    if (existing?.status === 'Revoked') {
      throw new BadRequestError(
        'Revoked integration license cannot be modified through ordinary editing. Use the explicit Activate action if reactivation is intended.'
      );
    }

    const now = new Date();
    return prisma.integrationLicense.upsert({
      where: { customerId: dto.customerId },
      update: {
        softwareName: dto.softwareName,
        status: dto.status,
        notes: dto.notes ?? null,
        assignedByUserId: actor.userId,
        ...(dto.status === 'Active' ? { activatedAt: now, revokedAt: null } : { deactivatedAt: now }),
      },
      create: {
        customerId: dto.customerId,
        softwareName: dto.softwareName,
        status: dto.status,
        notes: dto.notes ?? null,
        assignedByUserId: actor.userId,
        ...(dto.status === 'Active' ? { activatedAt: now } : { deactivatedAt: now }),
      },
      include: {
        customer: {
          select: {
            id: true,
            companyName: true,
            workspaceCode: true,
            status: true,
          },
        },
      },
    });
  }

  async updateIntegrationLicenseStatus(
    customerId: string,
    status: 'Active' | 'Inactive' | 'Revoked',
    actor: IntegrationActorContext
  ) {
    this.requireSuperAdmin(actor);
    const prisma = this.getPrisma();
    const existing = await prisma.integrationLicense.findUnique({
      where: { customerId },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundError('Integration license not found for this workspace');
    }

    const now = new Date();
    return prisma.integrationLicense.update({
      where: { customerId },
      data: {
        status,
        ...(status === 'Active'
          ? { activatedAt: now, revokedAt: null }
          : status === 'Inactive'
            ? { deactivatedAt: now }
            : { revokedAt: now }),
      },
      include: {
        customer: {
          select: {
            id: true,
            companyName: true,
            workspaceCode: true,
            status: true,
          },
        },
      },
    });
  }

  // --- Lead Sources ---
  private decryptSourceCredentials(credentialsEncrypted: unknown): Record<string, string> {
    if (!credentialsEncrypted || typeof credentialsEncrypted !== 'object') return {};
    const cipher = (credentialsEncrypted as { encrypted?: unknown }).encrypted;
    if (typeof cipher !== 'string' || !cipher) return {};
    try {
      const parsed = JSON.parse(decryptSecret(cipher, this.env));
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  async listLeadSources(actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    const rows = await prisma.leadSource.findMany({
      where: { customerId },
      select: {
        id: true,
        customerId: true,
        sourceKey: true,
        name: true,
        connected: true,
        enabled: true,
        externalAccountId: true,
        tokenExpiresAt: true,
        metadata: true,
        receivedCount: true,
        lastSyncAt: true,
        lastTestStatus: true,
        credentialsEncrypted: true,
        fieldMapping: true,
        updatedAt: true,
      },
      orderBy: { name: 'asc' },
    });

    return rows.map(({ credentialsEncrypted, ...rest }) => ({
      ...rest,
      hasCredentials: Boolean(credentialsEncrypted),
    }));
  }

  async upsertLeadSource(
    sourceKey: string,
    dto: z.infer<typeof upsertLeadSourceDtoSchema>,
    actor: IntegrationActorContext
  ) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    const encryptedCreds = dto.credentials
      ? ({ encrypted: encryptSecret(JSON.stringify(dto.credentials), this.env) } as Prisma.InputJsonValue)
      : undefined;

    return prisma.leadSource.upsert({
      where: { customerId_sourceKey: { customerId, sourceKey } },
      update: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.connected !== undefined ? { connected: dto.connected } : {}),
        ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
        ...(encryptedCreds !== undefined ? { credentialsEncrypted: encryptedCreds } : {}),
        ...(dto.fieldMapping !== undefined
          ? { fieldMapping: dto.fieldMapping as Prisma.InputJsonValue }
          : {}),
        ...(dto.metadata !== undefined
          ? { metadata: dto.metadata as Prisma.InputJsonValue }
          : {}),
      },
      create: {
        customerId,
        sourceKey,
        name: dto.name ?? sourceKey,
        connected: dto.connected ?? false,
        enabled: dto.enabled ?? false,
        ...(encryptedCreds !== undefined ? { credentialsEncrypted: encryptedCreds } : {}),
        ...(dto.fieldMapping !== undefined
          ? { fieldMapping: dto.fieldMapping as Prisma.InputJsonValue }
          : {}),
        ...(dto.metadata !== undefined
          ? { metadata: dto.metadata as Prisma.InputJsonValue }
          : {}),
      },
      select: {
        id: true,
        customerId: true,
        sourceKey: true,
        name: true,
        connected: true,
        enabled: true,
        externalAccountId: true,
        tokenExpiresAt: true,
        metadata: true,
        receivedCount: true,
        lastSyncAt: true,
        lastTestStatus: true,
        fieldMapping: true,
        updatedAt: true,
      },
    });
  }

  // --- Meta Ads & Google Ads ---
  private normalizeCampaignsSnapshot(snapshot: unknown): Array<Record<string, unknown>> {
    if (!Array.isArray(snapshot)) return [];
    return snapshot.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
  }

  private async computeAdsAttribution(
    customerId: string,
    campaigns: Array<Record<string, unknown>>,
    filters?: { startDate?: Date; endDate?: Date; campaignId?: string }
  ) {
    const prisma = this.getPrisma();
    const campaignIds = campaigns
      .map((c) => (typeof c.id === 'string' ? c.id : null))
      .filter((id): id is string => Boolean(id));

    const adSources = ['Meta Ads', 'Google Ads', 'meta_ads', 'google_ads', 'Meta', 'Google'];
    const createdAtFilter =
      filters?.startDate || filters?.endDate
        ? {
            createdAt: {
              ...(filters.startDate ? { gte: filters.startDate } : {}),
              ...(filters.endDate ? { lte: filters.endDate } : {}),
            },
          }
        : {};

    const leads = await prisma.lead.findMany({
      where: {
        customerId,
        deletedAt: null,
        ...createdAtFilter,
        ...(filters?.campaignId
          ? { externalCampaignId: filters.campaignId }
          : {
              OR: [
                { source: { in: adSources } },
                ...(campaignIds.length > 0 ? [{ externalCampaignId: { in: campaignIds } }] : []),
              ],
            }),
      },
      select: {
        id: true,
        source: true,
        phone: true,
        phoneNormalized: true,
        externalCampaignId: true,
        externalCampaignName: true,
      },
    });

    const leadIds = leads.map((l) => l.id);
    const leadPhones = Array.from(
      new Set(
        leads
          .flatMap((l) => [l.phoneNormalized, l.phone])
          .filter((p): p is string => typeof p === 'string' && p.length > 0)
      )
    );

    const [repliedConversations, bookedAppointments] = await Promise.all([
      leadIds.length > 0
        ? prisma.conversation.findMany({
            where: {
              customerId,
              leadId: { in: leadIds },
              lastInboundAt: { not: null },
            },
            select: { leadId: true },
          })
        : Promise.resolve([]),
      leadPhones.length > 0
        ? prisma.appointment.findMany({
            where: {
              customerId,
              phone: { in: leadPhones },
              status: { not: 'Cancelled' },
            },
            select: { phone: true },
          })
        : Promise.resolve([]),
    ]);

    const repliedLeadIds = new Set(
      repliedConversations.map((c) => c.leadId).filter((id): id is string => Boolean(id))
    );
    const bookedPhones = new Set(bookedAppointments.map((a) => a.phone));

    const byCampaign: Record<string, { leadsCount: number; repliedCount: number; bookedCount: number }> = {};
    let bookedLeadsCount = 0;

    for (const lead of leads) {
      const isReplied = repliedLeadIds.has(lead.id);
      const isBooked =
        bookedPhones.has(lead.phone) ||
        (lead.phoneNormalized ? bookedPhones.has(lead.phoneNormalized) : false);
      if (isBooked) bookedLeadsCount += 1;

      if (lead.externalCampaignId) {
        const entry = byCampaign[lead.externalCampaignId] ?? {
          leadsCount: 0,
          repliedCount: 0,
          bookedCount: 0,
        };
        entry.leadsCount += 1;
        if (isReplied) entry.repliedCount += 1;
        if (isBooked) entry.bookedCount += 1;
        byCampaign[lead.externalCampaignId] = entry;
      }
    }

    const totalLeads = leads.length;
    const repliedLeads = repliedLeadIds.size;
    const conversionRate = totalLeads > 0 ? Number(((bookedLeadsCount / totalLeads) * 100).toFixed(2)) : 0;

    return {
      totalLeads,
      repliedLeads,
      bookedAppointments: bookedLeadsCount,
      conversionRate,
      byCampaign,
    };
  }

  async getMetaAds(actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    const [ws, leadSources] = await Promise.all([
      prisma.metaAdsWorkspace.findUnique({ where: { customerId } }),
      prisma.leadSource.findMany({
        where: { customerId, sourceKey: { in: ['meta_ads', 'google_ads'] } },
        select: {
          sourceKey: true,
          connected: true,
          externalAccountId: true,
          tokenExpiresAt: true,
          lastSyncAt: true,
          lastTestStatus: true,
          metadata: true,
        },
      }),
    ]);

    const metaSource = leadSources.find((s) => s.sourceKey === 'meta_ads');
    const googleSource = leadSources.find((s) => s.sourceKey === 'google_ads');
    const campaigns = this.normalizeCampaignsSnapshot(ws?.campaignsSnapshot);
    const attribution = await this.computeAdsAttribution(customerId, campaigns);

    const connections = {
      meta: {
        connected: Boolean(metaSource?.connected || ws?.connected),
        adAccountId: metaSource?.externalAccountId ?? ws?.adAccountId ?? null,
        tokenExpiresAt: metaSource?.tokenExpiresAt ?? null,
        lastSyncAt: metaSource?.lastSyncAt ?? null,
        status: metaSource?.lastTestStatus ?? null,
      },
      google: {
        connected: Boolean(googleSource?.connected),
        customerAccountId: googleSource?.externalAccountId ?? null,
        tokenExpiresAt: googleSource?.tokenExpiresAt ?? null,
        lastSyncAt: googleSource?.lastSyncAt ?? null,
        status: googleSource?.lastTestStatus ?? null,
      },
    };

    if (!ws) {
      return {
        customerId,
        connected: Boolean(metaSource?.connected || googleSource?.connected),
        adAccountId: metaSource?.externalAccountId ?? null,
        pageName: null,
        dailySpendCap: null,
        conversionFeedback: false,
        campaigns,
        connections,
        attribution,
      };
    }
    return {
      ...ws,
      connected: Boolean(ws.connected || metaSource?.connected || googleSource?.connected),
      dailySpendCap: ws.dailySpendCap !== null ? Number(ws.dailySpendCap) : null,
      campaigns,
      connections,
      attribution,
    };
  }

  async connectMetaAdsAccount(
    dto: z.infer<typeof connectMetaAdsDtoSchema>,
    actor: IntegrationActorContext
  ) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);

    let accessToken = dto.accessToken ?? '';
    let expiresInSeconds: number | undefined;

    if (dto.code) {
      const exchanged = await this.metaClient.exchangeOAuthCode({
        code: dto.code,
        redirectUri: dto.redirectUri || this.env.META_OAUTH_REDIRECT_URI,
      });
      accessToken = exchanged.access_token;
      expiresInSeconds = exchanged.expires_in;
    }

    // Attempt to upgrade to long-lived token when Meta App credentials are configured
    try {
      const longLived = await this.metaClient.exchangeLongLivedToken({ accessToken });
      accessToken = longLived.access_token;
      expiresInSeconds = longLived.expires_in ?? expiresInSeconds;
    } catch {
      // Keep original token if already long-lived or app secret not configured for exchange
    }

    const adAccounts = await this.metaClient.getAdAccounts({ accessToken });
    const selectedAccount = dto.adAccountId
      ? adAccounts.find((a) => a.id === dto.adAccountId || a.account_id === dto.adAccountId) ?? adAccounts[0]
      : adAccounts[0];
    if (!selectedAccount) {
      throw new BadRequestError('No Meta Ad Accounts found for this token');
    }

    if (
      typeof (prisma as unknown as { metaAdsWorkspace?: { findFirst?: unknown } }).metaAdsWorkspace
        ?.findFirst === 'function'
    ) {
      const conflictingWorkspace = await prisma.metaAdsWorkspace.findFirst({
        where: {
          adAccountId: selectedAccount.id,
          connected: true,
          customerId: { not: customerId },
        },
        select: { customerId: true },
      });
      if (conflictingWorkspace) {
        throw new ConflictError('This Meta Ad Account is already connected to another workspace');
      }
    }

    const existingSource = await prisma.leadSource.findUnique({
      where: { customerId_sourceKey: { customerId, sourceKey: 'meta_ads' } },
      select: { credentialsEncrypted: true, metadata: true, externalAccountId: true },
    });
    const prevCreds = this.decryptSourceCredentials(existingSource?.credentialsEncrypted);
    const prevMeta =
      existingSource?.metadata && typeof existingSource.metadata === 'object'
        ? (existingSource.metadata as Record<string, unknown>)
        : {};

    const tokenExpiresAt = expiresInSeconds
      ? new Date(Date.now() + expiresInSeconds * 1000)
      : new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);

    const encrypted = encryptSecret(
      JSON.stringify({
        ...prevCreds,
        accessToken: prevCreds.pageAccessToken || accessToken,
        marketingAccessToken: accessToken,
      }),
      this.env
    );

    const mergedMeta = {
      ...prevMeta,
      adAccountId: selectedAccount.id,
      accountName: selectedAccount.name,
      currency: selectedAccount.currency,
      accountStatus: selectedAccount.account_status,
      ...(dto.pixelId ? { pixelId: dto.pixelId } : {}),
    };

    await prisma.leadSource.upsert({
      where: { customerId_sourceKey: { customerId, sourceKey: 'meta_ads' } },
      update: {
        name: 'Meta Ads',
        connected: true,
        enabled: true,
        externalAccountId: existingSource?.externalAccountId || selectedAccount.id,
        tokenExpiresAt,
        lastTestStatus: 'Connected',
        credentialsEncrypted: { encrypted } as Prisma.InputJsonValue,
        metadata: mergedMeta as Prisma.InputJsonValue,
      },
      create: {
        customerId,
        sourceKey: 'meta_ads',
        name: 'Meta Ads',
        connected: true,
        enabled: true,
        externalAccountId: selectedAccount.id,
        tokenExpiresAt,
        lastTestStatus: 'Connected',
        credentialsEncrypted: { encrypted } as Prisma.InputJsonValue,
        metadata: mergedMeta as Prisma.InputJsonValue,
      },
    });

    await prisma.metaAdsWorkspace.upsert({
      where: { customerId },
      update: {
        connected: true,
        adAccountId: selectedAccount.id,
        pageName: selectedAccount.name,
      },
      create: {
        customerId,
        connected: true,
        adAccountId: selectedAccount.id,
        pageName: selectedAccount.name,
      },
    });

    return this.getMetaAds(actor);
  }

  private getGoogleAdsConfig() {
    const clientId = this.env.GOOGLE_CLIENT_ID;
    const clientSecret = this.env.GOOGLE_CLIENT_SECRET;
    const redirectUri = this.env.GOOGLE_ADS_REDIRECT_URI || this.env.GOOGLE_REDIRECT_URI;
    const developerToken = this.env.GOOGLE_ADS_DEVELOPER_TOKEN;
    return { clientId, clientSecret, redirectUri, developerToken };
  }

  async getGoogleAdsOAuthUrl(actor: IntegrationActorContext) {
    const customerId = this.requireCustomerId(actor);
    const { clientId, redirectUri } = this.getGoogleAdsConfig();
    if (!clientId || !redirectUri) {
      throw new BadRequestError('Google Ads OAuth client ID and redirect URI are not configured');
    }
    const state = this.signGoogleOAuthState({ customerId, userId: actor.userId });
    return { url: this.googleAdsClient.buildOAuthUrl({ clientId, redirectUri, state }) };
  }

  async getFacebookPageOAuthUrl(actor: IntegrationActorContext) {
    const customerId = this.requireCustomerId(actor);
    const appId = this.env.META_APP_ID;
    const redirectUri = this.env.META_OAUTH_REDIRECT_URI;
    if (!appId || !redirectUri) {
      throw new BadRequestError('META_APP_ID and META_OAUTH_REDIRECT_URI are not configured');
    }
    const state = this.signGoogleOAuthState({ customerId, userId: actor.userId });
    const query = new URLSearchParams({
      client_id: appId,
      redirect_uri: redirectUri,
      state,
      scope: 'pages_show_list,pages_read_engagement,leads_retrieval,pages_manage_ads,pages_manage_metadata,business_management',
      response_type: 'code',
    });
    return { url: `https://www.facebook.com/${this.env.META_GRAPH_API_VERSION || DEFAULT_META_GRAPH_API_VERSION}/dialog/oauth?${query.toString()}` };
  }

  async getMetaAdsMarketingOAuthUrl(actor: IntegrationActorContext) {
    const customerId = this.requireCustomerId(actor);
    const appId = this.env.META_APP_ID;
    const redirectUri = this.env.META_OAUTH_REDIRECT_URI;
    if (!appId || !redirectUri) {
      throw new BadRequestError('META_APP_ID and META_OAUTH_REDIRECT_URI are not configured');
    }
    const state = this.signGoogleOAuthState({ customerId, userId: actor.userId });
    const query = new URLSearchParams({
      client_id: appId,
      redirect_uri: redirectUri,
      state,
      scope: 'ads_read,business_management',
      response_type: 'code',
    });
    return { url: `https://www.facebook.com/${this.env.META_GRAPH_API_VERSION || DEFAULT_META_GRAPH_API_VERSION}/dialog/oauth?${query.toString()}` };
  }

  async handleMetaAdsOAuthCallback(code: string, state: string) {
    const { customerId, userId } = this.verifyGoogleOAuthState(state);
    return this.connectMetaAdsAccount(
      { code, redirectUri: this.env.META_OAUTH_REDIRECT_URI },
      { userId, role: 'CUSTOMER_ADMIN', tenantCustomerId: customerId }
    );
  }

  async handleGoogleAdsOAuthCallback(code: string, state: string) {
    const prisma = this.getPrisma();
    const { customerId, userId } = this.verifyGoogleOAuthState(state);
    const { clientId, clientSecret, redirectUri, developerToken } = this.getGoogleAdsConfig();
    if (!clientId || !clientSecret || !redirectUri) {
      throw new BadRequestError('Google Ads OAuth credentials are not configured');
    }
    const tokens = await this.googleAdsClient.exchangeOAuthCode({
      code,
      clientId,
      clientSecret,
      redirectUri,
    });
    const accessibleCustomers = developerToken
      ? await this.googleAdsClient.listAccessibleCustomers({
          accessToken: tokens.access_token,
          developerToken,
        })
      : [];
    const primaryAccountId = accessibleCustomers[0] ?? null;

    const existing = await prisma.leadSource.findUnique({
      where: { customerId_sourceKey: { customerId, sourceKey: 'google_ads' } },
      select: { credentialsEncrypted: true },
    });
    const prevCreds = this.decryptSourceCredentials(existing?.credentialsEncrypted);
    const refreshToken = tokens.refresh_token || prevCreds.refreshToken;
    const encrypted = encryptSecret(
      JSON.stringify({
        accessToken: tokens.access_token,
        ...(refreshToken ? { refreshToken } : {}),
      }),
      this.env
    );
    const tokenExpiresAt = tokens.expires_in
      ? new Date(Date.now() + tokens.expires_in * 1000)
      : new Date(Date.now() + 3600 * 1000);

    await prisma.leadSource.upsert({
      where: { customerId_sourceKey: { customerId, sourceKey: 'google_ads' } },
      update: {
        name: 'Google Ads',
        connected: true,
        enabled: true,
        externalAccountId: primaryAccountId,
        tokenExpiresAt,
        lastTestStatus: 'Connected',
        credentialsEncrypted: { encrypted } as Prisma.InputJsonValue,
        metadata: {
          accessibleCustomers,
        } as Prisma.InputJsonValue,
      },
      create: {
        customerId,
        sourceKey: 'google_ads',
        name: 'Google Ads',
        connected: true,
        enabled: true,
        externalAccountId: primaryAccountId,
        tokenExpiresAt,
        lastTestStatus: 'Connected',
        credentialsEncrypted: { encrypted } as Prisma.InputJsonValue,
        metadata: {
          accessibleCustomers,
        } as Prisma.InputJsonValue,
      },
    });

    await prisma.metaAdsWorkspace.upsert({
      where: { customerId },
      update: { connected: true },
      create: { customerId, connected: true },
    });

    return this.getMetaAds({ userId, role: 'CUSTOMER_ADMIN', tenantCustomerId: customerId });
  }

  private async resolveValidGoogleAdsToken(
    customerId: string,
    source: {
      credentialsEncrypted: unknown;
      tokenExpiresAt: Date | null;
      externalAccountId: string | null;
    }
  ): Promise<string> {
    const creds = this.decryptSourceCredentials(source.credentialsEncrypted);
    const accessToken = creds.accessToken || '';
    const refreshToken = creds.refreshToken || '';
    const isExpired =
      !source.tokenExpiresAt || source.tokenExpiresAt.getTime() <= Date.now() + 60_000;

    if (!isExpired && accessToken) {
      return accessToken;
    }
    if (!refreshToken) {
      throw new UnauthorizedError('Google Ads token expired and no refresh token is stored. Please reconnect Google Ads.');
    }

    const { clientId, clientSecret } = this.getGoogleAdsConfig();
    if (!clientId || !clientSecret) {
      throw new BadRequestError('Google Ads OAuth client credentials are not configured');
    }

    const refreshed = await this.googleAdsClient.refreshAccessToken({
      refreshToken,
      clientId,
      clientSecret,
    });
    const nextTokenExpiresAt = refreshed.expires_in
      ? new Date(Date.now() + refreshed.expires_in * 1000)
      : new Date(Date.now() + 3600 * 1000);
    const encrypted = encryptSecret(
      JSON.stringify({
        accessToken: refreshed.access_token,
        refreshToken,
      }),
      this.env
    );

    await this.getPrisma().leadSource.update({
      where: { customerId_sourceKey: { customerId, sourceKey: 'google_ads' } },
      data: {
        credentialsEncrypted: { encrypted } as Prisma.InputJsonValue,
        tokenExpiresAt: nextTokenExpiresAt,
        lastTestStatus: 'Connected',
      },
    });

    return refreshed.access_token;
  }

  private resolveMetaAdAccountAndToken(
    ws: { adAccountId?: string | null } | null,
    metaSource: {
      externalAccountId?: string | null;
      metadata?: unknown;
      credentialsEncrypted?: unknown;
    } | null
  ): { adAccountId: string | null; accessToken: string } {
    const metaMetadata =
      metaSource?.metadata && typeof metaSource.metadata === 'object'
        ? (metaSource.metadata as Record<string, unknown>)
        : {};
    const adAccountId =
      ws?.adAccountId ||
      (typeof metaMetadata.adAccountId === 'string' && metaMetadata.adAccountId.trim().length > 0
        ? metaMetadata.adAccountId.trim()
        : null) ||
      metaSource?.externalAccountId ||
      null;
    const creds = this.decryptSourceCredentials(metaSource?.credentialsEncrypted);
    const accessToken = String(creds.marketingAccessToken || creds.accessToken || '').trim();
    return { adAccountId, accessToken };
  }

  private classifyMetaSyncErrorStatus(err: unknown): string {
    if (err instanceof UnauthorizedError) {
      return 'Token Expired';
    }
    if (err instanceof MetaGraphError) {
      if (err.statusCode === 401 || err.metaCode === 190) {
        return 'Token Expired';
      }
      if (err.statusCode === 403 || [10, 200, 294].includes(err.metaCode ?? -1)) {
        return 'Permission Denied';
      }
    }
    return 'Sync Error';
  }

  async syncAdsCampaigns(
    actor: IntegrationActorContext,
    options?: z.infer<typeof syncMetaAdsDtoSchema>
  ) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);

    if (options?.startDate && options?.endDate && options.startDate > options.endDate) {
      throw new BadRequestError('startDate must not be after endDate');
    }

    if (this.adsSyncInFlight.has(customerId)) {
      throw new ConflictError('An ads campaign sync is already in progress for this workspace');
    }

    this.adsSyncInFlight.add(customerId);
    try {
      const [ws, leadSources] = await Promise.all([
        prisma.metaAdsWorkspace.findUnique({ where: { customerId } }),
        prisma.leadSource.findMany({
          where: { customerId, sourceKey: { in: ['meta_ads', 'google_ads'] } },
        }),
      ]);

      const metaSource = leadSources.find((s) => s.sourceKey === 'meta_ads');
      const googleSource = leadSources.find((s) => s.sourceKey === 'google_ads');

      if (!metaSource?.connected && !googleSource?.connected) {
        throw new BadRequestError('Connect a Meta Ads or Google Ads account before syncing campaigns');
      }

      const syncedCampaigns: Array<Record<string, unknown>> = [];
      const errors: Array<{ platform: 'meta' | 'google'; message: string }> = [];

      const { adAccountId: metaAdAccountId, accessToken: metaAccessToken } =
        this.resolveMetaAdAccountAndToken(ws, metaSource ?? null);

      if (metaSource?.connected && metaAdAccountId) {
        try {
          if (metaSource.tokenExpiresAt && metaSource.tokenExpiresAt.getTime() <= Date.now()) {
            throw new UnauthorizedError('Meta Ads token has expired. Please reconnect Meta Ads.');
          }
          if (!metaAccessToken) {
            throw new UnauthorizedError('Meta Ads access token is missing. Please reconnect Meta Ads.');
          }

          const metaCampaigns = await this.metaClient.getAdCampaignsWithInsights({
            adAccountId: metaAdAccountId,
            accessToken: metaAccessToken,
            ...(options?.startDate && options?.endDate
              ? { since: options.startDate, until: options.endDate }
              : { datePreset: options?.datePreset || 'last_30d' }),
          });
          for (const c of metaCampaigns) {
            const insight = c.insights?.data?.[0];
            const impressions = Number(insight?.impressions ?? 0);
            const clicks = Number(insight?.clicks ?? 0);
            const spend = Number(insight?.spend ?? 0);
            const metaLeads = extractMetaLeadCount(insight?.actions);
            const dailyBudget = c.daily_budget ? Number((Number(c.daily_budget) / 100).toFixed(2)) : 0;
            const cpl = metaLeads > 0 ? Number((spend / metaLeads).toFixed(2)) : 0;
            syncedCampaigns.push({
              id: c.id,
              platform: 'meta',
              name: c.name,
              objective: 'LEAD_GENERATION',
              status: (c.effective_status || c.status) === 'ACTIVE' ? 'ACTIVE' : 'PAUSED',
              dailyBudget,
              impressions,
              clicks,
              spend,
              metaLeads,
              leadsCount: metaLeads,
              ctr: impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(2)) : 0,
              cpl,
              ...(insight?.date_start ? { dateStart: insight.date_start } : {}),
              ...(insight?.date_stop ? { dateStop: insight.date_stop } : {}),
              syncedAt: new Date().toISOString(),
            });
          }

          await prisma.leadSource.update({
            where: { customerId_sourceKey: { customerId, sourceKey: 'meta_ads' } },
            data: { lastSyncAt: new Date(), lastTestStatus: 'Synced' },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Meta Ads sync failed';
          errors.push({ platform: 'meta', message });
          await prisma.leadSource.update({
            where: { customerId_sourceKey: { customerId, sourceKey: 'meta_ads' } },
            data: { lastTestStatus: this.classifyMetaSyncErrorStatus(err) },
          });
        }
      }

      if (googleSource?.connected && googleSource.externalAccountId) {
        try {
          const { developerToken } = this.getGoogleAdsConfig();
          if (!developerToken) {
            throw new BadRequestError('GOOGLE_ADS_DEVELOPER_TOKEN is not configured');
          }
          const accessToken = await this.resolveValidGoogleAdsToken(customerId, googleSource);
          const googleCampaigns = await this.googleAdsClient.searchCampaignMetrics({
            googleCustomerId: googleSource.externalAccountId,
            accessToken,
            developerToken,
          });
          for (const c of googleCampaigns) {
            syncedCampaigns.push({
              id: c.id,
              platform: 'google',
              name: c.name,
              objective: 'SEARCH',
              status: c.status === 'Active' || c.status === 'ENABLED' || c.status === 'ACTIVE' ? 'ACTIVE' : 'PAUSED',
              dailyBudget: c.dailyBudget,
              ...(c.budgetResourceName ? { budgetResourceName: c.budgetResourceName } : {}),
              impressions: c.impressions,
              clicks: c.clicks,
              spend: c.spent,
              leadsCount: 0,
              ctr: c.impressions > 0 ? Number(((c.clicks / c.impressions) * 100).toFixed(2)) : 0,
              cpl: 0,
              syncedAt: new Date().toISOString(),
            });
          }

          await prisma.leadSource.update({
            where: { customerId_sourceKey: { customerId, sourceKey: 'google_ads' } },
            data: { lastSyncAt: new Date(), lastTestStatus: 'Synced' },
          });
        } catch (err) {
          const message =
            err instanceof GoogleAdsError || err instanceof Error
              ? err.message
              : 'Google Ads sync failed';
          errors.push({ platform: 'google', message });
          await prisma.leadSource.update({
            where: { customerId_sourceKey: { customerId, sourceKey: 'google_ads' } },
            data: { lastTestStatus: 'Sync Error' },
          });
        }
      }

      // Preserve campaigns from platforms that failed this sync run while replacing succeeded ones
      const failedPlatforms = new Set(errors.map((e) => e.platform));
      const existingCampaigns = this.normalizeCampaignsSnapshot(ws?.campaignsSnapshot).filter((c) => {
        const plat = c.platform === 'google' ? 'google' : 'meta';
        return failedPlatforms.has(plat);
      });
      const mergedCampaigns = [...syncedCampaigns, ...existingCampaigns];

      await prisma.metaAdsWorkspace.upsert({
        where: { customerId },
        update: {
          connected: true,
          campaignsSnapshot: mergedCampaigns as Prisma.InputJsonValue,
        },
        create: {
          customerId,
          connected: true,
          campaignsSnapshot: mergedCampaigns as Prisma.InputJsonValue,
        },
      });

      const workspace = await this.getMetaAds(actor);
      return {
        ...workspace,
        syncErrors: errors,
      };
    } finally {
      this.adsSyncInFlight.delete(customerId);
    }
  }

  async getMetaAdsAnalytics(
    actor: IntegrationActorContext,
    query: z.infer<typeof metaAdsAnalyticsQuerySchema> = {}
  ) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);

    if (query.startDate && query.endDate && query.startDate > query.endDate) {
      throw new BadRequestError('startDate must not be after endDate');
    }

    const startDate = query.startDate ? new Date(`${query.startDate}T00:00:00.000Z`) : undefined;
    const endDate = query.endDate ? new Date(`${query.endDate}T23:59:59.999Z`) : undefined;

    const [ws, metaSource] = await Promise.all([
      prisma.metaAdsWorkspace.findUnique({ where: { customerId } }),
      prisma.leadSource.findUnique({
        where: { customerId_sourceKey: { customerId, sourceKey: 'meta_ads' } },
        select: {
          connected: true,
          externalAccountId: true,
          tokenExpiresAt: true,
          lastSyncAt: true,
          lastTestStatus: true,
          metadata: true,
          credentialsEncrypted: true,
        },
      }),
    ]);

    let campaigns = this.normalizeCampaignsSnapshot(ws?.campaignsSnapshot);
    let metaInsightsSource: 'Meta Marketing API' | 'Synced Snapshot' = 'Synced Snapshot';
    let metaSyncWarning: string | null = null;

    if (query.refresh === 'true' && metaSource?.connected) {
      const { adAccountId, accessToken } = this.resolveMetaAdAccountAndToken(ws, metaSource);
      if (adAccountId && accessToken) {
        if (metaSource.tokenExpiresAt && metaSource.tokenExpiresAt.getTime() <= Date.now()) {
          metaSyncWarning = 'Meta Ads token has expired. Showing last synced snapshot.';
        } else {
          try {
            const insightRows = await this.metaClient.getAdCampaignInsights({
              adAccountId,
              accessToken,
              ...(query.startDate && query.endDate
                ? { since: query.startDate, until: query.endDate }
                : { datePreset: 'last_30d' }),
            });
            const byId = new Map<string, Record<string, unknown>>();
            for (const c of campaigns) {
              if (typeof c.id === 'string') byId.set(c.id, { ...c });
            }
            for (const row of insightRows) {
              if (!row.campaign_id) continue;
              const existing = byId.get(row.campaign_id) ?? {
                id: row.campaign_id,
                platform: 'meta',
                name: row.campaign_name || row.campaign_id,
                status: 'ACTIVE',
              };
              const impressions = Number(row.impressions ?? 0);
              const clicks = Number(row.clicks ?? 0);
              const spend = Number(row.spend ?? 0);
              const metaLeads = extractMetaLeadCount(row.actions);
              byId.set(row.campaign_id, {
                ...existing,
                name: row.campaign_name || existing.name,
                impressions,
                clicks,
                spend,
                metaLeads,
                leadsCount: metaLeads,
                ctr: impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(2)) : 0,
                cpl: metaLeads > 0 ? Number((spend / metaLeads).toFixed(2)) : 0,
                dateStart: row.date_start,
                dateStop: row.date_stop,
              });
            }
            campaigns = Array.from(byId.values());
            metaInsightsSource = 'Meta Marketing API';
          } catch (err) {
            metaSyncWarning = err instanceof Error ? err.message : 'Meta Insights refresh failed';
          }
        }
      }
    }

    if (query.campaignId) {
      campaigns = campaigns.filter((c) => String(c.id) === query.campaignId);
    }

    const attribution = await this.computeAdsAttribution(customerId, campaigns, {
      startDate,
      endDate,
      campaignId: query.campaignId,
    });

    let totalSpend = 0;
    let totalImpressions = 0;
    let totalClicks = 0;
    let totalMetaLeads = 0;

    const breakdown = campaigns.map((c) => {
      const id = String(c.id ?? '');
      const spend = Number(c.spend ?? 0);
      const impressions = Number(c.impressions ?? 0);
      const clicks = Number(c.clicks ?? 0);
      const metaLeads = Number(c.metaLeads ?? c.leadsCount ?? 0);
      const crmStats = attribution.byCampaign[id] ?? {
        leadsCount: 0,
        repliedCount: 0,
        bookedCount: 0,
      };
      const effectiveLeads = Math.max(metaLeads, crmStats.leadsCount);
      const cpl = effectiveLeads > 0 ? Number((spend / effectiveLeads).toFixed(2)) : 0;
      const ctr = impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(2)) : 0;
      const conversionRate =
        effectiveLeads > 0 ? Number(((crmStats.bookedCount / effectiveLeads) * 100).toFixed(2)) : 0;

      totalSpend += spend;
      totalImpressions += impressions;
      totalClicks += clicks;
      totalMetaLeads += metaLeads;

      return {
        id,
        name: String(c.name ?? id),
        platform: String(c.platform ?? 'meta'),
        status: String(c.status ?? 'PAUSED'),
        meta: {
          spend: Number(spend.toFixed(2)),
          impressions,
          clicks,
          ctr,
          leads: metaLeads,
          ...(c.dateStart ? { dateStart: String(c.dateStart) } : {}),
          ...(c.dateStop ? { dateStop: String(c.dateStop) } : {}),
        },
        crm: {
          leads: crmStats.leadsCount,
          replies: crmStats.repliedCount,
          bookings: crmStats.bookedCount,
          conversionRate,
        },
        cpl,
      };
    });

    const totalLeads = Math.max(totalMetaLeads, attribution.totalLeads);
    const totalCtr =
      totalImpressions > 0 ? Number(((totalClicks / totalImpressions) * 100).toFixed(2)) : 0;
    const totalCpl = totalLeads > 0 ? Number((totalSpend / totalLeads).toFixed(2)) : 0;
    const overallConversionRate =
      totalLeads > 0 ? Number(((attribution.bookedAppointments / totalLeads) * 100).toFixed(2)) : 0;

    return {
      customerId,
      connected: Boolean(metaSource?.connected || ws?.connected),
      adAccountId: ws?.adAccountId ?? metaSource?.externalAccountId ?? null,
      lastSyncAt: metaSource?.lastSyncAt ?? null,
      status: metaSource?.lastTestStatus ?? null,
      ...(metaSyncWarning ? { metaSyncWarning } : {}),
      dateRange: {
        startDate: query.startDate ?? null,
        endDate: query.endDate ?? null,
      },
      summary: {
        totalSpend: Number(totalSpend.toFixed(2)),
        totalImpressions,
        totalClicks,
        ctr: totalCtr,
        metaLeads: totalMetaLeads,
        crmLeads: attribution.totalLeads,
        totalLeads,
        cpl: totalCpl,
        replies: attribution.repliedLeads,
        bookings: attribution.bookedAppointments,
        conversionRate: overallConversionRate,
      },
      campaigns: breakdown,
      sources: {
        metaInsights: metaInsightsSource,
        crmMetrics: 'CRM Database (PostgreSQL)',
      },
    };
  }

  async runScheduledMetaAdsSync(): Promise<void> {
    const prisma = this.getPrisma();
    const workspaces = await prisma.metaAdsWorkspace.findMany({
      where: { connected: true },
      select: { customerId: true },
    });

    for (const ws of workspaces) {
      try {
        await this.syncAdsCampaigns({
          userId: 'system-scheduler',
          role: 'CUSTOMER_ADMIN',
          tenantCustomerId: ws.customerId,
        });
      } catch {
        // Individual tenant sync failures are recorded on LeadSource.lastTestStatus
      }
    }
  }

  async updateAdCampaign(
    campaignId: string,
    dto: z.infer<typeof updateAdCampaignDtoSchema>,
    actor: IntegrationActorContext
  ) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    const ws = await prisma.metaAdsWorkspace.findUnique({ where: { customerId } });
    const campaigns = this.normalizeCampaignsSnapshot(ws?.campaignsSnapshot);
    const targetIdx = campaigns.findIndex((c) => String(c.id) === campaignId);
    const targetCampaign = targetIdx >= 0 ? campaigns[targetIdx] : null;
    const platform =
      dto.platform ??
      (targetCampaign?.platform === 'google' ? 'google' : 'meta');

    if (platform === 'meta') {
      const metaSource = await prisma.leadSource.findUnique({
        where: { customerId_sourceKey: { customerId, sourceKey: 'meta_ads' } },
      });
      if (!metaSource?.connected) {
        throw new BadRequestError('Meta Ads account is not connected');
      }
      if (metaSource.tokenExpiresAt && metaSource.tokenExpiresAt.getTime() <= Date.now()) {
        throw new UnauthorizedError('Meta Ads token has expired. Please reconnect Meta Ads.');
      }
      const creds = this.decryptSourceCredentials(metaSource.credentialsEncrypted);
      if (!creds.accessToken) {
        throw new UnauthorizedError('Meta Ads access token is missing');
      }
      await this.metaClient.updateAdCampaign({
        campaignId,
        accessToken: creds.accessToken,
        ...(dto.status ? { status: dto.status } : {}),
        ...(dto.dailyBudget !== undefined ? { dailyBudgetCents: Math.round(dto.dailyBudget * 100) } : {}),
      });
    } else {
      const googleSource = await prisma.leadSource.findUnique({
        where: { customerId_sourceKey: { customerId, sourceKey: 'google_ads' } },
      });
      if (!googleSource?.connected || !googleSource.externalAccountId) {
        throw new BadRequestError('Google Ads account is not connected');
      }
      const { developerToken } = this.getGoogleAdsConfig();
      if (!developerToken) {
        throw new BadRequestError('GOOGLE_ADS_DEVELOPER_TOKEN is not configured');
      }
      const accessToken = await this.resolveValidGoogleAdsToken(customerId, googleSource);
      if (dto.status) {
        await this.googleAdsClient.updateCampaignStatus({
          googleCustomerId: googleSource.externalAccountId,
          campaignId,
          status: dto.status === 'ACTIVE' ? 'ENABLED' : 'PAUSED',
          accessToken,
          developerToken,
        });
      }
      if (dto.dailyBudget !== undefined) {
        const budgetResourceName =
          typeof targetCampaign?.budgetResourceName === 'string'
            ? targetCampaign.budgetResourceName
            : '';
        if (!budgetResourceName) {
          throw new BadRequestError(
            'Google Ads CampaignBudget resource name is missing. Sync campaigns first before updating budget.'
          );
        }
        await this.googleAdsClient.updateCampaignBudget({
          googleCustomerId: googleSource.externalAccountId,
          budgetResourceName,
          dailyBudgetAmount: dto.dailyBudget,
          accessToken,
          developerToken,
        });
      }
    }

    if (targetIdx >= 0) {
      campaigns[targetIdx] = {
        ...campaigns[targetIdx],
        ...(dto.status ? { status: dto.status } : {}),
        ...(dto.dailyBudget !== undefined ? { dailyBudget: dto.dailyBudget } : {}),
        updatedAt: new Date().toISOString(),
      };
      await prisma.metaAdsWorkspace.update({
        where: { customerId },
        data: { campaignsSnapshot: campaigns as Prisma.InputJsonValue },
      });
    }

    return this.getMetaAds(actor);
  }

  async sendMetaConversionEvent(
    dto: z.infer<typeof sendMetaConversionEventDtoSchema>,
    actor: IntegrationActorContext
  ) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    const dedupKey = `${customerId}:${dto.eventId}`;

    const dedupExternalId = `capi_${dto.eventId}`;

    if (this.capiSentEvents.has(dedupKey)) {
      return { deduplicated: true, eventId: dto.eventId, eventsReceived: 0 };
    }

    const receiptModel = (prisma as unknown as {
      inboundEventReceipt?: {
        findUnique?: (args: unknown) => Promise<{ id: string } | null>;
        create?: (args: unknown) => Promise<unknown>;
      };
    }).inboundEventReceipt;

    if (typeof receiptModel?.findUnique === 'function') {
      const existingReceipt = await receiptModel
        .findUnique({
          where: {
            customerId_externalEventId: {
              customerId,
              externalEventId: dedupExternalId,
            },
          },
          select: { id: true },
        })
        .catch(() => null);
      if (existingReceipt) {
        this.capiSentEvents.add(dedupKey);
        return { deduplicated: true, eventId: dto.eventId, eventsReceived: 0 };
      }
    }

    const [ws, metaSource, leadRow] = await Promise.all([
      prisma.metaAdsWorkspace.findUnique({ where: { customerId } }),
      prisma.leadSource.findUnique({
        where: { customerId_sourceKey: { customerId, sourceKey: 'meta_ads' } },
      }),
      dto.leadId && typeof prisma.lead?.findFirst === 'function'
        ? prisma.lead.findFirst({
            where: { id: dto.leadId, customerId, deletedAt: null },
            select: { phone: true, email: true, attributionMeta: true, externalAdId: true },
          })
        : Promise.resolve(null),
    ]);

    if (dto.leadId && !leadRow) {
      throw new NotFoundError('Lead not found in this workspace');
    }

    if (ws && !ws.conversionFeedback) {
      throw new BadRequestError('Meta Conversion Feedback is disabled for this workspace');
    }
    if (!metaSource?.connected) {
      throw new BadRequestError('Meta Ads account is not connected');
    }
    if (metaSource.tokenExpiresAt && metaSource.tokenExpiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedError('Meta Ads token has expired. Please reconnect Meta Ads.');
    }
    const creds = this.decryptSourceCredentials(metaSource.credentialsEncrypted);
    const capiToken = creds.marketingAccessToken || creds.accessToken;
    if (!capiToken) {
      throw new UnauthorizedError('Meta Ads access token is missing');
    }

    const leadAttr =
      leadRow?.attributionMeta && typeof leadRow.attributionMeta === 'object'
        ? (leadRow.attributionMeta as Record<string, unknown>)
        : {};
    const leadRawMeta =
      leadAttr.rawMeta && typeof leadAttr.rawMeta === 'object'
        ? (leadAttr.rawMeta as Record<string, unknown>)
        : {};
    const leadLatestMeta =
      leadAttr.latestMeta && typeof leadAttr.latestMeta === 'object'
        ? (leadAttr.latestMeta as Record<string, unknown>)
        : {};
    const resolvedPhone = dto.phone || leadRow?.phone || undefined;
    const resolvedEmail = dto.email || leadRow?.email || undefined;
    const resolvedCtwaClid =
      dto.ctwaClid ||
      (typeof leadAttr.ctwaClid === 'string'
        ? leadAttr.ctwaClid
        : typeof leadLatestMeta.ctwaClid === 'string'
        ? leadLatestMeta.ctwaClid
        : typeof leadRawMeta.ctwaClid === 'string'
        ? leadRawMeta.ctwaClid
        : undefined);

    if (!resolvedPhone && !resolvedEmail && !resolvedCtwaClid) {
      throw new BadRequestError(
        'Lead has no phone, email, or ctwaClid identifier for Meta CAPI'
      );
    }

    const metadata = (metaSource.metadata ?? {}) as Record<string, unknown>;
    const pixelId = dto.pixelId || (typeof metadata.pixelId === 'string' ? metadata.pixelId : '');
    if (!pixelId) {
      throw new BadRequestError('Meta Pixel / Dataset ID is required for Conversions API feedback');
    }

    const customData =
      dto.value !== undefined
        ? { value: dto.value, currency: (dto.currency || 'USD').toUpperCase() }
        : undefined;

    let result: { events_received?: number; fbtrace_id?: string } | null = null;
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        result = await this.metaClient.sendConversionEvent({
          pixelId,
          accessToken: capiToken,
          eventName: dto.eventName,
          eventTime: Math.floor(Date.now() / 1000),
          eventId: dto.eventId,
          actionSource: 'business_messaging',
          ...(resolvedPhone ? { phone: resolvedPhone } : {}),
          ...(resolvedEmail ? { email: resolvedEmail } : {}),
          ...(resolvedCtwaClid ? { ctwaClid: resolvedCtwaClid } : {}),
          ...(customData ? { customData } : {}),
        });
        break;
      } catch (err) {
        lastErr = err;
        const status = (err as { statusCode?: number }).statusCode;
        const retryable = status === undefined || status === 429 || status >= 500;
        if (!retryable || attempt >= 3) {
          throw err;
        }
        const delayMs = this.env.NODE_ENV === 'test' ? 10 : 300 * 2 ** (attempt - 1);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    if (!result) {
      throw lastErr;
    }

    this.capiSentEvents.add(dedupKey);
    if (typeof receiptModel?.create === 'function') {
      await receiptModel
        .create({
          data: {
            customerId,
            externalEventId: dedupExternalId,
            eventType: 'meta_capi',
            status: 'processed',
            responseSummary: {
              eventName: dto.eventName,
              eventsReceived: result.events_received ?? 1,
              fbtraceId: result.fbtrace_id ?? null,
            } as Prisma.InputJsonValue,
          },
        })
        .catch(() => {});
    }
    return {
      deduplicated: false,
      eventId: dto.eventId,
      eventsReceived: result.events_received ?? 1,
      fbtraceId: result.fbtrace_id ?? null,
    };
  }

  async upsertMetaAds(dto: z.infer<typeof upsertMetaAdsDtoSchema>, actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    const updated = await prisma.metaAdsWorkspace.upsert({
      where: { customerId },
      update: {
        ...(dto.connected !== undefined ? { connected: dto.connected } : {}),
        ...(dto.adAccountId !== undefined ? { adAccountId: dto.adAccountId } : {}),
        ...(dto.pageName !== undefined ? { pageName: dto.pageName } : {}),
        ...(dto.dailySpendCap !== undefined
          ? { dailySpendCap: dto.dailySpendCap !== null ? dto.dailySpendCap.toFixed(4) : null }
          : {}),
        ...(dto.conversionFeedback !== undefined
          ? { conversionFeedback: dto.conversionFeedback }
          : {}),
      },
      create: {
        customerId,
        connected: dto.connected ?? false,
        adAccountId: dto.adAccountId ?? null,
        pageName: dto.pageName ?? null,
        dailySpendCap:
          dto.dailySpendCap !== undefined && dto.dailySpendCap !== null
            ? dto.dailySpendCap.toFixed(4)
            : null,
        conversionFeedback: dto.conversionFeedback ?? false,
      },
    });

    return {
      ...updated,
      dailySpendCap: updated.dailySpendCap !== null ? Number(updated.dailySpendCap) : null,
    };
  }

  // --- External Integrations ---
  async listExternalIntegrations(actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    return prisma.externalIntegration.findMany({
      where: { customerId, deletedAt: null },
      select: {
        id: true,
        customerId: true,
        softwareName: true,
        category: true,
        apiEndpoint: true,
        authType: true,
        connected: true,
        enabled: true,
        lastSyncAt: true,
        lastSyncStatus: true,
        mappings: true,
        syncPreferences: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createExternalIntegration(
    dto: z.infer<typeof createExternalIntegrationDtoSchema>,
    actor: IntegrationActorContext
  ) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    return prisma.externalIntegration.create({
      data: {
        customerId,
        softwareName: dto.softwareName,
        category: dto.category,
        apiEndpoint: dto.apiEndpoint,
        authType: dto.authType,
        apiKeyEncrypted: dto.apiKey ? encryptSecret(dto.apiKey, this.env) : null,
        connected: Boolean(dto.apiKey),
        enabled: dto.enabled,
        mappings: dto.mappings ? (dto.mappings as Prisma.InputJsonValue) : undefined,
        syncPreferences: dto.syncPreferences
          ? (dto.syncPreferences as Prisma.InputJsonValue)
          : undefined,
      },
      select: {
        id: true,
        customerId: true,
        softwareName: true,
        category: true,
        apiEndpoint: true,
        authType: true,
        connected: true,
        enabled: true,
        createdAt: true,
      },
    });
  }

  async triggerExternalSync(id: string, actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const integration = await prisma.externalIntegration.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
    });
    if (!integration) throw new NotFoundError('External integration not found');

    const now = new Date();
    return prisma.$transaction(async (tx) => {
      await tx.externalIntegration.update({
        where: { id: integration.id },
        data: { lastSyncAt: now, lastSyncStatus: 'Success' },
      });

      return tx.externalSyncLog.create({
        data: {
          customerId: integration.customerId,
          integrationId: integration.id,
          action: 'MANUAL_SYNC',
          recordsProcessed: 0,
          successRecords: 0,
          failedRecords: 0,
          status: 'Success',
          message: 'Sync job recorded',
        },
      });
    });
  }

  // --- Instagram Comment Rules ---
  async listInstagramRules(actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    return prisma.instagramCommentRule.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createInstagramRule(
    dto: z.infer<typeof createInstagramRuleDtoSchema>,
    actor: IntegrationActorContext
  ) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    await this.assertSafeInstagramReplyLinks(customerId, [dto.publicReply, dto.privateReply]);
    return prisma.instagramCommentRule.create({
      data: {
        customerId,
        keyword: dto.keyword,
        publicReply: dto.publicReply ?? null,
        privateReply: dto.privateReply,
        trigger: dto.trigger,
        enabled: dto.enabled,
      },
    });
  }

  /** Rejects replies whose WhatsApp links are malformed, unsafe or point at a number that is not the workspace's own. */
  private async assertSafeInstagramReplyLinks(
    customerId: string,
    texts: Array<string | null | undefined>
  ): Promise<void> {
    let phone: string | null | undefined;
    for (const text of texts) {
      if (!text) continue;
      // Replies without any WhatsApp link need no business-number lookup.
      let rendered = renderReplyWithWhatsAppLink(text, null);
      if (!rendered.ok) {
        if (phone === undefined) phone = await resolveWorkspaceBusinessPhone(this.getPrisma(), customerId);
        rendered = renderReplyWithWhatsAppLink(text, phone);
      }
      if (!rendered.ok) {
        throw new BadRequestError(`Invalid WhatsApp link in Instagram reply: ${rendered.reasons.join('; ')}`);
      }
    }
  }

  async deleteInstagramRule(id: string, actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const existing = await prisma.instagramCommentRule.findFirst({
      where: {
        id,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
      select: { id: true },
    });
    if (!existing) throw new NotFoundError('Instagram comment rule not found');
    await prisma.instagramCommentRule.delete({ where: { id } });
  }

  async updateExternalIntegration(
    id: string,
    dto: z.infer<typeof updateExternalIntegrationDtoSchema>,
    actor: IntegrationActorContext
  ) {
    const prisma = this.getPrisma();
    const existing = await prisma.externalIntegration.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
      select: { id: true },
    });
    if (!existing) throw new NotFoundError('External integration not found');

    return prisma.externalIntegration.update({
      where: { id: existing.id },
      data: {
        ...(dto.softwareName !== undefined ? { softwareName: dto.softwareName } : {}),
        ...(dto.category !== undefined ? { category: dto.category } : {}),
        ...(dto.apiEndpoint !== undefined ? { apiEndpoint: dto.apiEndpoint } : {}),
        ...(dto.authType !== undefined ? { authType: dto.authType } : {}),
        ...(dto.apiKey !== undefined ? { apiKeyEncrypted: encryptSecret(dto.apiKey, this.env), connected: true } : {}),
        ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
        ...(dto.mappings !== undefined ? { mappings: dto.mappings as Prisma.InputJsonValue } : {}),
        ...(dto.syncPreferences !== undefined ? { syncPreferences: dto.syncPreferences as Prisma.InputJsonValue } : {}),
      },
      select: {
        id: true,
        customerId: true,
        softwareName: true,
        category: true,
        apiEndpoint: true,
        authType: true,
        connected: true,
        enabled: true,
        lastSyncAt: true,
        lastSyncStatus: true,
        mappings: true,
        syncPreferences: true,
        updatedAt: true,
      },
    });
  }

  async deleteExternalIntegration(id: string, actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const existing = await prisma.externalIntegration.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
      select: { id: true },
    });
    if (!existing) throw new NotFoundError('External integration not found');
    await prisma.externalIntegration.update({
      where: { id: existing.id },
      data: { deletedAt: new Date() },
    });
  }

  async updateInstagramRule(
    id: string,
    dto: z.infer<typeof updateInstagramRuleDtoSchema>,
    actor: IntegrationActorContext
  ) {
    const prisma = this.getPrisma();
    const existing = await prisma.instagramCommentRule.findFirst({
      where: {
        id,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
      select: { id: true, customerId: true, publicReply: true, privateReply: true },
    });
    if (!existing) throw new NotFoundError('Instagram comment rule not found');
    if (dto.publicReply !== undefined || dto.privateReply !== undefined) {
      await this.assertSafeInstagramReplyLinks(existing.customerId, [
        dto.publicReply !== undefined ? dto.publicReply : existing.publicReply,
        dto.privateReply !== undefined ? dto.privateReply : existing.privateReply,
      ]);
    }
    return prisma.instagramCommentRule.update({
      where: { id: existing.id },
      data: {
        ...(dto.keyword !== undefined ? { keyword: dto.keyword } : {}),
        ...(dto.publicReply !== undefined ? { publicReply: dto.publicReply } : {}),
        ...(dto.privateReply !== undefined ? { privateReply: dto.privateReply } : {}),
        ...(dto.trigger !== undefined ? { trigger: dto.trigger } : {}),
        ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
      },
    });
  }

  async listInstagramLogs(actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    return prisma.instagramCommentLog.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async listExternalSyncLogs(actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    return prisma.externalSyncLog.findMany({
      where: { customerId },
      include: {
        integration: { select: { id: true, softwareName: true, category: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  private getGoogleStateSecret(): string {
    return this.env.ENCRYPTION_KEY || this.env.JWT_ACCESS_SECRET || 'dev-google-oauth-state-secret';
  }

  private signGoogleOAuthState(payload: { customerId: string; userId: string }): string {
    const body = Buffer.from(
      JSON.stringify({ ...payload, exp: Date.now() + 15 * 60 * 1000 }),
      'utf8'
    ).toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.getGoogleStateSecret())
      .update(body)
      .digest('base64url');
    return `${body}.${sig}`;
  }

  private verifyGoogleOAuthState(state: string): { customerId: string; userId: string } {
    const parts = String(state || '').split('.');
    if (parts.length !== 2) {
      throw new BadRequestError('Invalid Google OAuth state parameter');
    }
    const [body, sig] = parts;
    if (!body || !sig) {
      throw new BadRequestError('Invalid Google OAuth state parameter');
    }
    const expectedSig = crypto
      .createHmac('sha256', this.getGoogleStateSecret())
      .update(body)
      .digest('base64url');
    const sigBuf = Buffer.from(sig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      throw new BadRequestError('Google OAuth state signature mismatch');
    }
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
      customerId?: string;
      userId?: string;
      exp?: number;
    };
    if (!parsed.customerId || !parsed.exp || parsed.exp < Date.now()) {
      throw new BadRequestError('Google OAuth state expired or invalid');
    }
    return { customerId: parsed.customerId, userId: parsed.userId || '' };
  }

  private requireGoogleOAuthConfig() {
    const clientId = this.env.GOOGLE_CLIENT_ID;
    const clientSecret = this.env.GOOGLE_CLIENT_SECRET;
    const redirectUri =
      this.env.GOOGLE_REDIRECT_URI ||
      `${this.env.APP_PUBLIC_URL.replace(/\/+$/, '')}${this.env.API_PREFIX}/lead-sources/google-sheets/oauth/callback`;
    if (!clientId || !clientSecret) {
      throw new BadRequestError(
        'Google OAuth credentials (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET) are not configured on the server.'
      );
    }
    return { clientId, clientSecret, redirectUri };
  }

  getGoogleSheetsOAuthUrl(actor: IntegrationActorContext) {
    const customerId = this.requireCustomerId(actor);
    const { clientId, redirectUri } = this.requireGoogleOAuthConfig();
    const state = this.signGoogleOAuthState({ customerId, userId: actor.userId });
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      scope: [
        'https://www.googleapis.com/auth/spreadsheets.readonly',
        'https://www.googleapis.com/auth/drive.readonly',
        'https://www.googleapis.com/auth/userinfo.email',
      ].join(' '),
      state,
    });
    return { url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}` };
  }

  async handleGoogleSheetsOAuthCallback(code: string, state: string) {
    const prisma = this.getPrisma();
    const { customerId } = this.verifyGoogleOAuthState(state);
    const { clientId, clientSecret, redirectUri } = this.requireGoogleOAuthConfig();

    const tokenRes = await this.fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }).toString(),
      signal: AbortSignal.timeout(15000),
    });

    const tokenData = (await tokenRes.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error_description?: string;
    };
    if (!tokenRes.ok || !tokenData.access_token) {
      throw new BadRequestError(
        tokenData.error_description || `Google OAuth token exchange failed (${tokenRes.status})`
      );
    }

    let googleEmail: string | null = null;
    try {
      const userRes = await this.fetchImpl('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
        signal: AbortSignal.timeout(10000),
      });
      if (userRes.ok) {
        const userJson = (await userRes.json().catch(() => ({}))) as { email?: string };
        googleEmail = userJson.email || null;
      }
    } catch {
      googleEmail = null;
    }

    const existing = await prisma.leadSource.findUnique({
      where: { customerId_sourceKey: { customerId, sourceKey: 'google_sheets' } },
    });
    const prevCreds = this.decryptSourceCredentials(existing?.credentialsEncrypted);
    const prevMeta =
      existing?.metadata && typeof existing.metadata === 'object'
        ? (existing.metadata as Record<string, unknown>)
        : {};
    const expiresAt = tokenData.expires_in
      ? new Date(Date.now() + tokenData.expires_in * 1000)
      : null;

    const mergedCreds = {
      ...prevCreds,
      authMode: 'oauth',
      accessToken: tokenData.access_token,
      ...(tokenData.refresh_token ? { refreshToken: tokenData.refresh_token } : {}),
      ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}),
      ...(googleEmail ? { googleEmail } : {}),
    };
    const encryptedCreds = {
      encrypted: encryptSecret(JSON.stringify(mergedCreds), this.env),
    } as Prisma.InputJsonValue;

    await prisma.leadSource.upsert({
      where: { customerId_sourceKey: { customerId, sourceKey: 'google_sheets' } },
      update: {
        connected: true,
        enabled: true,
        tokenExpiresAt: expiresAt,
        credentialsEncrypted: encryptedCreds,
        metadata: {
          ...prevMeta,
          authMode: 'oauth',
          googleEmail,
        } as Prisma.InputJsonValue,
        lastTestStatus: 'Success',
      },
      create: {
        customerId,
        sourceKey: 'google_sheets',
        name: 'Google Sheets',
        connected: true,
        enabled: true,
        tokenExpiresAt: expiresAt,
        credentialsEncrypted: encryptedCreds,
        metadata: {
          authMode: 'oauth',
          googleEmail,
        } as Prisma.InputJsonValue,
        lastTestStatus: 'Success',
      },
    });

    return { customerId, googleEmail };
  }

  private async resolveGoogleSheetsAuthHeaders(source: {
    id: string;
    credentialsEncrypted: unknown;
    tokenExpiresAt?: Date | null;
    metadata?: unknown;
  }): Promise<{ headers: Record<string, string>; apiKey?: string }> {
    const prisma = this.getPrisma();
    const creds = this.decryptSourceCredentials(source.credentialsEncrypted);
    let accessToken = creds.accessToken ? String(creds.accessToken) : '';
    const refreshToken = creds.refreshToken ? String(creds.refreshToken) : '';
    const expiresAtMs = creds.expiresAt
      ? new Date(String(creds.expiresAt)).getTime()
      : source.tokenExpiresAt
      ? new Date(source.tokenExpiresAt).getTime()
      : 0;

    if (refreshToken && (!accessToken || (expiresAtMs > 0 && expiresAtMs - Date.now() < 120_000))) {
      const { clientId, clientSecret } = this.requireGoogleOAuthConfig();
      const res = await this.fetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
          grant_type: 'refresh_token',
        }).toString(),
        signal: AbortSignal.timeout(15000),
      });
      const data = (await res.json().catch(() => ({}))) as {
        access_token?: string;
        expires_in?: number;
        error_description?: string;
      };
      if (!res.ok || !data.access_token) {
        throw new BadRequestError(
          data.error_description || 'Google OAuth refresh token failed; please reconnect Google Sheets'
        );
      }
      accessToken = data.access_token;
      const nextExpiry = data.expires_in ? new Date(Date.now() + data.expires_in * 1000) : null;
      const nextCreds = {
        ...creds,
        accessToken,
        ...(nextExpiry ? { expiresAt: nextExpiry.toISOString() } : {}),
      };
      await prisma.leadSource.update({
        where: { id: source.id },
        data: {
          tokenExpiresAt: nextExpiry,
          credentialsEncrypted: {
            encrypted: encryptSecret(JSON.stringify(nextCreds), this.env),
          } as Prisma.InputJsonValue,
        },
      });
    }

    if (accessToken) {
      return { headers: { Authorization: `Bearer ${accessToken}` } };
    }

    const apiKey = String(creds.apiKey || creds.googleSheetsApiKey || '').trim();
    if (!apiKey) {
      throw new BadRequestError(
        'Google Sheets OAuth or API Key is not configured in this workspace'
      );
    }
    return { headers: {}, apiKey };
  }

  async listGoogleSpreadsheets(actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    const source = await prisma.leadSource.findUnique({
      where: { customerId_sourceKey: { customerId, sourceKey: 'google_sheets' } },
    });
    if (!source) {
      throw new NotFoundError('Connect your Google account first');
    }
    const auth = await this.resolveGoogleSheetsAuthHeaders(source);
    if (!auth.headers.Authorization) {
      throw new BadRequestError('Google OAuth connection is required to browse Drive spreadsheets');
    }
    const q = encodeURIComponent("mimeType='application/vnd.google-apps.spreadsheet' and trashed=false");
    const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,modifiedTime)&orderBy=modifiedTime%20desc&pageSize=50`;
    const res = await this.fetchImpl(url, {
      headers: auth.headers,
      signal: AbortSignal.timeout(15000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      files?: Array<{ id: string; name: string; modifiedTime?: string }>;
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new BadRequestError(data.error?.message || `Google Drive API error (${res.status})`);
    }
    return data.files || [];
  }

  async listGoogleSpreadsheetTabs(
    spreadsheetId: string,
    tabName: string | undefined,
    actor: IntegrationActorContext
  ) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    const source = await prisma.leadSource.findUnique({
      where: { customerId_sourceKey: { customerId, sourceKey: 'google_sheets' } },
    });
    if (!source) {
      throw new NotFoundError('Google Sheets is not configured for this workspace');
    }
    const auth = await this.resolveGoogleSheetsAuthHeaders(source);
    const keySuffix = auth.apiKey ? `&key=${encodeURIComponent(auth.apiKey)}` : '';
    const metaUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      spreadsheetId
    )}?fields=properties.title,sheets.properties${keySuffix}`;
    const metaRes = await this.fetchImpl(metaUrl, {
      headers: auth.headers,
      signal: AbortSignal.timeout(15000),
    });
    const metaData = (await metaRes.json().catch(() => ({}))) as {
      properties?: { title?: string };
      sheets?: Array<{
        properties?: { sheetId?: number; title?: string; gridProperties?: { rowCount?: number } };
      }>;
      error?: { message?: string };
    };
    if (!metaRes.ok) {
      throw new BadRequestError(metaData.error?.message || `Google Sheets API error (${metaRes.status})`);
    }
    const tabs = (metaData.sheets || []).map((s) => ({
      sheetId: s.properties?.sheetId ?? 0,
      title: s.properties?.title || 'Sheet1',
      rowCount: s.properties?.gridProperties?.rowCount ?? 0,
    }));
    const targetTab = tabName || tabs[0]?.title || 'Sheet1';
    const headerRange = encodeURIComponent(`${targetTab}!A1:Z1`);
    const headerKeySuffix = auth.apiKey ? `?key=${encodeURIComponent(auth.apiKey)}` : '';
    const headerRes = await this.fetchImpl(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values/${headerRange}${headerKeySuffix}`,
      { headers: auth.headers, signal: AbortSignal.timeout(10000) }
    );
    const headerData = (await headerRes.json().catch(() => ({}))) as { values?: string[][] };
    const headers = Array.isArray(headerData.values?.[0])
      ? headerData.values[0].map((h) => String(h).trim()).filter(Boolean)
      : [];

    return {
      title: metaData.properties?.title || spreadsheetId,
      tabs,
      selectedTab: targetTab,
      headers,
    };
  }

  async syncGoogleSheets(actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    const source = await prisma.leadSource.findUnique({
      where: { customerId_sourceKey: { customerId, sourceKey: 'google_sheets' } },
    });

    if (!source) {
      throw new NotFoundError('Google Sheets lead source is not configured for this workspace');
    }

    const creds = this.decryptSourceCredentials(source.credentialsEncrypted);
    const mapping = (source.fieldMapping && typeof source.fieldMapping === 'object'
      ? source.fieldMapping
      : {}) as Record<string, string>;
    const spreadsheetId = mapping.spreadsheetId || mapping._spreadsheetId || creds.spreadsheetId;
    const sheetName = mapping.sheetName || mapping._sheetName || creds.sheetName || 'Sheet1';

    if (!spreadsheetId) {
      throw new BadRequestError('Spreadsheet ID is not configured in Google Sheets mapping');
    }

    let auth: { headers: Record<string, string>; apiKey?: string };
    try {
      auth = await this.resolveGoogleSheetsAuthHeaders(source);
    } catch (err) {
      await prisma.leadSource
        .update({ where: { id: source.id }, data: { lastTestStatus: 'AuthError' } })
        .catch(() => {});
      throw err;
    }

    const CHUNK_SIZE = 500;
    const MAX_ROWS = 10000;
    let startRow = 1;
    let headerRow: string[] = [];
    const dataRows: string[][] = [];

    while (startRow <= MAX_ROWS) {
      const endRow = startRow + CHUNK_SIZE - 1;
      const range = encodeURIComponent(`${sheetName}!A${startRow}:Z${endRow}`);
      const keySuffix = auth.apiKey ? `?key=${encodeURIComponent(auth.apiKey)}` : '';
      const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values/${range}${keySuffix}`;

      const res = await this.fetchImpl(url, {
        headers: auth.headers,
        signal: AbortSignal.timeout(15000),
      });
      const data = (await res.json().catch(() => ({}))) as {
        values?: string[][];
        error?: { message?: string };
      };

      if (!res.ok) {
        const msg = data?.error?.message || `Google Sheets API error (${res.status})`;
        await prisma.leadSource
          .update({ where: { id: source.id }, data: { lastTestStatus: `HTTP_${res.status}` } })
          .catch(() => {});
        throw new BadRequestError(msg);
      }

      const chunk = Array.isArray(data.values) ? data.values : [];
      if (chunk.length === 0) break;

      if (startRow === 1) {
        headerRow = chunk[0] ?? [];
        dataRows.push(...chunk.slice(1));
      } else {
        dataRows.push(...chunk);
      }

      if (chunk.length < CHUNK_SIZE) break;
      startRow += CHUNK_SIZE;
    }

    if (headerRow.length === 0 || dataRows.length === 0) {
      await prisma.leadSource
        .update({
          where: { id: source.id },
          data: { lastSyncAt: new Date(), lastTestStatus: 'Success' },
        })
        .catch(() => {});
      return { syncedRows: 0, importedLeads: 0 };
    }

    const headers = headerRow.map((h) => String(h).trim().toLowerCase());
    const findMappedCol = (targetField: string, fallbackCandidates: string[]) => {
      const explicitCol = Object.entries(mapping).find(
        ([k, v]) => !k.startsWith('_') && k !== 'spreadsheetId' && k !== 'sheetName' && v === targetField
      )?.[0];
      if (explicitCol) {
        const idx = headers.indexOf(explicitCol.trim().toLowerCase());
        if (idx >= 0) return idx;
      }
      return headers.findIndex((h) => fallbackCandidates.some((c) => h.includes(c)));
    };

    const nameIdx = findMappedCol('name', ['name', 'full_name', 'customer']);
    const phoneIdx = findMappedCol('phone', ['phone', 'mobile', 'whatsapp']);
    const emailIdx = findMappedCol('email', ['email', 'mail']);
    const countryIdx = findMappedCol('country', ['country', 'region']);

    let importedLeads = 0;
    for (const row of dataRows) {
      const rawPhone = phoneIdx >= 0 ? String(row[phoneIdx] || '').trim() : '';
      const phone = normalizePhoneE164(rawPhone);
      if (!phone) continue;

      const name =
        (nameIdx >= 0 ? String(row[nameIdx] || '').trim() : '') || 'Google Sheets Lead';
      const email =
        emailIdx >= 0 && String(row[emailIdx] || '').trim()
          ? String(row[emailIdx]).trim()
          : null;
      const country =
        countryIdx >= 0 && String(row[countryIdx] || '').trim()
          ? String(row[countryIdx]).trim()
          : null;

      const upsertRes = await upsertSharedLeadSafe(
        prisma,
        {
          customerId,
          leadSourceId: source.id,
          name,
          phone,
          email,
          country,
          source: 'Google Sheets',
          stage: 'New',
          consentStatus: 'Opted_In',
          attribution: { platform: 'Google Sheets' },
        },
        'merge_preserve'
      );

      if (upsertRes.leadCreated) {
        importedLeads += 1;
        if (upsertRes.lead.customerId) {
          realtimeEmitter.emitToTenant(upsertRes.lead.customerId, 'lead:created', upsertRes.lead);
        } else {
          realtimeEmitter.emitToSuperAdmins('lead:created', upsertRes.lead);
        }
        if (this.automationsService) {
          await this.automationsService
            .fireEventTrigger({
              customerId,
              eventType: 'lead.created',
              recipientName: upsertRes.lead.name,
              recipientPhone: upsertRes.lead.phone,
              duplicateKey: `lead.created:${upsertRes.lead.id}`,
              variables: { name: upsertRes.lead.name, source: 'Google Sheets' },
            })
            .catch(() => {});
        }
      }
    }

    await prisma.leadSource.update({
      where: { id: source.id },
      data: {
        receivedCount: { increment: importedLeads },
        lastSyncAt: new Date(),
        lastTestStatus: 'Success',
      },
    });

    return {
      syncedRows: dataRows.length,
      importedLeads,
    };
  }

  async runScheduledGoogleSheetsSync(): Promise<{ tenantsProcessed: number; totalImported: number }> {
    const prisma = this.getPrisma();
    const sources = await prisma.leadSource.findMany({
      where: { sourceKey: 'google_sheets', enabled: true, connected: true },
    });

    let tenantsProcessed = 0;
    let totalImported = 0;
    const now = Date.now();

    for (const src of sources) {
      const meta =
        src.metadata && typeof src.metadata === 'object'
          ? (src.metadata as { syncIntervalMinutes?: number })
          : {};
      const intervalMs = Math.max(5, Number(meta.syncIntervalMinutes) || 15) * 60 * 1000;
      if (src.lastSyncAt && now - new Date(src.lastSyncAt).getTime() < intervalMs) {
        continue;
      }
      try {
        const res = await this.syncGoogleSheets({
          userId: 'system-scheduler',
          role: ACTIVE_ROLES.CUSTOMER_ADMIN,
          tenantCustomerId: src.customerId,
        });
        tenantsProcessed += 1;
        totalImported += res.importedLeads;
      } catch {
        // Error already recorded to LeadSource.lastTestStatus; continue isolating other tenants
      }
    }

    return { tenantsProcessed, totalImported };
  }

  private buildGoogleAdsWebhookUrl(customerId: string): string {
    return `${this.env.APP_PUBLIC_URL.replace(/\/+$/, '')}${this.env.API_PREFIX}/ingest/google-ads/${encodeURIComponent(customerId)}`;
  }

  private generateGoogleAdsKey(): string {
    return `gads_${crypto.randomBytes(24).toString('base64url')}`;
  }

  async getOrInitGoogleAdsWebhookConfig(actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    const existing = await prisma.leadSource.findUnique({
      where: { customerId_sourceKey: { customerId, sourceKey: 'google_ads' } },
    });

    if (existing?.credentialsEncrypted) {
      const creds = this.decryptSourceCredentials(existing.credentialsEncrypted);
      const existingKey = String(creds.webhookKey || '').trim();
      if (existingKey) {
        return {
          customerId,
          sourceKey: 'google_ads',
          webhookUrl: this.buildGoogleAdsWebhookUrl(customerId),
          googleKey: existingKey,
          enabled: existing.enabled,
          connected: existing.connected,
          lastTestStatus: existing.lastTestStatus,
          lastSyncAt: existing.lastSyncAt,
          generated: false,
        };
      }
    }

    const googleKey = this.generateGoogleAdsKey();
    const encryptedCreds = {
      encrypted: encryptSecret(JSON.stringify({ webhookKey: googleKey }), this.env),
    } as Prisma.InputJsonValue;

    const saved = await prisma.leadSource.upsert({
      where: { customerId_sourceKey: { customerId, sourceKey: 'google_ads' } },
      update: {
        connected: true,
        credentialsEncrypted: encryptedCreds,
      },
      create: {
        customerId,
        sourceKey: 'google_ads',
        name: 'Google Ads',
        connected: true,
        enabled: true,
        credentialsEncrypted: encryptedCreds,
      },
    });

    return {
      customerId,
      sourceKey: 'google_ads',
      webhookUrl: this.buildGoogleAdsWebhookUrl(customerId),
      googleKey,
      enabled: saved.enabled,
      connected: saved.connected,
      lastTestStatus: saved.lastTestStatus,
      lastSyncAt: saved.lastSyncAt,
      generated: true,
    };
  }

  async regenerateGoogleAdsWebhookKey(actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    const googleKey = this.generateGoogleAdsKey();
    const encryptedCreds = {
      encrypted: encryptSecret(JSON.stringify({ webhookKey: googleKey }), this.env),
    } as Prisma.InputJsonValue;

    const saved = await prisma.leadSource.upsert({
      where: { customerId_sourceKey: { customerId, sourceKey: 'google_ads' } },
      update: {
        connected: true,
        credentialsEncrypted: encryptedCreds,
      },
      create: {
        customerId,
        sourceKey: 'google_ads',
        name: 'Google Ads',
        connected: true,
        enabled: true,
        credentialsEncrypted: encryptedCreds,
      },
    });

    return {
      customerId,
      sourceKey: 'google_ads',
      webhookUrl: this.buildGoogleAdsWebhookUrl(customerId),
      googleKey,
      enabled: saved.enabled,
      connected: saved.connected,
      lastTestStatus: saved.lastTestStatus,
      lastSyncAt: saved.lastSyncAt,
      regenerated: true,
    };
  }

  async testLeadSourceConnection(sourceKey: string, actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    const source = await prisma.leadSource.findUnique({
      where: { customerId_sourceKey: { customerId, sourceKey } },
    });
    if (!source) {
      throw new NotFoundError(`Lead source "${sourceKey}" is not configured yet`);
    }

    const creds = this.decryptSourceCredentials(source.credentialsEncrypted);
    const mapping =
      source.fieldMapping && typeof source.fieldMapping === 'object'
        ? (source.fieldMapping as Record<string, unknown>)
        : {};

    if (sourceKey === 'google_ads') {
      const webhookKey = String(creds.webhookKey || '').trim();
      const ok = Boolean(webhookKey) && source.enabled;
      const status = ok ? 'Success' : !webhookKey ? 'MissingKey' : 'Disabled';
      await prisma.leadSource.update({
        where: { id: source.id },
        data: { lastTestStatus: status },
      });
      return {
        ok,
        sourceKey,
        status,
        message: ok
          ? 'Google Ads webhook secret key is configured and source is active.'
          : !webhookKey
            ? 'Save your Google Ads webhook key (google_key) first.'
            : 'Google Ads source is currently disabled. Turn ON the toggle to accept leads.',
      };
    }

    if (sourceKey === 'google_sheets') {
      const spreadsheetId = String(creds.spreadsheetId || mapping._spreadsheetId || '').trim();
      const sheetName = String(creds.sheetName || mapping._sheetName || 'Sheet1').trim();
      if (!spreadsheetId) {
        await prisma.leadSource.update({
          where: { id: source.id },
          data: { lastTestStatus: 'MissingSpreadsheet' },
        });
        return {
          ok: false,
          sourceKey,
          status: 'MissingSpreadsheet',
          message: 'Select or enter a Google Spreadsheet ID first.',
        };
      }
      const auth = await this.resolveGoogleSheetsAuthHeaders(source);
      const range = encodeURIComponent(`${sheetName}!A1:Z2`);
      const keySuffix = auth.apiKey ? `?key=${encodeURIComponent(auth.apiKey)}` : '';
      const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values/${range}${keySuffix}`;
      const response = await this.fetchImpl(url, {
        headers: auth.headers,
        signal: AbortSignal.timeout(10000),
      });
      const ok = response.ok;
      const status = ok ? 'Success' : `HTTP_${response.status}`;
      await prisma.leadSource.update({
        where: { id: source.id },
        data: { lastTestStatus: status },
      });
      return {
        ok,
        sourceKey,
        status,
        message: ok
          ? `Verified access to spreadsheet tab "${sheetName}".`
          : `Google Sheets API check failed (${response.status}).`,
      };
    }

    if (sourceKey === 'meta_ads') {
      const pageId = String(source.externalAccountId || creds.pageId || mapping.pageId || '').trim();
      const accessToken = String(creds.accessToken || '').trim();
      if (!pageId || !accessToken) {
        await prisma.leadSource.update({
          where: { id: source.id },
          data: { lastTestStatus: 'MissingCredentials' },
        });
        return {
          ok: false,
          sourceKey,
          status: 'MissingCredentials',
          message: 'Connect a Facebook Page or save Page ID and Page Leadgen Access Token first.',
        };
      }
      const version = this.env.META_GRAPH_API_VERSION || DEFAULT_META_GRAPH_API_VERSION;
      const response = await this.fetchImpl(
        `https://graph.facebook.com/${version}/${encodeURIComponent(pageId)}?fields=id,name`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(10000),
        }
      );
      const data = (await response.json().catch(() => ({}))) as { name?: string; error?: { message?: string } };
      const ok = response.ok && Boolean(data.name || data.error === undefined);
      let leadgenSubscribed = false;
      let leadForms: Array<{ id: string; name: string; status?: string; leads_count?: number }> = [];
      if (ok) {
        const subApps = await this.metaClient
          .getPageSubscribedApps({ pageId, pageAccessToken: accessToken })
          .catch(() => []);
        leadgenSubscribed = subApps.some(
          (app) => Array.isArray(app.subscribed_fields) && app.subscribed_fields.includes('leadgen')
        );
        leadForms = await this.metaClient
          .listPageLeadForms({ pageId, pageAccessToken: accessToken })
          .catch(() => []);
      }
      const existingMeta =
        source.metadata && typeof source.metadata === 'object'
          ? (source.metadata as Record<string, unknown>)
          : {};
      const status = ok ? 'Success' : 'Failed';
      await prisma.leadSource.update({
        where: { id: source.id },
        data: {
          lastTestStatus: status,
          ...(ok
            ? {
                metadata: {
                  ...existingMeta,
                  pageId,
                  pageName: data.name || existingMeta.pageName || pageId,
                  webhookSubscribed: leadgenSubscribed,
                  leadForms,
                } as Prisma.InputJsonValue,
              }
            : {}),
        },
      });
      return {
        ok,
        sourceKey,
        status,
        leadgenSubscribed,
        leadFormsCount: leadForms.length,
        message: ok
          ? `Connected to Meta Page "${data.name || pageId}"${leadgenSubscribed ? ' (leadgen webhook active)' : ''}.`
          : data.error?.message || `Meta Page verification failed (${response.status}).`,
      };
    }

    return { ok: true, sourceKey, status: 'Success', message: 'Configuration stored.' };
  }

  async discoverMetaPages(
    dto: z.infer<typeof metaOAuthPagesDtoSchema>,
    actor: IntegrationActorContext
  ) {
    this.requireCustomerId(actor);
    let userAccessToken = dto.accessToken || '';
    let expiresInSeconds: number | undefined;
    if (dto.code) {
      const exchanged = await this.metaClient.exchangeOAuthCode({
        code: dto.code,
        redirectUri: dto.redirectUri,
        allowEnvRedirectFallback: true,
      });
      userAccessToken = exchanged.access_token;
      expiresInSeconds = exchanged.expires_in;
    }
    // Page tokens inherit the user token's lifetime, and the login popup returns a short-lived one.
    if (userAccessToken) {
      try {
        const ll = await this.metaClient.exchangeLongLivedToken({ accessToken: userAccessToken });
        if (ll.access_token) {
          userAccessToken = ll.access_token;
          expiresInSeconds = ll.expires_in ?? expiresInSeconds;
        }
      } catch {
        // Keep initial token if long-lived exchange is not applicable
      }
    }

    const [pages, permissions, debugInfo] = await Promise.all([
      this.metaClient.listUserPages({ accessToken: userAccessToken }),
      typeof this.metaClient.getTokenPermissions === 'function'
        ? this.metaClient.getTokenPermissions({ accessToken: userAccessToken }).catch(() => [])
        : Promise.resolve([]),
      typeof this.metaClient.getTokenDebugInfo === 'function'
        ? this.metaClient.getTokenDebugInfo({ inputToken: userAccessToken }).catch(() => null)
        : Promise.resolve(null),
    ]);

    if (debugInfo && !debugInfo.isValid) {
      throw new UnauthorizedError('Meta OAuth token is invalid or expired');
    }

    const grantedPermissions = permissions
      .filter((p) => p.status === 'granted')
      .map((p) => p.permission);
    const requiredPerms = ['pages_show_list', 'leads_retrieval'];
    const missingPermissions =
      grantedPermissions.length > 0
        ? requiredPerms.filter((req) => !grantedPermissions.includes(req))
        : [];

    const tokenExpiresAt = debugInfo?.expiresAt
      ? new Date(debugInfo.expiresAt).toISOString()
      : expiresInSeconds
      ? new Date(Date.now() + expiresInSeconds * 1000).toISOString()
      : new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString();

    return {
      userAccessToken,
      tokenExpiresAt,
      grantedPermissions,
      missingPermissions,
      pages: pages.map((p) => ({
        id: p.id,
        name: p.name,
        tasks: p.tasks ?? [],
        instagramBusinessAccount: p.instagram_business_account || null,
      })),
    };
  }

  async connectMetaPage(
    dto: z.infer<typeof metaConnectPageDtoSchema>,
    actor: IntegrationActorContext
  ) {
    const prisma = this.getPrisma();
    const customerId = this.requireCustomerId(actor);
    const pages = await this.metaClient.listUserPages({ accessToken: dto.userAccessToken });
    const selectedPage = pages.find((p) => p.id === dto.pageId);
    if (!selectedPage) {
      throw new NotFoundError('Selected Facebook Page was not found for this Meta account');
    }

    if (
      typeof (prisma as unknown as { leadSource?: { findFirst?: unknown } }).leadSource
        ?.findFirst === 'function'
    ) {
      const conflictingPage = await prisma.leadSource.findFirst({
        where: {
          sourceKey: 'meta_ads',
          connected: true,
          externalAccountId: selectedPage.id,
          customerId: { not: customerId },
        },
        select: { customerId: true },
      });
      if (conflictingPage) {
        throw new ConflictError('This Facebook Page is already connected to another workspace');
      }
    }

    const pageAccessToken = selectedPage.access_token || dto.userAccessToken;
    const subRes = await this.metaClient
      .subscribePageLeadgen({
        pageId: selectedPage.id,
        pageAccessToken,
      })
      .catch(() => ({ success: false }));
    const leadForms = await this.metaClient
      .listPageLeadForms({
        pageId: selectedPage.id,
        pageAccessToken,
      })
      .catch(() => []);

    const existing = await prisma.leadSource.findUnique({
      where: { customerId_sourceKey: { customerId, sourceKey: 'meta_ads' } },
    });
    const prevCreds = this.decryptSourceCredentials(existing?.credentialsEncrypted);
    const prevMeta =
      existing?.metadata && typeof existing.metadata === 'object'
        ? (existing.metadata as Record<string, unknown>)
        : {};
    const existingMapping =
      existing?.fieldMapping && typeof existing.fieldMapping === 'object'
        ? (existing.fieldMapping as Record<string, unknown>)
        : {};

    const connectedWhatsApp =
      typeof (prisma as unknown as { channelAccount?: { findFirst?: unknown } }).channelAccount
        ?.findFirst === 'function'
        ? await prisma.channelAccount
            .findFirst({
              where: { customerId, channelType: 'WhatsApp', status: 'connected' },
              select: { wabaId: true, phoneNumberId: true },
            })
            .catch(() => null)
        : null;

    const credentialsEncrypted = {
      encrypted: encryptSecret(
        JSON.stringify({
          ...prevCreds,
          pageId: selectedPage.id,
          pageAccessToken,
          accessToken: pageAccessToken,
        }),
        this.env
      ),
    } as Prisma.InputJsonValue;

    const tokenExpiresAt = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);

    const metadata = {
      ...prevMeta,
      pageId: selectedPage.id,
      pageName: selectedPage.name,
      pageTasks: selectedPage.tasks ?? [],
      instagramAccountId: selectedPage.instagram_business_account?.id ?? null,
      instagramUsername: selectedPage.instagram_business_account?.username ?? null,
      wabaId: connectedWhatsApp?.wabaId ?? null,
      webhookSubscribed: subRes.success,
      leadForms,
    };

    const saved = await prisma.leadSource.upsert({
      where: { customerId_sourceKey: { customerId, sourceKey: 'meta_ads' } },
      update: {
        connected: true,
        enabled: true,
        externalAccountId: selectedPage.id,
        tokenExpiresAt,
        metadata: metadata as Prisma.InputJsonValue,
        credentialsEncrypted,
        fieldMapping: { ...existingMapping, pageId: selectedPage.id } as Prisma.InputJsonValue,
        lastTestStatus: subRes.success ? 'Success' : 'Connected',
        lastSyncAt: new Date(),
      },
      create: {
        customerId,
        sourceKey: 'meta_ads',
        name: 'Meta Ads (Facebook & Instagram)',
        connected: true,
        enabled: true,
        externalAccountId: selectedPage.id,
        tokenExpiresAt,
        metadata: metadata as Prisma.InputJsonValue,
        credentialsEncrypted,
        fieldMapping: { pageId: selectedPage.id } as Prisma.InputJsonValue,
        lastTestStatus: subRes.success ? 'Success' : 'Connected',
        lastSyncAt: new Date(),
      },
    });

    return {
      ...saved,
      credentialsEncrypted: undefined,
      hasCredentials: true,
    };
  }

  async testExternalIntegration(id: string, actor: IntegrationActorContext) {
    const prisma = this.getPrisma();
    const existing = await prisma.externalIntegration.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
    });
    if (!existing) throw new NotFoundError('External integration not found');

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(existing.apiEndpoint);
    } catch {
      throw new BadRequestError('Invalid integration endpoint URL');
    }

    const host = parsedUrl.hostname.toLowerCase();
    const blockedHosts = ['localhost', '127.0.0.1', '0.0.0.0', '::1', '169.254.169.254'];
    if (
      !['https:', 'http:'].includes(parsedUrl.protocol) ||
      blockedHosts.includes(host) ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      throw new BadRequestError('Private/local endpoint addresses are not allowed for outbound checks');
    }

    const started = Date.now();
    try {
      const response = await this.fetchImpl(parsedUrl.toString(), {
        method: 'HEAD',
        signal: AbortSignal.timeout(8000),
      });
      const latencyMs = Date.now() - started;
      const ok = response.status < 500;
      await prisma.externalIntegration.update({
        where: { id: existing.id },
        data: { lastSyncAt: new Date(), lastSyncStatus: ok ? 'Healthy' : `HTTP_${response.status}` },
      });
      return {
        ok,
        latencyMs,
        status: response.status,
        message: ok
          ? `Endpoint reachable (${response.status}) in ${latencyMs}ms.`
          : `Endpoint returned HTTP ${response.status}.`,
      };
    } catch (err) {
      const latencyMs = Date.now() - started;
      await prisma.externalIntegration
        .update({
          where: { id: existing.id },
          data: { lastSyncAt: new Date(), lastSyncStatus: 'Unreachable' },
        })
        .catch(() => {});
      return {
        ok: false,
        latencyMs,
        status: 0,
        message: err instanceof Error ? err.message : 'Connection failed',
      };
    }
  }
}
