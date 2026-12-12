import type { Prisma, PrismaClient } from '@prisma/client';
import { ACTIVE_ROLES, type ActiveRole } from '../../common/constants/roles';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../common/errors/AppError';
import { buildPaginationMeta } from '../../common/utils/pagination';
import { hashPassword } from '../../common/utils/password';
import { getPrismaClient } from '../../config/database';
import type {
  CreateUserDto,
  ListUsersQuery,
  UpdateUserDto,
  UpdateUserStatusDto,
} from './users.dto';

export interface UserActorContext {
  userId: string;
  role: ActiveRole;
  tenantCustomerId: string | null;
  ipAddress?: string;
  userAgent?: string;
}

const SAFE_USER_SELECT = {
  id: true,
  customerId: true,
  name: true,
  email: true,
  status: true,
  country: true,
  presenceStatus: true,
  lastLoginAt: true,
  createdAt: true,
  updatedAt: true,
  role: {
    select: {
      code: true,
      dashboardTier: true,
      name: true,
    },
  },
} as const;

export class UsersService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  async list(query: ListUsersQuery, actor: UserActorContext) {
    const prisma = this.getPrisma();
    const scopedCustomerId =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN ? actor.tenantCustomerId : actor.tenantCustomerId;

    const where: Prisma.UserWhereInput = {
      deletedAt: null,
      ...(scopedCustomerId ? { customerId: scopedCustomerId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.role ? { role: { code: query.role } } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { email: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [items, total] = await Promise.all([
      prisma.user.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { createdAt: 'desc' },
        select: SAFE_USER_SELECT,
      }),
      prisma.user.count({ where }),
    ]);

    return {
      items,
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async create(dto: CreateUserDto, actor: UserActorContext) {
    const prisma = this.getPrisma();
    const isSuperAdmin = actor.role === ACTIVE_ROLES.SUPER_ADMIN;

    if (!isSuperAdmin && dto.role === ACTIVE_ROLES.SUPER_ADMIN) {
      throw new ForbiddenError('Only Super Admin can create Super Admin accounts');
    }

    const targetCustomerId = isSuperAdmin ? (dto.customerId ?? actor.tenantCustomerId ?? null) : actor.tenantCustomerId;
    if (dto.role !== ACTIVE_ROLES.SUPER_ADMIN && !targetCustomerId) {
      throw new BadRequestError('customerId is required for workspace users');
    }

    const normalizedEmail = dto.email.trim().toLowerCase();
    const existing = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictError('A user with this email already exists');
    }

    const role = await prisma.role.findUnique({
      where: { code: dto.role },
      select: { id: true },
    });
    if (!role) {
      throw new BadRequestError('Invalid role specified');
    }

    const passwordHash = await hashPassword(dto.password);

    return prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          customerId: targetCustomerId,
          roleId: role.id,
          name: dto.name,
          email: normalizedEmail,
          passwordHash,
          status: 'Active',
          country: dto.country,
        },
        select: SAFE_USER_SELECT,
      });

      await tx.auditLog.create({
        data: {
          customerId: targetCustomerId,
          actorUserId: actor.userId,
          action: 'USER_CREATE',
          resourceType: 'User',
          resourceId: created.id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          afterState: { email: created.email, role: dto.role, customerId: targetCustomerId },
        },
      });

      return created;
    });
  }

  private async findScopedUser(id: string, actor: UserActorContext) {
    const prisma = this.getPrisma();
    const user = await prisma.user.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
      select: {
        id: true,
        customerId: true,
        status: true,
        role: { select: { code: true } },
      },
    });

    if (!user) {
      throw new NotFoundError('User not found');
    }
    return user;
  }

  async update(id: string, dto: UpdateUserDto, actor: UserActorContext) {
    const prisma = this.getPrisma();
    const existing = await this.findScopedUser(id, actor);

    if (actor.role !== ACTIVE_ROLES.SUPER_ADMIN && dto.role === ACTIVE_ROLES.SUPER_ADMIN) {
      throw new ForbiddenError('Only Super Admin can assign Super Admin role');
    }

    let roleId: string | undefined;
    if (dto.role) {
      const role = await prisma.role.findUnique({
        where: { code: dto.role },
        select: { id: true },
      });
      if (!role) {
        throw new BadRequestError('Invalid role specified');
      }
      roleId = role.id;
    }

    return prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(roleId !== undefined ? { roleId } : {}),
          ...(dto.country !== undefined ? { country: dto.country } : {}),
          ...(dto.presenceStatus !== undefined ? { presenceStatus: dto.presenceStatus } : {}),
        },
        select: SAFE_USER_SELECT,
      });

      await tx.auditLog.create({
        data: {
          customerId: existing.customerId,
          actorUserId: actor.userId,
          action: 'USER_UPDATE',
          resourceType: 'User',
          resourceId: id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
        },
      });

      return updated;
    });
  }

  async updateStatus(id: string, dto: UpdateUserStatusDto, actor: UserActorContext) {
    if (id === actor.userId && dto.status === 'Inactive') {
      throw new BadRequestError('You cannot deactivate your own account');
    }

    const prisma = this.getPrisma();
    const existing = await this.findScopedUser(id, actor);

    return prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id },
        data: { status: dto.status },
        select: SAFE_USER_SELECT,
      });

      if (dto.status === 'Inactive') {
        await tx.refreshToken.updateMany({
          where: { userId: id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }

      await tx.auditLog.create({
        data: {
          customerId: existing.customerId,
          actorUserId: actor.userId,
          action: 'USER_STATUS_UPDATE',
          resourceType: 'User',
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

  async softDelete(id: string, actor: UserActorContext) {
    if (id === actor.userId) {
      throw new BadRequestError('You cannot delete your own account');
    }

    const prisma = this.getPrisma();
    const existing = await this.findScopedUser(id, actor);
    const now = new Date();

    await prisma.$transaction([
      prisma.user.update({
        where: { id },
        data: { deletedAt: now, status: 'Inactive' },
      }),
      prisma.refreshToken.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: now },
      }),
      prisma.auditLog.create({
        data: {
          customerId: existing.customerId,
          actorUserId: actor.userId,
          action: 'USER_DELETE',
          resourceType: 'User',
          resourceId: id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
        },
      }),
    ]);
  }
}
