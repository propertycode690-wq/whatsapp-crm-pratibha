import type { Prisma, PrismaClient } from '@prisma/client';
import { ACTIVE_ROLES, DASHBOARD_TIERS, type ActiveRole, type DashboardTier } from '../../common/constants/roles';
import { NotFoundError } from '../../common/errors/AppError';
import { buildPaginationMeta } from '../../common/utils/pagination';
import { getPrismaClient } from '../../config/database';
import type { ListNotificationsQuery } from './notifications.dto';

export interface NotificationActorContext {
  userId: string;
  role: ActiveRole;
  dashboardTier: DashboardTier;
  tenantCustomerId: string | null;
}

export class NotificationsService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  private buildScopeWhere(actor: NotificationActorContext): Prisma.NotificationWhereInput {
    const allowedTargetRoles =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? ['ALL', 'SUPER_ADMIN']
        : actor.dashboardTier === DASHBOARD_TIERS.CUSTOMER_ADMIN
        ? ['ALL', 'ADMIN', 'CUSTOMER_ADMIN']
        : ['ALL', 'AGENT', 'CUSTOMER_SUPPORT', 'SUPPORT'];

    return {
      ...(actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : { customerId: null }
        : { customerId: actor.tenantCustomerId }),
      OR: [{ userId: null }, { userId: actor.userId }],
      targetRole: { in: allowedTargetRoles },
    };
  }

  async list(query: ListNotificationsQuery, actor: NotificationActorContext) {
    const prisma = this.getPrisma();
    const baseWhere = this.buildScopeWhere(actor);
    const where: Prisma.NotificationWhereInput = {
      ...baseWhere,
      ...(query.unreadOnly ? { isRead: false } : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [items, total, unreadCount] = await Promise.all([
      prisma.notification.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.notification.count({ where }),
      prisma.notification.count({ where: { ...baseWhere, isRead: false } }),
    ]);

    return {
      items,
      unreadCount,
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async markAsRead(id: string, actor: NotificationActorContext) {
    const prisma = this.getPrisma();
    const scopeWhere = this.buildScopeWhere(actor);
    const existing = await prisma.notification.findFirst({
      where: { id, ...scopeWhere },
      select: { id: true },
    });

    if (!existing) {
      throw new NotFoundError('Notification not found');
    }

    return prisma.notification.update({
      where: { id },
      data: { isRead: true },
    });
  }

  async markAllAsRead(actor: NotificationActorContext) {
    const prisma = this.getPrisma();
    const scopeWhere = this.buildScopeWhere(actor);
    const result = await prisma.notification.updateMany({
      where: { ...scopeWhere, isRead: false },
      data: { isRead: true },
    });
    return { updatedCount: result.count };
  }
}
