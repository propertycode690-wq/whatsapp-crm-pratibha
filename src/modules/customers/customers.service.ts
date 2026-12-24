import crypto from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { BadRequestError, ConflictError, NotFoundError } from '../../common/errors/AppError';
import { buildPaginationMeta } from '../../common/utils/pagination';
import { hashPassword } from '../../common/utils/password';
import { getPrismaClient } from '../../config/database';
import { enqueueCampaignJob } from '../../queues';
import { QuotaService, computeQuotaUsage } from '../quota/quota.service';
import { SubscriptionService } from '../subscriptions/subscription.service';
import {
  buildSubscriptionFields,
  parseIsoDateUtc,
  startOfTodayUtc,
} from '../subscriptions/subscription.utils';
import type {
  CreateCustomerDto,
  RenewSubscriptionDto,
  ListCustomersQuery,
  UpdateCustomerDto,
  UpdateCustomerResellingDto,
  UpdateCustomerStatusDto,
} from './customers.dto';

export interface ActorContext {
  userId: string;
  ipAddress?: string;
  userAgent?: string;
}

export async function getMonthlyWhatsAppMessagesUsedMap(
  prisma: PrismaClient,
  customerIds: string[],
  now: Date = new Date()
): Promise<Map<string, number>> {
  const usageMap = new Map<string, number>();
  if (customerIds.length === 0) return usageMap;
  const msgModel = (prisma as unknown as {
    message?: { groupBy?: (args: unknown) => Promise<Array<{ customerId: string; _count: { _all: number } }>> };
  }).message;
  if (typeof msgModel?.groupBy !== 'function') {
    return usageMap;
  }

  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const grouped = await msgModel.groupBy({
    by: ['customerId'],
    where: {
      customerId: { in: customerIds },
      senderType: { in: ['Agent', 'AI'] },
      isInternalNote: false,
      status: { in: ['sent', 'delivered', 'read'] },
      conversation: { channel: 'WhatsApp' },
      createdAt: { gte: monthStart },
    },
    _count: { _all: true },
  });

  for (const row of grouped) {
    if (row.customerId) {
      usageMap.set(row.customerId, Number(row._count?._all ?? 0));
    }
  }
  return usageMap;
}

