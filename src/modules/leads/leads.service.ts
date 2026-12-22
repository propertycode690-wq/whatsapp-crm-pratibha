import type { Prisma, PrismaClient } from '@prisma/client';
import { DASHBOARD_TIERS, type ActiveRole, type DashboardTier } from '../../common/constants/roles';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../common/errors/AppError';
import { buildCsv } from '../../common/utils/csv';
import { buildPaginationMeta } from '../../common/utils/pagination';
import { getPrismaClient } from '../../config/database';
import { realtimeEmitter } from '../../realtime/socket';
import type { AutomationsService } from '../automations/automations.service';
import type {
  AssignLeadDto,
  BulkImportLeadsDto,
  CreateLeadDto,
  CreateLeadNoteDto,
  ListLeadsQuery,
  MergeLeadDto,
  UpdateLeadDto,
} from './leads.dto';
import {
  normalizeLeadPhoneE164,
  upsertSharedLeadSafe,
  type SharedLeadDuplicateStrategy,
} from './sharedLead.utils';

export interface LeadActorContext {
  userId: string;
  role: ActiveRole;
  dashboardTier: DashboardTier;
  tenantCustomerId: string | null;
  ipAddress?: string;
  userAgent?: string;
}

const LEAD_INCLUDE = {
  assignedUser: { select: { id: true, name: true, email: true } },
  createdByUser: { select: { id: true, name: true, email: true } },
  customer: { select: { id: true, companyName: true } },
};

