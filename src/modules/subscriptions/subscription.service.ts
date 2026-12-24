import type { PrismaClient } from '@prisma/client';
import { NotFoundError, SubscriptionExpiredError } from '../../common/errors/AppError';
import { getPrismaClient } from '../../config/database';
import {
  addMonthsUtc,
  isSubscriptionExpired,
  startOfTodayUtc,
} from './subscription.utils';

export const SUBSCRIPTION_REMINDER_DAYS = 7;
export const SUBSCRIPTION_AUDIT_ACTIONS = [
  'CUSTOMER_SUBSCRIPTION_SET',
  'CUSTOMER_SUBSCRIPTION_RENEW',
];

export interface RenewSubscriptionInput {
  extendMonths: number;
  contractAmount?: number;
}

export interface SubscriptionActor {
  userId: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface ExpirySweepResult {
  expired: number;
  reminders: number;
  sessionsRevoked: number;
}

export class SubscriptionService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  /** Source of truth for API authorization: checks the DB on every call (no stale cache). */
  async assertWorkspaceActive(customerId: string, now: Date = new Date()): Promise<void> {
    const customer = await this.getPrisma().customer.findUnique({
      where: { id: customerId },
      select: { subscriptionExpiresAt: true },
    });
    if (customer && isSubscriptionExpired(customer.subscriptionExpiresAt, now)) {
      throw new SubscriptionExpiredError();
    }
  }

  async renew(customerId: string, input: RenewSubscriptionInput, actor: SubscriptionActor, now: Date = new Date()) {
    const prisma = this.getPrisma();
    const existing = await prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
    });
    if (!existing) throw new NotFoundError('Customer workspace not found');

    const stillActive =
      existing.subscriptionExpiresAt !== null &&
      existing.subscriptionExpiresAt !== undefined &&
      !isSubscriptionExpired(existing.subscriptionExpiresAt, now);

    // Active: extend from the current expiry (no lost time). Expired/none: restart from today.
    const start = stillActive ? existing.subscriptionStartDate ?? startOfTodayUtc(now) : startOfTodayUtc(now);
    const baseExpiry = stillActive ? existing.subscriptionExpiresAt! : startOfTodayUtc(now);
    const newExpiry = addMonthsUtc(baseExpiry, input.extendMonths);
    const durationMonths = stillActive
      ? (existing.subscriptionDurationMonths ?? 0) + input.extendMonths
      : input.extendMonths;

    return prisma.$transaction(async (tx) => {
      const updated = await tx.customer.update({
        where: { id: customerId },
        data: {
          subscriptionStartDate: start,
          subscriptionDurationMonths: durationMonths,
          subscriptionExpiresAt: newExpiry,
          subscriptionStatus: 'Active',
          // New expiry event => reminders/expiry notifications may fire again.
          subscriptionReminderSentAt: null,
          subscriptionExpiredNotifiedAt: null,
          ...(input.contractAmount !== undefined ? { contractAmount: input.contractAmount } : {}),
        },
      });
      await tx.auditLog.create({
        data: {
          customerId,
          actorUserId: actor.userId,
          action: 'CUSTOMER_SUBSCRIPTION_RENEW',
          resourceType: 'Customer',
          resourceId: customerId,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          beforeState: {
            subscriptionExpiresAt: existing.subscriptionExpiresAt?.toISOString() ?? null,
            subscriptionDurationMonths: existing.subscriptionDurationMonths ?? null,
            contractAmount: existing.contractAmount?.toString() ?? null,
          },
          afterState: {
            extendMonths: input.extendMonths,
            subscriptionExpiresAt: newExpiry.toISOString(),
            subscriptionDurationMonths: durationMonths,
            contractAmount: updated.contractAmount?.toString() ?? null,
          },
        },
      });
      return updated;
    });
  }

  async history(customerId: string) {
    const prisma = this.getPrisma();
    const customer = await prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { id: true },
    });
    if (!customer) throw new NotFoundError('Customer workspace not found');
    return prisma.auditLog.findMany({
      where: { customerId, action: { in: SUBSCRIPTION_AUDIT_ACTIONS } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  /**
   * Idempotent maintenance sweep. Safe to run repeatedly and from several instances:
   * each notification is guarded by an atomic "claim" (updateMany on a NULL marker).
   * API authorization never depends on this having run.
   */
  async runExpirySweep(now: Date = new Date()): Promise<ExpirySweepResult> {
    const prisma = this.getPrisma();
    const result: ExpirySweepResult = { expired: 0, reminders: 0, sessionsRevoked: 0 };

    // 1. Expired workspaces
    const expiredList = await prisma.customer.findMany({
      where: { deletedAt: null, subscriptionExpiresAt: { not: null, lte: now } },
      select: { id: true, companyName: true, subscriptionExpiresAt: true },
    });
    for (const c of expiredList) {
      await prisma.customer.updateMany({
        where: { id: c.id, OR: [{ subscriptionStatus: null }, { subscriptionStatus: 'Active' }] },
        data: { subscriptionStatus: 'Expired' },
      });
      const revoked = await prisma.refreshToken.updateMany({
        where: { revokedAt: null, user: { customerId: c.id } },
        data: { revokedAt: now },
      });
      result.sessionsRevoked += revoked.count;

      const claim = await prisma.customer.updateMany({
        where: { id: c.id, subscriptionExpiredNotifiedAt: null },
        data: { subscriptionExpiredNotifiedAt: now },
      });
      if (claim.count === 1) {
        try {
          await prisma.notification.create({
            data: {
              customerId: null,
              targetRole: 'SUPER_ADMIN',
              type: 'SUBSCRIPTION_EXPIRED',
              title: 'Subscription expired',
              message: `${c.companyName} subscription expired on ${c.subscriptionExpiresAt!.toISOString().slice(0, 10)}. Access has been blocked until renewed.`,
              route: '/admin/customers',
            },
          });
          result.expired += 1;
        } catch {
          // Release only our own claim so the next scheduler sweep can retry delivery.
          await prisma.customer
            .updateMany({
              where: { id: c.id, subscriptionExpiredNotifiedAt: now },
              data: { subscriptionExpiredNotifiedAt: null },
            })
            .catch(() => {});
        }
      }
    }

    // 2. Approaching expiry
    const horizon = new Date(now.getTime() + SUBSCRIPTION_REMINDER_DAYS * 24 * 60 * 60 * 1000);
    const expiring = await prisma.customer.findMany({
      where: {
        deletedAt: null,
        subscriptionReminderSentAt: null,
        subscriptionExpiresAt: { gt: now, lte: horizon },
      },
      select: { id: true, companyName: true, subscriptionExpiresAt: true },
    });
    for (const c of expiring) {
      const claim = await prisma.customer.updateMany({
        where: { id: c.id, subscriptionReminderSentAt: null },
        data: { subscriptionReminderSentAt: now },
      });
      if (claim.count !== 1) continue;
      try {
        await prisma.notification.create({
          data: {
            customerId: null,
            targetRole: 'SUPER_ADMIN',
            type: 'SUBSCRIPTION_EXPIRING',
            title: 'Subscription expiring soon',
            message: `${c.companyName} subscription expires on ${c.subscriptionExpiresAt!.toISOString().slice(0, 10)}.`,
            route: '/admin/customers',
          },
        });
        result.reminders += 1;
      } catch {
        // Release only our own claim so the next scheduler sweep can retry delivery.
        await prisma.customer
          .updateMany({
            where: { id: c.id, subscriptionReminderSentAt: now },
            data: { subscriptionReminderSentAt: null },
          })
          .catch(() => {});
      }
    }

    return result;
  }
}
