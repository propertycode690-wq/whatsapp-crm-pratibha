import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { CookieOptions } from 'express';
import type { ActiveRole, DashboardTier } from '../../common/constants/roles';
import { ForbiddenError, NotFoundError, SubscriptionExpiredError, UnauthorizedError } from '../../common/errors/AppError';
import {
  hashToken,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from '../../common/utils/jwt';
import { hashPassword, verifyPassword } from '../../common/utils/password';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { isSubscriptionExpired } from '../subscriptions/subscription.utils';
import type { ChangePasswordDto, LoginDto, UpdateProfileDto } from './auth.dto';

export const REFRESH_TOKEN_COOKIE_NAME = 'refresh_token';

export interface RequestMeta {
  ipAddress?: string;
  userAgent?: string;
}

export interface SanitizedUser {
  id: string;
  customerId: string | null;
  name: string;
  email: string;
  role: ActiveRole;
  dashboardTier: DashboardTier;
  status: string;
  country: string | null;
  presenceStatus: string | null;
  lastLoginAt: Date | null;
  customer?: {
    id: string;
    companyName: string;
    planTier: string;
    status: string;
  } | null;
}

export interface AuthSessionResult {
  accessToken: string;
  refreshToken: string;
  user: SanitizedUser;
}

interface UserWithRelations {
  id: string;
  customerId: string | null;
  name: string;
  email: string;
  passwordHash: string;
  status: string;
  country: string | null;
  presenceStatus: string | null;
  lastLoginAt: Date | null;
  deletedAt: Date | null;
  role: {
    code: string;
    dashboardTier: string;
  };
  customer: {
    id: string;
    companyName: string;
    planTier: string;
    status: string;
    deletedAt: Date | null;
    subscriptionExpiresAt?: Date | null;
  } | null;
}

function sanitizeUser(user: UserWithRelations): SanitizedUser {
  return {
    id: user.id,
    customerId: user.customerId,
    name: user.name,
    email: user.email,
    role: user.role.code as ActiveRole,
    dashboardTier: user.role.dashboardTier as DashboardTier,
    status: user.status,
    country: user.country,
    presenceStatus: user.presenceStatus,
    lastLoginAt: user.lastLoginAt,
    customer: user.customer
      ? {
          id: user.customer.id,
          companyName: user.customer.companyName,
          planTier: user.customer.planTier,
          status: user.customer.status,
        }
      : null,
  };
}

export function buildRefreshCookieOptions(env: AppEnv): CookieOptions {
  // Cross-origin HTTPS frontends (e.g., Netlify -> Railway) require SameSite=None + Secure
  // even if NODE_ENV is not set to 'production'.
  const isHttpsDeployment =
    env.NODE_ENV === 'production' ||
    env.APP_PUBLIC_URL.startsWith('https://') ||
    env.CORS_ORIGINS.some((origin) => origin.startsWith('https://'));

  return {
    httpOnly: true,
    secure: isHttpsDeployment,
    sameSite: isHttpsDeployment ? 'none' : 'lax',
    path: `${env.API_PREFIX}/auth`,
    maxAge: env.JWT_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000,
  };
}

export class AuthService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv()
  ) {}

  private refreshExpiresAt(): Date {
    return new Date(Date.now() + this.env.JWT_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000);
  }

  private assertAccountActive(user: UserWithRelations): void {
    if (user.deletedAt || user.status !== 'Active') {
      throw new ForbiddenError('User account is inactive or suspended');
    }
    if (user.customerId) {
      if (!user.customer || user.customer.deletedAt || user.customer.status !== 'Active') {
        throw new ForbiddenError('Workspace is inactive or suspended');
      }
      if (isSubscriptionExpired(user.customer.subscriptionExpiresAt)) {
        throw new SubscriptionExpiredError();
      }
    }
  }

  private issueTokenPair(user: UserWithRelations, familyId: string) {
    const jti = crypto.randomUUID();
    const accessToken = signAccessToken(
      {
        sub: user.id,
        customerId: user.customerId,
        role: user.role.code as ActiveRole,
        dashboardTier: user.role.dashboardTier as DashboardTier,
        email: user.email,
      },
      this.env
    );

    const refreshToken = signRefreshToken(
      {
        sub: user.id,
        familyId,
        jti,
      },
      this.env
    );

    return { accessToken, refreshToken };
  }

  async login(dto: LoginDto, meta: RequestMeta = {}): Promise<AuthSessionResult> {
    const prisma = this.getPrisma();
    const normalizedEmail = dto.email.trim().toLowerCase();

    const user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      include: {
        role: { select: { code: true, dashboardTier: true } },
        customer: {
          select: { id: true, companyName: true, planTier: true, status: true, deletedAt: true, subscriptionExpiresAt: true },
        },
      },
    });

    if (!user || user.deletedAt) {
      throw new UnauthorizedError('Invalid email or password');
    }

    const passwordMatches = await verifyPassword(user.passwordHash, dto.password);
    if (!passwordMatches) {
      throw new UnauthorizedError('Invalid email or password');
    }

    this.assertAccountActive(user);

    const familyId = crypto.randomUUID();
    const { accessToken, refreshToken } = this.issueTokenPair(user, familyId);
    const now = new Date();

    await prisma.$transaction([
      prisma.refreshToken.create({
        data: {
          userId: user.id,
          tokenHash: hashToken(refreshToken),
          familyId,
          expiresAt: this.refreshExpiresAt(),
          ipAddress: meta.ipAddress?.slice(0, 64),
          userAgent: meta.userAgent?.slice(0, 255),
        },
      }),
      prisma.user.update({
        where: { id: user.id },
        data: { lastLoginAt: now },
      }),
      prisma.auditLog.create({
        data: {
          customerId: user.customerId,
          actorUserId: user.id,
          action: 'AUTH_LOGIN',
          resourceType: 'User',
          resourceId: user.id,
          ipAddress: meta.ipAddress?.slice(0, 64),
          userAgent: meta.userAgent?.slice(0, 255),
        },
      }),
    ]);

    return {
      accessToken,
      refreshToken,
      user: sanitizeUser({ ...user, lastLoginAt: now }),
    };
  }

  async refresh(rawRefreshToken: string | undefined, meta: RequestMeta = {}): Promise<AuthSessionResult> {
    if (!rawRefreshToken) {
      throw new UnauthorizedError('Refresh token is required');
    }

    let claims;
    try {
      claims = verifyRefreshToken(rawRefreshToken, this.env);
    } catch {
      throw new UnauthorizedError('Invalid or expired refresh token');
    }

    const prisma = this.getPrisma();
    const stored = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashToken(rawRefreshToken) },
      include: {
        user: {
          include: {
            role: { select: { code: true, dashboardTier: true } },
            customer: {
              select: { id: true, companyName: true, planTier: true, status: true, deletedAt: true, subscriptionExpiresAt: true },
            },
          },
        },
      },
    });

    if (!stored) {
      throw new UnauthorizedError('Refresh token not recognized');
    }

    if (stored.revokedAt !== null) {
      await prisma.refreshToken.updateMany({
        where: { familyId: stored.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      throw new UnauthorizedError('Refresh token reuse detected; session revoked');
    }

    if (stored.expiresAt <= new Date() || stored.userId !== claims.sub) {
      throw new UnauthorizedError('Refresh token expired');
    }

    this.assertAccountActive(stored.user);

    const { accessToken, refreshToken } = this.issueTokenPair(stored.user, stored.familyId);
    const now = new Date();

    await prisma.$transaction([
      prisma.refreshToken.update({
        where: { id: stored.id },
        data: { revokedAt: now },
      }),
      prisma.refreshToken.create({
        data: {
          userId: stored.user.id,
          tokenHash: hashToken(refreshToken),
          familyId: stored.familyId,
          expiresAt: this.refreshExpiresAt(),
          ipAddress: meta.ipAddress?.slice(0, 64),
          userAgent: meta.userAgent?.slice(0, 255),
        },
      }),
    ]);

    return {
      accessToken,
      refreshToken,
      user: sanitizeUser(stored.user),
    };
  }

  async logout(rawRefreshToken: string | undefined): Promise<void> {
    if (!rawRefreshToken) {
      return;
    }

    const prisma = this.getPrisma();
    await prisma.refreshToken.updateMany({
      where: {
        tokenHash: hashToken(rawRefreshToken),
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
      },
    });
  }

  async getMe(userId: string): Promise<SanitizedUser> {
    const prisma = this.getPrisma();
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        role: { select: { code: true, dashboardTier: true } },
        customer: {
          select: { id: true, companyName: true, planTier: true, status: true, deletedAt: true, subscriptionExpiresAt: true },
        },
      },
    });

    if (!user || user.deletedAt) {
      throw new NotFoundError('User not found');
    }

    this.assertAccountActive(user);
    return sanitizeUser(user);
  }

  async updateProfile(userId: string, dto: UpdateProfileDto): Promise<SanitizedUser> {
    const prisma = this.getPrisma();
    const existing = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, deletedAt: true },
    });

    if (!existing || existing.deletedAt) {
      throw new NotFoundError('User not found');
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.country !== undefined ? { country: dto.country } : {}),
        ...(dto.presenceStatus !== undefined ? { presenceStatus: dto.presenceStatus } : {}),
      },
      include: {
        role: { select: { code: true, dashboardTier: true } },
        customer: {
          select: { id: true, companyName: true, planTier: true, status: true, deletedAt: true, subscriptionExpiresAt: true },
        },
      },
    });

    return sanitizeUser(updated);
  }

  async changePassword(
    userId: string,
    dto: ChangePasswordDto,
    meta: RequestMeta = {}
  ): Promise<void> {
    const prisma = this.getPrisma();
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, customerId: true, passwordHash: true, deletedAt: true },
    });

    if (!user || user.deletedAt) {
      throw new NotFoundError('User not found');
    }

    const matches = await verifyPassword(user.passwordHash, dto.currentPassword);
    if (!matches) {
      throw new UnauthorizedError('Current password is incorrect');
    }

    const newHash = await hashPassword(dto.newPassword);
    const now = new Date();

    await prisma.$transaction([
      prisma.user.update({
        where: { id: userId },
        data: { passwordHash: newHash },
      }),
      prisma.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: now },
      }),
      prisma.auditLog.create({
        data: {
          customerId: user.customerId,
          actorUserId: user.id,
          action: 'AUTH_CHANGE_PASSWORD',
          resourceType: 'User',
          resourceId: user.id,
          ipAddress: meta.ipAddress?.slice(0, 64),
          userAgent: meta.userAgent?.slice(0, 255),
        },
      }),
    ]);
  }
}