export class LeadsService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly automationsService?: AutomationsService
  ) {}

  private buildAgentOrConditions(actor: LeadActorContext): Prisma.LeadWhereInput[] {
    const conditions: Prisma.LeadWhereInput[] = [{ assignedTo: actor.userId }];
    if (actor.tenantCustomerId) {
      conditions.push({ assignedTo: null, customerId: actor.tenantCustomerId });
    }
    return conditions;
  }

  private resolveScopedCustomerId(
    requestedCustomerId: string | undefined,
    actor: LeadActorContext
  ): string | undefined {
    if (actor.dashboardTier === DASHBOARD_TIERS.SUPER_ADMIN) {
      return requestedCustomerId ?? actor.tenantCustomerId ?? undefined;
    }
    if (!actor.tenantCustomerId) {
      throw new ForbiddenError('Tenant workspace context is required');
    }
    if (requestedCustomerId && requestedCustomerId !== actor.tenantCustomerId) {
      throw new ForbiddenError('Cross-tenant access is forbidden');
    }
    return actor.tenantCustomerId;
  }

  private buildScopedWhere(query: Partial<ListLeadsQuery>, actor: LeadActorContext): Prisma.LeadWhereInput {
    const scopedCustomerId = this.resolveScopedCustomerId(query.customerId, actor);
    const where: Prisma.LeadWhereInput = {
      deletedAt: null,
      ...(scopedCustomerId ? { customerId: scopedCustomerId } : {}),
      ...(query.createdByUserId ? { createdByUserId: query.createdByUserId } : {}),
      ...(query.unassignedOnly ? { assignedTo: null } : {}),
      ...(query.stage ? { stage: query.stage } : {}),
      ...(query.source ? { source: query.source } : {}),
      ...(query.assignedTo ? { assignedTo: query.assignedTo } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { phone: { contains: query.search, mode: 'insensitive' } },
              { phoneNormalized: { contains: query.search, mode: 'insensitive' } },
              { email: { contains: query.search, mode: 'insensitive' } },
              { companyName: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    if (actor.dashboardTier === DASHBOARD_TIERS.AGENT) {
      where.AND = [{ OR: this.buildAgentOrConditions(actor) }];
    }

    return where;
  }

  async list(query: ListLeadsQuery, actor: LeadActorContext) {
    const prisma = this.getPrisma();
    const where = this.buildScopedWhere(query, actor);
    const skip = (query.page - 1) * query.limit;

    const [items, total] = await Promise.all([
      prisma.lead.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { createdAt: 'desc' },
        include: LEAD_INCLUDE,
      }),
      prisma.lead.count({ where }),
    ]);

    return {
      items,
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async create(dto: CreateLeadDto, actor: LeadActorContext) {
    const prisma = this.getPrisma();
    const originCustomerId =
      this.resolveScopedCustomerId(dto.customerId ?? undefined, actor) ?? null;
    if (actor.dashboardTier !== DASHBOARD_TIERS.SUPER_ADMIN && !originCustomerId) {
      throw new ForbiddenError('Tenant workspace context is required');
    }

    let resolvedAssignedTo: string | null =
      actor.dashboardTier === DASHBOARD_TIERS.AGENT ? actor.userId : (dto.assignedTo ?? null);
    if (resolvedAssignedTo && actor.dashboardTier !== DASHBOARD_TIERS.AGENT && originCustomerId) {
      if (typeof (prisma as unknown as { user?: { findFirst?: unknown } }).user?.findFirst === 'function') {
        const targetUser = await prisma.user.findFirst({
          where: { id: resolvedAssignedTo, customerId: originCustomerId, deletedAt: null },
          select: { id: true },
        });
        if (!targetUser) {
          throw new BadRequestError('Assigned user does not belong to this workspace');
        }
      }
    }

    const result = await upsertSharedLeadSafe(
      prisma,
      {
        customerId: originCustomerId,
        createdByUserId: actor.userId,
        assignedTo: resolvedAssignedTo,
        name: dto.name,
        phone: dto.phone,
        email: dto.email ?? null,
        companyName: dto.companyName ?? null,
        country: dto.country ?? null,
        interestedCountry: dto.interestedCountry ?? null,
        source: dto.source,
        stage: dto.stage,
        consentStatus: dto.consentStatus,
        nextFollowupAt: dto.nextFollowupAt ?? null,
        attribution: {
          externalLeadId: dto.externalLeadId ?? null,
          externalCampaignId: dto.externalCampaignId ?? null,
          externalCampaignName: dto.externalCampaignName ?? null,
          externalAdId: dto.externalAdId ?? null,
          externalFormId: dto.externalFormId ?? null,
        },
      },
      'strict_conflict'
    );

    if (result.leadCreated) {
      if (result.lead.customerId) {
        realtimeEmitter.emitToTenant(result.lead.customerId, 'lead:created', result.lead);
        if (this.automationsService) {
          await this.automationsService
            .fireEventTrigger({
              customerId: result.lead.customerId,
              eventType: 'lead.created',
              recipientName: result.lead.name,
              recipientPhone: result.lead.phoneNormalized || result.lead.phone,
              duplicateKey: `lead.created:${result.lead.id}`,
              variables: { name: result.lead.name },
            })
            .catch(() => {});
        }
      } else {
        realtimeEmitter.emitToSuperAdmins('lead:created', result.lead);
      }
    }
    return result.lead;
  }

  async bulkImport(dto: BulkImportLeadsDto, actor: LeadActorContext) {
    const prisma = this.getPrisma();
    const strategyMap: Record<BulkImportLeadsDto['duplicateStrategy'], SharedLeadDuplicateStrategy> = {
      skip: 'skip',
      update: 'update',
      merge: 'merge_preserve',
    };
    const strategy = strategyMap[dto.duplicateStrategy];
    const originCustomerId = this.resolveScopedCustomerId(undefined, actor) ?? null;

    let imported = 0;
    let updated = 0;
    let merged = 0;
    let skipped = 0;
    const duplicates: Array<{ phone: string; existingLeadId: string; name: string }> = [];

    for (const row of dto.leads) {
      const normalizedPhone = normalizeLeadPhoneE164(row.phone);
      if (!normalizedPhone) {
        skipped += 1;
        continue;
      }

      const res = await upsertSharedLeadSafe(
        prisma,
        {
          customerId: originCustomerId,
          createdByUserId: actor.userId,
          name: row.name,
          phone: normalizedPhone,
          email: row.email ?? null,
          companyName: row.companyName ?? null,
          country: row.country ?? null,
          interestedCountry: row.interestedCountry ?? null,
          source: row.source || dto.source || 'CSV Import',
          stage: row.stage ?? 'New',
          consentStatus: row.consentStatus ?? 'Consent_Pending',
          attribution: {
            externalCampaignId: row.externalCampaignId ?? null,
            externalCampaignName: row.externalCampaignName ?? null,
            externalAdId: row.externalAdId ?? null,
            externalFormId: row.externalFormId ?? null,
          },
        },
        strategy
      );

      if (res.action === 'created') imported += 1;
      else if (res.action === 'updated') {
        updated += 1;
        duplicates.push({ phone: normalizedPhone, existingLeadId: res.lead.id, name: res.lead.name });
      } else if (res.action === 'merged') {
        merged += 1;
        duplicates.push({ phone: normalizedPhone, existingLeadId: res.lead.id, name: res.lead.name });
      } else {
        skipped += 1;
        duplicates.push({ phone: normalizedPhone, existingLeadId: res.lead.id, name: res.lead.name });
      }
    }

    if (typeof (prisma as unknown as { importExportJob?: { create?: unknown } }).importExportJob?.create === 'function') {
      await prisma.importExportJob
        .create({
          data: {
            customerId: originCustomerId,
            userId: actor.userId,
            jobType: 'import',
            module: 'leads',
            status: 'completed',
            totalRows: dto.leads.length,
            processedRows: imported + updated + merged,
            failedRows: skipped,
            completedAt: new Date(),
          },
        })
        .catch(() => {});
    }

    if (imported > 0) {
      if (originCustomerId) {
        realtimeEmitter.emitToTenant(originCustomerId, 'lead:bulk_imported', { imported });
      } else {
        realtimeEmitter.emitToSuperAdmins('lead:bulk_imported', { imported });
      }
    }

    return {
      imported,
      updated,
      merged,
      skipped,
      duplicates: duplicates.slice(0, 50),
      total: dto.leads.length,
    };
  }

  private async findScopedLead(id: string, actor: LeadActorContext) {
    const prisma = this.getPrisma();
    const scopedCustomerId = this.resolveScopedCustomerId(undefined, actor);
    const where: Prisma.LeadWhereInput = {
      id,
      deletedAt: null,
      ...(scopedCustomerId ? { customerId: scopedCustomerId } : {}),
      ...(actor.dashboardTier === DASHBOARD_TIERS.AGENT
        ? { OR: this.buildAgentOrConditions(actor) }
        : {}),
    };

    const lead = await prisma.lead.findFirst({ where });
    if (!lead) {
      throw new NotFoundError('Lead not found');
    }
    return lead;
  }

  async update(id: string, dto: UpdateLeadDto, actor: LeadActorContext) {
    const prisma = this.getPrisma();
    await this.findScopedLead(id, actor);
    const phoneNormalized = dto.phone !== undefined ? normalizeLeadPhoneE164(dto.phone) : undefined;
    if (dto.phone !== undefined && !phoneNormalized) {
      throw new BadRequestError('Valid phone number is required');
    }

    const existing = await this.findScopedLead(id, actor);

    const runInTx = async (tx: typeof prisma) => {
      const updated = await tx.lead.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.phone !== undefined ? { phone: phoneNormalized, phoneNormalized } : {}),
          ...(dto.email !== undefined ? { email: dto.email } : {}),
          ...(dto.companyName !== undefined ? { companyName: dto.companyName } : {}),
          ...(dto.country !== undefined ? { country: dto.country } : {}),
          ...(dto.interestedCountry !== undefined ? { interestedCountry: dto.interestedCountry } : {}),
          ...(dto.source !== undefined ? { source: dto.source } : {}),
          ...(dto.stage !== undefined ? { stage: dto.stage } : {}),
          ...(dto.consentStatus !== undefined
            ? {
                consentStatus: dto.consentStatus,
                ...(dto.consentStatus === 'Opted_In' ? { consentDate: new Date() } : {}),
              }
            : {}),
          ...(dto.nextFollowupAt !== undefined ? { nextFollowupAt: dto.nextFollowupAt } : {}),
        },
      });

      if (dto.consentStatus !== undefined && existing.customerId) {
        await tx.contact.updateMany({
          where: {
            leadId: existing.id,
            customerId: existing.customerId,
            deletedAt: null,
            ...(dto.consentStatus !== 'Opted_Out' ? { consentStatus: { not: 'Opted_Out' } } : {}),
          },
          data: { consentStatus: dto.consentStatus },
        });
      }

      return updated;
    };

    if (typeof prisma.$transaction === 'function') {
      return prisma.$transaction((tx) => runInTx(tx as unknown as typeof prisma));
    }
    return runInTx(prisma);
  }

  async claim(id: string, actor: LeadActorContext) {
    const prisma = this.getPrisma();
    const lead = await this.findScopedLead(id, actor);

    if (lead.assignedTo && lead.assignedTo !== actor.userId) {
      throw new ConflictError('Lead is already assigned to another team member');
    }

    return prisma.lead.update({
      where: { id: lead.id },
      data: { assignedTo: actor.userId },
    });
  }

  async assign(id: string, dto: AssignLeadDto, actor: LeadActorContext) {
    const prisma = this.getPrisma();
    const lead = await this.findScopedLead(id, actor);

    if (dto.assignedTo) {
      const targetUser = await prisma.user.findFirst({
        where: {
          id: dto.assignedTo,
          deletedAt: null,
          ...(lead.customerId ? { customerId: lead.customerId } : {}),
        },
        select: { id: true },
      });
      if (!targetUser) {
        throw new BadRequestError('Assigned user not found in this workspace');
      }
    }

    return prisma.lead.update({
      where: { id },
      data: { assignedTo: dto.assignedTo },
    });
  }

  async addNote(id: string, dto: CreateLeadNoteDto, actor: LeadActorContext) {
    const prisma = this.getPrisma();
    const lead = await this.findScopedLead(id, actor);

    return prisma.leadNote.create({
      data: {
        customerId: lead.customerId ?? actor.tenantCustomerId ?? null,
        leadId: lead.id,
        userId: actor.userId,
        content: dto.content,
      },
    });
  }

  async merge(targetId: string, dto: MergeLeadDto, actor: LeadActorContext) {
    if (targetId === dto.sourceLeadId) {
      throw new BadRequestError('Cannot merge a lead with itself');
    }

    const prisma = this.getPrisma();
    const targetLead = await this.findScopedLead(targetId, actor);
    const sourceLead = await this.findScopedLead(dto.sourceLeadId, actor);

    const existingMeta =
      targetLead.attributionMeta &&
      typeof targetLead.attributionMeta === 'object' &&
      !Array.isArray(targetLead.attributionMeta)
        ? (targetLead.attributionMeta as Record<string, unknown>)
        : {};
    const existingMerged = Array.isArray(existingMeta.legacyMergedSources)
      ? (existingMeta.legacyMergedSources as Array<Record<string, unknown>>)
      : [];

    const mergedMeta = {
      ...existingMeta,
      legacyMergedSources: [
        ...existingMerged,
        {
          leadId: sourceLead.id,
          source: sourceLead.source,
          customerId: sourceLead.customerId,
          externalCampaignId: sourceLead.externalCampaignId,
          externalCampaignName: sourceLead.externalCampaignName,
          mergedAt: new Date().toISOString(),
        },
      ],
    } as Prisma.InputJsonValue;

    const now = new Date();
    return prisma.$transaction(async (tx) => {
      await tx.leadNote.updateMany({
        where: { leadId: sourceLead.id },
        data: { leadId: targetLead.id },
      });
      await tx.contact.updateMany({
        where: { leadId: sourceLead.id },
        data: { leadId: targetLead.id },
      });
      await tx.conversation.updateMany({
        where: { leadId: sourceLead.id },
        data: { leadId: targetLead.id },
      });

      await tx.lead.update({
        where: { id: sourceLead.id },
        data: { deletedAt: now },
      });

      const merged = await tx.lead.update({
        where: { id: targetLead.id },
        data: {
          email: targetLead.email ?? sourceLead.email,
          companyName: targetLead.companyName ?? sourceLead.companyName,
          country: targetLead.country ?? sourceLead.country,
          interestedCountry: targetLead.interestedCountry ?? sourceLead.interestedCountry,
          externalCampaignId: targetLead.externalCampaignId ?? sourceLead.externalCampaignId,
          externalCampaignName: targetLead.externalCampaignName ?? sourceLead.externalCampaignName,
          externalAdId: targetLead.externalAdId ?? sourceLead.externalAdId,
          externalFormId: targetLead.externalFormId ?? sourceLead.externalFormId,
          attributionMeta: mergedMeta,
        },
      });

      await tx.auditLog.create({
        data: {
          customerId: targetLead.customerId ?? actor.tenantCustomerId ?? null,
          actorUserId: actor.userId,
          action: 'LEAD_MERGE',
          resourceType: 'Lead',
          resourceId: targetLead.id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          afterState: { mergedFromLeadId: sourceLead.id },
        },
      });

      return merged;
    });
  }

  async softDelete(id: string, actor: LeadActorContext) {
    const prisma = this.getPrisma();
    await this.findScopedLead(id, actor);
    await prisma.lead.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  async exportCsv(query: Partial<ListLeadsQuery>, actor: LeadActorContext): Promise<string> {
    const prisma = this.getPrisma();
    const where = this.buildScopedWhere(query, actor);
    const leads = await prisma.lead.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 5000,
    });

    return buildCsv(
      ['ID', 'Name', 'Phone', 'Email', 'Company', 'Source', 'Campaign', 'Stage', 'ConsentStatus', 'CreatedAt'],
      leads.map((l) => [
        l.id,
        l.name,
        l.phone,
        l.email,
        l.companyName,
        l.source,
        l.externalCampaignName || l.externalCampaignId || '',
        l.stage,
        l.consentStatus,
        l.createdAt instanceof Date ? l.createdAt.toISOString() : l.createdAt,
      ])
    );
  }
}
