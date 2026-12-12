import type { PrismaClient } from '@prisma/client';
import { BadRequestError, NotFoundError } from '../../common/errors/AppError';
import { getPrismaClient } from '../../config/database';
import type { AdjustBillingDto, UpdatePricingDto } from './billing.dto';

export interface BillingActorContext {
  userId: string;
  ipAddress?: string;
  userAgent?: string;
}

export class BillingService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  async getOverview() {
    const prisma = this.getPrisma();
    const [customers, pricing, recentTransactions] = await Promise.all([
      prisma.customer.findMany({
        where: { deletedAt: null },
        select: {
          id: true,
          companyName: true,
          planTier: true,
          status: true,
          walletBalance: true,
          reservedBalance: true,
          monthlySpend: true,
          monthlySpendCap: true,
          autoRechargeEnabled: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.messagePricing.findMany({
        orderBy: { category: 'asc' },
      }),
      prisma.walletTransaction.findMany({
        take: 50,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: { select: { id: true, companyName: true } },
        },
      }),
    ]);

    const totals = customers.reduce(
      (acc, c) => {
        const balance = Number(c.walletBalance);
        const reserved = Number(c.reservedBalance);
        const spend = Number(c.monthlySpend);
        acc.totalWalletPool += balance;
        acc.totalReserved += reserved;
        acc.totalMonthlySpend += spend;
        if (balance < 25) acc.lowBalanceCount += 1;
        return acc;
      },
      { totalWalletPool: 0, totalReserved: 0, totalMonthlySpend: 0, lowBalanceCount: 0 }
    );

    return {
      summary: {
        totalCustomers: customers.length,
        totalWalletPool: Number(totals.totalWalletPool.toFixed(4)),
        totalReserved: Number(totals.totalReserved.toFixed(4)),
        totalMonthlySpend: Number(totals.totalMonthlySpend.toFixed(4)),
        lowBalanceCount: totals.lowBalanceCount,
      },
      customers: customers.map((c) => ({
        ...c,
        walletBalance: Number(c.walletBalance),
        reservedBalance: Number(c.reservedBalance),
        monthlySpend: Number(c.monthlySpend),
        monthlySpendCap: Number(c.monthlySpendCap),
      })),
      pricing: pricing.map((p) => ({
        category: p.category,
        unitPrice: Number(p.unitPrice),
        description: p.description,
      })),
      recentTransactions: recentTransactions.map((tx) => ({
        ...tx,
        unitPrice: tx.unitPrice !== null ? Number(tx.unitPrice) : null,
        amount: Number(tx.amount),
        balanceAfter: Number(tx.balanceAfter),
      })),
    };
  }

  async adjustBalance(dto: AdjustBillingDto, actor: BillingActorContext) {
    const prisma = this.getPrisma();

    return prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<
        Array<{ id: string; walletBalance: string; reservedBalance: string }>
      >`
        SELECT "id", "walletBalance", "reservedBalance"
        FROM "Customer"
        WHERE "id" = ${dto.customerId}::uuid AND "deletedAt" IS NULL
        FOR UPDATE
      `;

      const locked = lockedRows[0];
      if (!locked) {
        throw new NotFoundError('Customer workspace not found');
      }

      const currentBalance = Number(locked.walletBalance);
      const reservedBalance = Number(locked.reservedBalance);
      const availableBalance = currentBalance - reservedBalance;

      if (dto.type === 'Debit' && availableBalance < dto.amount) {
        throw new BadRequestError('Insufficient available wallet balance for debit');
      }

      const delta = dto.type === 'Credit' ? dto.amount : -dto.amount;
      const nextBalance = Number((currentBalance + delta).toFixed(4));

      await tx.customer.update({
        where: { id: dto.customerId },
        data: { walletBalance: nextBalance.toFixed(4) },
      });

      const createdTx = await tx.walletTransaction.create({
        data: {
          customerId: dto.customerId,
          actorUserId: actor.userId,
          type: dto.type,
          amount: dto.amount.toFixed(4),
          balanceAfter: nextBalance.toFixed(4),
          status: 'Success',
          paymentMethod: 'Admin Adjustment',
          note: dto.note,
        },
      });

      await tx.auditLog.create({
        data: {
          customerId: dto.customerId,
          actorUserId: actor.userId,
          action: 'BILLING_ADJUST',
          resourceType: 'WalletTransaction',
          resourceId: createdTx.id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          beforeState: { walletBalance: currentBalance },
          afterState: { walletBalance: nextBalance, type: dto.type, amount: dto.amount },
        },
      });

      return {
        ...createdTx,
        amount: Number(createdTx.amount),
        balanceAfter: Number(createdTx.balanceAfter),
      };
    });
  }

  async updatePricing(dto: UpdatePricingDto, actor: BillingActorContext) {
    const prisma = this.getPrisma();

    return prisma.$transaction(async (tx) => {
      const existing = await tx.messagePricing.findUnique({
        where: { category: dto.category },
      });
      if (!existing) {
        throw new NotFoundError(`Pricing category ${dto.category} not found`);
      }

      const updated = await tx.messagePricing.update({
        where: { category: dto.category },
        data: {
          unitPrice: dto.unitPrice.toFixed(4),
          ...(dto.description !== undefined ? { description: dto.description } : {}),
        },
      });

      await tx.auditLog.create({
        data: {
          customerId: null,
          actorUserId: actor.userId,
          action: 'BILLING_PRICING_UPDATE',
          resourceType: 'MessagePricing',
          resourceId: dto.category,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          beforeState: { unitPrice: Number(existing.unitPrice) },
          afterState: { unitPrice: Number(updated.unitPrice) },
        },
      });

      return {
        category: updated.category,
        unitPrice: Number(updated.unitPrice),
        description: updated.description,
      };
    });
  }
}