export class CustomersService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  async list(query: ListCustomersQuery) {
    const prisma = this.getPrisma();
    const where: Prisma.CustomerWhereInput = {
      deletedAt: null,
      ...(query.status ? { status: query.status } : {}),
      ...(query.planTier ? { planTier: query.planTier } : {}),
      ...(query.search
        ? {
            OR: [
              { companyName: { contains: query.search, mode: 'insensitive' } },
              { contactPerson: { contains: query.search, mode: 'insensitive' } },
              { email: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [items, total] = await Promise.all([
      prisma.customer.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { createdAt: 'desc' },
        include: {
          _count: {
            select: {
              leads: { where: { deletedAt: null } },
              contacts: { where: { deletedAt: null } },
            },
          },
        },
      }),
      prisma.customer.count({ where }),
    ]);

    return {
      items: await (async () => {
        const customerIds = items.map((c) => c.id);
        const [usageMap, reservedMap] = await Promise.all([
          getMonthlyWhatsAppMessagesUsedMap(prisma, customerIds),
          new QuotaService(this.getPrisma).getReservedMap(customerIds).catch(() => new Map<string, number>()),
        ]);
        return items.map((c) => {
          const used = usageMap.get(c.id) ?? 0;
          const reserved = reservedMap.get(c.id) ?? 0;
          return {
            ...c,
            messagesSent: used,
            quota: computeQuotaUsage(c.monthlyQuota, used, reserved),
          };
        });
      })(),
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async getById(id: string) {
    const prisma = this.getPrisma();
    const customer = await prisma.customer.findFirst({
      where: { id, deletedAt: null },
      include: {
        _count: {
          select: {
            leads: { where: { deletedAt: null } },
            contacts: { where: { deletedAt: null } },
          },
        },
      },
    });
    if (!customer) {
      throw new NotFoundError('Customer workspace not found');
    }
    const usageMap = await getMonthlyWhatsAppMessagesUsedMap(prisma, [customer.id]);
    const liveQuota = await new QuotaService(this.getPrisma).getUsage(customer.id).catch(() => null);
    return {
      ...customer,
      messagesSent: usageMap.get(customer.id) ?? 0,
      quota:
        liveQuota ?? computeQuotaUsage(customer.monthlyQuota, usageMap.get(customer.id) ?? 0, 0),
    };
  }

  async create(dto: CreateCustomerDto, actor: ActorContext) {
    const prisma = this.getPrisma();
    const adminEmail = (dto.adminEmail ?? dto.email).trim().toLowerCase();

    if (dto.adminPassword) {
      const existingUser = await prisma.user.findUnique({
        where: { email: adminEmail },
        select: { id: true },
      });
      if (existingUser) {
        throw new ConflictError('A user with this admin email already exists');
      }
    }

    const adminPasswordHash = dto.adminPassword ? await hashPassword(dto.adminPassword) : null;

    const workspaceCode =
      dto.workspaceCode?.trim().toLowerCase() ??
      `${dto.companyName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40) || 'ws'}-${crypto.randomBytes(3).toString('hex')}`;

    const subscriptionData =
      dto.subscriptionDurationMonths !== undefined
        ? buildSubscriptionFields(
            dto.subscriptionStartDate ? parseIsoDateUtc(dto.subscriptionStartDate) : startOfTodayUtc(),
            dto.subscriptionDurationMonths
          )
        : {};

    return prisma.$transaction(async (tx) => {
      const customer = await tx.customer.create({
        data: {
          workspaceCode,
          companyName: dto.companyName,
          contactPerson: dto.contactPerson,
          email: dto.email.trim().toLowerCase(),
          adminEmail,
          phone: dto.phone,
          whatsappNumber: dto.whatsappNumber,
          assignedSoftware: dto.assignedSoftware,
          planTier: dto.planTier,
          industry: dto.industry,
          country: dto.country,
          activeSeats: dto.activeSeats,
          monthlyQuota: dto.monthlyQuota,
          ...subscriptionData,
          ...(dto.contractAmount !== undefined ? { contractAmount: dto.contractAmount } : {}),
        },
      });

      if (adminPasswordHash) {
        const customerAdminRole = await tx.role.findUniqueOrThrow({
          where: { code: 'CUSTOMER_ADMIN' },
        });
        await tx.user.create({
          data: {
            customerId: customer.id,
            roleId: customerAdminRole.id,
            name: dto.contactPerson,
            email: adminEmail,
            passwordHash: adminPasswordHash,
            status: 'Active',
            country: dto.country,
          },
        });
      }

      await tx.auditLog.create({
        data: {
          customerId: customer.id,
          actorUserId: actor.userId,
          action: 'CUSTOMER_CREATE',
          resourceType: 'Customer',
          resourceId: customer.id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          afterState: {
            companyName: customer.companyName,
            planTier: customer.planTier,
            status: customer.status,
            subscriptionExpiresAt: customer.subscriptionExpiresAt?.toISOString() ?? null,
            contractAmount: customer.contractAmount?.toString() ?? null,
          },
        },
      });

      return customer;
    });
  }

  async update(id: string, dto: UpdateCustomerDto, actor: ActorContext) {
    const prisma = this.getPrisma();
    const existing = await this.getById(id);

    const touchesSchedule =
      dto.subscriptionStartDate !== undefined || dto.subscriptionDurationMonths !== undefined;
    let subscriptionData: Record<string, unknown> = {};
    if (touchesSchedule) {
      const duration = dto.subscriptionDurationMonths ?? existing.subscriptionDurationMonths;
      const start = dto.subscriptionStartDate
        ? parseIsoDateUtc(dto.subscriptionStartDate)
        : existing.subscriptionStartDate ?? startOfTodayUtc();
      if (!duration) {
        throw new BadRequestError('subscriptionDurationMonths is required to set a subscription');
      }
      subscriptionData = {
        ...buildSubscriptionFields(start, duration),
        // schedule changed => new expiry event, notifications may fire again
        subscriptionReminderSentAt: null,
        subscriptionExpiredNotifiedAt: null,
      };
    }
    const touchesSubscription = touchesSchedule || dto.contractAmount !== undefined;

    const result = await prisma.$transaction(async (tx) => {
      const updated = await tx.customer.update({
        where: { id },
        data: {
          ...subscriptionData,
          ...(dto.contractAmount !== undefined ? { contractAmount: dto.contractAmount } : {}),
          ...(dto.companyName !== undefined ? { companyName: dto.companyName } : {}),
          ...(dto.contactPerson !== undefined ? { contactPerson: dto.contactPerson } : {}),
          ...(dto.email !== undefined ? { email: dto.email.trim().toLowerCase() } : {}),
          ...(dto.phone !== undefined ? { phone: dto.phone } : {}),
          ...(dto.whatsappNumber !== undefined ? { whatsappNumber: dto.whatsappNumber } : {}),
          ...(dto.assignedSoftware !== undefined ? { assignedSoftware: dto.assignedSoftware } : {}),
          ...(dto.planTier !== undefined ? { planTier: dto.planTier } : {}),
          ...(dto.industry !== undefined ? { industry: dto.industry } : {}),
          ...(dto.country !== undefined ? { country: dto.country } : {}),
          ...(dto.activeSeats !== undefined ? { activeSeats: dto.activeSeats } : {}),
          ...(dto.monthlyQuota !== undefined ? { monthlyQuota: dto.monthlyQuota } : {}),
        },
      });

      await tx.auditLog.create({
        data: {
          customerId: id,
          actorUserId: actor.userId,
          action: 'CUSTOMER_UPDATE',
          resourceType: 'Customer',
          resourceId: id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          beforeState: {
            companyName: existing.companyName,
            planTier: existing.planTier,
            monthlyQuota: existing.monthlyQuota,
          },
          afterState: {
            companyName: updated.companyName,
            planTier: updated.planTier,
            monthlyQuota: updated.monthlyQuota,
          },
        },
      });

      if (touchesSubscription) {
        await tx.auditLog.create({
          data: {
            customerId: id,
            actorUserId: actor.userId,
            action: 'CUSTOMER_SUBSCRIPTION_SET',
            resourceType: 'Customer',
            resourceId: id,
            ipAddress: actor.ipAddress?.slice(0, 64),
            userAgent: actor.userAgent?.slice(0, 255),
            beforeState: {
              subscriptionExpiresAt: existing.subscriptionExpiresAt?.toISOString() ?? null,
              subscriptionDurationMonths: existing.subscriptionDurationMonths ?? null,
              contractAmount: existing.contractAmount?.toString() ?? null,
            },
            afterState: {
              subscriptionExpiresAt: updated.subscriptionExpiresAt?.toISOString() ?? null,
              subscriptionDurationMonths: updated.subscriptionDurationMonths ?? null,
              contractAmount: updated.contractAmount?.toString() ?? null,
            },
          },
        });
      }

      return updated;
    });

    // Raising the quota restores messaging immediately: resume campaigns paused for quota.
    if (dto.monthlyQuota !== undefined && dto.monthlyQuota > existing.monthlyQuota) {
      await new QuotaService(this.getPrisma)
        .resumeQuotaPausedCampaigns((data) => enqueueCampaignJob(data), id)
        .catch(() => 0);
    }
    return result;
  }

  async renewSubscription(id: string, dto: RenewSubscriptionDto, actor: ActorContext) {
    return new SubscriptionService(this.getPrisma).renew(id, dto, actor);
  }

  async subscriptionHistory(id: string) {
    return new SubscriptionService(this.getPrisma).history(id);
  }

  async updateStatus(id: string, dto: UpdateCustomerStatusDto, actor: ActorContext) {
    const prisma = this.getPrisma();
    const existing = await this.getById(id);

    return prisma.$transaction(async (tx) => {
      const updated = await tx.customer.update({
        where: { id },
        data: { status: dto.status },
      });

      await tx.auditLog.create({
        data: {
          customerId: id,
          actorUserId: actor.userId,
          action: 'CUSTOMER_STATUS_UPDATE',
          resourceType: 'Customer',
          resourceId: id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          beforeState: { status: existing.status },
          afterState: { status: updated.status },
        },
      });

      return updated;
    });
  }

  async updateReselling(id: string, dto: UpdateCustomerResellingDto, actor: ActorContext) {
    const prisma = this.getPrisma();
    await this.getById(id);

    return prisma.$transaction(async (tx) => {
      const updated = await tx.customer.update({
        where: { id },
        data: {
          resellingConfig: dto.resellingConfig as Prisma.InputJsonValue,
        },
      });

      await tx.auditLog.create({
        data: {
          customerId: id,
          actorUserId: actor.userId,
          action: 'CUSTOMER_RESELLING_UPDATE',
          resourceType: 'Customer',
          resourceId: id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
        },
      });

      return updated;
    });
  }
}
