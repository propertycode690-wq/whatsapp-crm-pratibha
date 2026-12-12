import crypto from 'node:crypto';
import type { PricingCategory, Prisma, PrismaClient } from '@prisma/client';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from '../../common/errors/AppError';
import { buildPaginationMeta } from '../../common/utils/pagination';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import type {
  ListWalletTxQuery,
  RazorpayVerifyDto,
  RechargeIntentDto,
  UpdateWalletAutomationDto,
  WalletWebhookDto,
} from './wallet.dto';

export interface WalletActorContext {
  userId: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface DeductForMessageInput {
  customerId: string;
  category: PricingCategory;
  quantity?: number;
  campaignId?: string | null;
  note?: string;
  idempotencyKey?: string;
}

export type DeductForMessageResult =
  | {
      ok: true;
      deducted: number;
      unitPrice: number;
      balanceAfter: number;
      alreadyCharged?: boolean;
    }
  | {
      ok: false;
      reason: 'INSUFFICIENT_BALANCE' | 'SPEND_CAP_EXCEEDED' | 'WORKSPACE_NOT_FOUND';
      required: number;
      availableBalance: number;
    };

export interface RefundMessageDeductionInput {
  customerId: string;
  idempotencyKey: string;
  amount: number;
  category?: PricingCategory;
  campaignId?: string | null;
  note?: string;
}

export interface RefundMessageDeductionResult {
  ok: boolean;
  refunded: number;
  alreadyRefunded?: boolean;
  balanceAfter?: number;
}

export class WalletService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async getWalletSummary(customerId: string) {
    const prisma = this.getPrisma();
    const [customer, pricing] = await Promise.all([
      prisma.customer.findFirst({
        where: { id: customerId, deletedAt: null },
        select: {
          id: true,
          companyName: true,
          walletBalance: true,
          reservedBalance: true,
          monthlySpend: true,
          autoRechargeEnabled: true,
          autoRechargeThreshold: true,
          autoRechargeAmount: true,
          monthlySpendCap: true,
          autoPauseOnZero: true,
        },
      }),
      prisma.messagePricing.findMany({
        orderBy: { category: 'asc' },
      }),
    ]);

    if (!customer) {
      throw new NotFoundError('Customer workspace not found');
    }

    const walletBalance = Number(customer.walletBalance);
    const reservedBalance = Number(customer.reservedBalance);
    const availableBalance = Number((walletBalance - reservedBalance).toFixed(4));

    return {
      customerId: customer.id,
      companyName: customer.companyName,
      walletBalance,
      reservedBalance,
      availableBalance,
      monthlySpend: Number(customer.monthlySpend),
      autoRechargeEnabled: customer.autoRechargeEnabled,
      autoRechargeThreshold: Number(customer.autoRechargeThreshold),
      autoRechargeAmount: Number(customer.autoRechargeAmount),
      monthlySpendCap: Number(customer.monthlySpendCap),
      autoPauseOnZero: customer.autoPauseOnZero,
      razorpayConfigured: Boolean(this.env.RAZORPAY_KEY_ID && this.env.RAZORPAY_KEY_SECRET),
      pricing: pricing.map((p) => ({
        category: p.category,
        unitPrice: Number(p.unitPrice),
        description: p.description,
      })),
    };
  }

  async listTransactions(customerId: string, query: ListWalletTxQuery) {
    const prisma = this.getPrisma();
    const where: Prisma.WalletTransactionWhereInput = {
      customerId,
      ...(query.type ? { type: query.type } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.category ? { category: query.category } : {}),
      ...(query.search
        ? {
            OR: [
              { gatewayReference: { contains: query.search, mode: 'insensitive' } },
              { invoiceNumber: { contains: query.search, mode: 'insensitive' } },
              { note: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [items, total] = await Promise.all([
      prisma.walletTransaction.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.walletTransaction.count({ where }),
    ]);

    return {
      items: items.map((tx) => ({
        ...tx,
        unitPrice: tx.unitPrice !== null ? Number(tx.unitPrice) : null,
        amount: Number(tx.amount),
        balanceAfter: Number(tx.balanceAfter),
      })),
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async updateAutomationSettings(
    customerId: string,
    dto: UpdateWalletAutomationDto,
    actor: WalletActorContext
  ) {
    const prisma = this.getPrisma();
    const existing = await prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundError('Customer workspace not found');
    }

    await prisma.$transaction(async (tx) => {
      await tx.customer.update({
        where: { id: customerId },
        data: {
          ...(dto.autoRechargeEnabled !== undefined
            ? { autoRechargeEnabled: dto.autoRechargeEnabled }
            : {}),
          ...(dto.autoRechargeThreshold !== undefined
            ? { autoRechargeThreshold: dto.autoRechargeThreshold.toFixed(4) }
            : {}),
          ...(dto.autoRechargeAmount !== undefined
            ? { autoRechargeAmount: dto.autoRechargeAmount.toFixed(4) }
            : {}),
          ...(dto.monthlySpendCap !== undefined
            ? { monthlySpendCap: dto.monthlySpendCap.toFixed(4) }
            : {}),
          ...(dto.autoPauseOnZero !== undefined ? { autoPauseOnZero: dto.autoPauseOnZero } : {}),
        },
      });

      await tx.auditLog.create({
        data: {
          customerId,
          actorUserId: actor.userId,
          action: 'WALLET_AUTOMATION_UPDATE',
          resourceType: 'Customer',
          resourceId: customerId,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          afterState: dto as Prisma.InputJsonValue,
        },
      });
    });

    return this.getWalletSummary(customerId);
  }

  async createRechargeIntent(customerId: string, dto: RechargeIntentDto) {
    const prisma = this.getPrisma();
    const customer = await prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { id: true, status: true, companyName: true },
    });
    if (!customer) {
      throw new NotFoundError('Customer workspace not found');
    }
    if (customer.status !== 'Active') {
      throw new ForbiddenError('Workspace is not active for wallet recharge');
    }

    const hasRazorpay = Boolean(this.env.RAZORPAY_KEY_ID && this.env.RAZORPAY_KEY_SECRET);
    if (
      (dto.paymentMethod.toLowerCase() === 'razorpay' || this.env.NODE_ENV !== 'test') &&
      !hasRazorpay
    ) {
      throw new BadRequestError(
        'Razorpay payment gateway keys (RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET) are not configured in .env'
      );
    }

    if (hasRazorpay && this.env.RAZORPAY_KEY_ID && this.env.RAZORPAY_KEY_SECRET) {
      const auth = Buffer.from(
        `${this.env.RAZORPAY_KEY_ID}:${this.env.RAZORPAY_KEY_SECRET}`
      ).toString('base64');
      const amountSubunits = Math.round(dto.amount * 100);
      const receipt = `rcg_${customerId.slice(0, 8)}_${Date.now()}`;

      const res = await this.fetchImpl('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: amountSubunits,
          currency: dto.currency.toUpperCase(),
          receipt,
          notes: { customerId, companyName: customer.companyName },
        }),
      });

      const orderPayload = (await res.json().catch(() => ({}))) as {
        id?: string;
        amount?: number;
        currency?: string;
        error?: { description?: string };
      };

      if (!res.ok || !orderPayload.id) {
        throw new BadRequestError(
          orderPayload?.error?.description || 'Failed to create Razorpay order'
        );
      }

      return {
        gateway: 'razorpay',
        keyId: this.env.RAZORPAY_KEY_ID,
        orderId: orderPayload.id,
        gatewayReference: orderPayload.id,
        customerId,
        amount: Number(dto.amount.toFixed(4)),
        amountSubunits: orderPayload.amount ?? amountSubunits,
        currency: orderPayload.currency || dto.currency.toUpperCase(),
        paymentMethod: 'Razorpay',
        status: 'Pending',
        razorpayConfigured: true,
      };
    }

    return {
      gateway: 'simulated',
      gatewayReference: `rcg_${crypto.randomUUID()}`,
      customerId,
      amount: Number(dto.amount.toFixed(4)),
      currency: dto.currency.toUpperCase(),
      paymentMethod: dto.paymentMethod,
      status: 'Pending',
      razorpayConfigured: Boolean(this.env.RAZORPAY_KEY_ID && this.env.RAZORPAY_KEY_SECRET),
    };
  }

  async verifyRazorpayPayment(customerId: string, dto: RazorpayVerifyDto) {
    const secret = this.env.RAZORPAY_KEY_SECRET;
    if (!secret) {
      throw new ForbiddenError('RAZORPAY_KEY_SECRET is not configured');
    }

    const expectedSig = crypto
      .createHmac('sha256', secret)
      .update(`${dto.razorpayOrderId}|${dto.razorpayPaymentId}`)
      .digest('hex');

    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    const providedBuf = Buffer.from(dto.razorpaySignature.trim(), 'utf8');

    if (
      expectedBuf.length !== providedBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
      throw new UnauthorizedError('Invalid Razorpay payment signature');
    }

    return this.processWebhook({
      customerId,
      gatewayReference: dto.razorpayPaymentId,
      amount: dto.amount,
      paymentMethod: 'Razorpay',
      status: 'Success',
      note: `Razorpay order ${dto.razorpayOrderId}`,
    });
  }

  verifyWebhookSignature(
    rawPayload: string,
    signatureHeader: string | undefined,
    provider: 'generic' | 'razorpay' = 'generic'
  ): void {
    const secret =
      provider === 'razorpay'
        ? this.env.RAZORPAY_WEBHOOK_SECRET || this.env.WALLET_WEBHOOK_SECRET
        : this.env.WALLET_WEBHOOK_SECRET || this.env.RAZORPAY_WEBHOOK_SECRET;

    if (!secret) {
      if (this.env.NODE_ENV === 'production') {
        throw new ForbiddenError('WALLET_WEBHOOK_SECRET is not configured');
      }
      return;
    }

    if (!signatureHeader) {
      throw new UnauthorizedError('Missing webhook signature');
    }

    const expectedHex = crypto
      .createHmac('sha256', secret)
      .update(rawPayload)
      .digest('hex');

    const providedHex = signatureHeader.replace(/^sha256=/i, '').trim();
    const expectedBuf = Buffer.from(expectedHex, 'utf8');
    const providedBuf = Buffer.from(providedHex, 'utf8');

    if (
      expectedBuf.length !== providedBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
      throw new UnauthorizedError('Invalid webhook signature');
    }
  }

  async processWebhook(dto: WalletWebhookDto) {
    const prisma = this.getPrisma();
    const existingTx = await prisma.walletTransaction.findUnique({
      where: { gatewayReference: dto.gatewayReference },
    });

    if (existingTx) {
      return {
        idempotent: true,
        transaction: {
          ...existingTx,
          amount: Number(existingTx.amount),
          balanceAfter: Number(existingTx.balanceAfter),
        },
      };
    }

    if (dto.status === 'Failed') {
      const customer = await prisma.customer.findFirst({
        where: { id: dto.customerId, deletedAt: null },
        select: { id: true, walletBalance: true },
      });
      if (!customer) {
        throw new NotFoundError('Customer workspace not found');
      }

      const failedTx = await prisma.walletTransaction.create({
        data: {
          customerId: dto.customerId,
          type: 'Recharge',
          amount: dto.amount.toFixed(4),
          balanceAfter: customer.walletBalance,
          status: 'Failed',
          paymentMethod: dto.paymentMethod,
          gatewayReference: dto.gatewayReference,
          invoiceNumber: dto.invoiceNumber ?? null,
          note: dto.note ?? 'Payment gateway reported failure',
        },
      });
      return {
        idempotent: false,
        transaction: {
          ...failedTx,
          amount: Number(failedTx.amount),
          balanceAfter: Number(failedTx.balanceAfter),
        },
      };
    }

    const createdTx = await prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<Array<{ id: string; walletBalance: string }>>`
        SELECT "id", "walletBalance"
        FROM "Customer"
        WHERE "id" = ${dto.customerId}::uuid AND "deletedAt" IS NULL
        FOR UPDATE
      `;

      const locked = lockedRows[0];
      if (!locked) {
        throw new NotFoundError('Customer workspace not found');
      }

      const currentBalance = Number(locked.walletBalance);
      const nextBalance = Number((currentBalance + dto.amount).toFixed(4));
      if (!Number.isFinite(nextBalance) || nextBalance < 0) {
        throw new BadRequestError('Invalid wallet balance calculation');
      }

      await tx.customer.update({
        where: { id: dto.customerId },
        data: { walletBalance: nextBalance.toFixed(4) },
      });

      return tx.walletTransaction.create({
        data: {
          customerId: dto.customerId,
          type: 'Recharge',
          amount: dto.amount.toFixed(4),
          balanceAfter: nextBalance.toFixed(4),
          status: 'Success',
          paymentMethod: dto.paymentMethod,
          gatewayReference: dto.gatewayReference,
          invoiceNumber: dto.invoiceNumber ?? `INV-${Date.now().toString().slice(-6)}`,
          note: dto.note ?? `Wallet recharge via ${dto.paymentMethod}`,
        },
      });
    });

    return {
      idempotent: false,
      transaction: {
        ...createdTx,
        amount: Number(createdTx.amount),
        balanceAfter: Number(createdTx.balanceAfter),
      },
    };
  }

  async deductForMessage(input: DeductForMessageInput): Promise<DeductForMessageResult> {
    const prisma = this.getPrisma();
    const quantity = Math.max(1, input.quantity ?? 1);

    if (
      input.idempotencyKey &&
      typeof (prisma as unknown as { walletTransaction?: { findUnique?: unknown } })
        .walletTransaction?.findUnique === 'function'
    ) {
      const existingCharge = await prisma.walletTransaction.findUnique({
        where: { gatewayReference: input.idempotencyKey },
      });
      if (existingCharge && existingCharge.status === 'Success') {
        return {
          ok: true,
          deducted: Number(existingCharge.amount),
          unitPrice: Number(existingCharge.unitPrice ?? 0),
          balanceAfter: Number(existingCharge.balanceAfter),
          alreadyCharged: true,
        };
      }
    }

    const pricingRow =
      (await prisma.messagePricing.findUnique({ where: { category: input.category } })) ??
      (await prisma.messagePricing.findUnique({ where: { category: 'Service' } }));

    const unitPrice = pricingRow ? Number(pricingRow.unitPrice) : 0;
    const totalCost = Number((unitPrice * quantity).toFixed(4));

    if (totalCost <= 0) {
      const cust = await prisma.customer.findFirst({
        where: { id: input.customerId, deletedAt: null },
        select: { walletBalance: true },
      });
      if (!cust) {
        return {
          ok: false,
          reason: 'WORKSPACE_NOT_FOUND',
          required: 0,
          availableBalance: 0,
        };
      }
      return {
        ok: true,
        deducted: 0,
        unitPrice: 0,
        balanceAfter: Number(cust.walletBalance),
      };
    }

    return prisma.$transaction(async (tx) => {
      let lockedCustomer:
        | {
            id: string;
            walletBalance: Prisma.Decimal | string | number;
            reservedBalance: Prisma.Decimal | string | number;
            monthlySpend?: Prisma.Decimal | string | number;
            monthlySpendCap?: Prisma.Decimal | string | number;
            autoPauseOnZero?: boolean;
          }
        | undefined;

      if (typeof tx.$queryRaw === 'function') {
        const rows = await tx.$queryRaw<
          Array<{
            id: string;
            walletBalance: string;
            reservedBalance: string;
            monthlySpend: string;
            monthlySpendCap: string;
            autoPauseOnZero: boolean;
          }>
        >`
          SELECT "id", "walletBalance", "reservedBalance", "monthlySpend", "monthlySpendCap", "autoPauseOnZero"
          FROM "Customer"
          WHERE "id" = ${input.customerId}::uuid AND "deletedAt" IS NULL
          FOR UPDATE
        `;
        lockedCustomer = rows[0];
      } else {
        const found = await tx.customer.findFirst({
          where: { id: input.customerId, deletedAt: null },
        });
        lockedCustomer = found ?? undefined;
      }

      if (!lockedCustomer) {
        return {
          ok: false,
          reason: 'WORKSPACE_NOT_FOUND',
          required: totalCost,
          availableBalance: 0,
        };
      }

      const walletBalance = Number(lockedCustomer.walletBalance);
      const reservedBalance = Number(lockedCustomer.reservedBalance ?? 0);
      const availableBalance = Number((walletBalance - reservedBalance).toFixed(4));
      const monthlySpend = Number(lockedCustomer.monthlySpend ?? 0);
      const monthlySpendCap = Number(lockedCustomer.monthlySpendCap ?? 0);
      const autoPauseOnZero = lockedCustomer.autoPauseOnZero ?? true;

      if (autoPauseOnZero && availableBalance < totalCost) {
        await tx.walletTransaction.create({
          data: {
            customerId: input.customerId,
            campaignId: input.campaignId ?? null,
            type: 'Deduction',
            category: input.category,
            quantity,
            unitPrice: unitPrice.toFixed(4),
            amount: totalCost.toFixed(4),
            balanceAfter: walletBalance.toFixed(4),
            status: 'Failed',
            note: input.note
              ? `${input.note} (Insufficient balance)`
              : `Insufficient wallet balance for ${input.category}`,
          },
        });
        return {
          ok: false,
          reason: 'INSUFFICIENT_BALANCE',
          required: totalCost,
          availableBalance,
        };
      }

      if (monthlySpendCap > 0 && monthlySpend + totalCost > monthlySpendCap) {
        await tx.walletTransaction.create({
          data: {
            customerId: input.customerId,
            campaignId: input.campaignId ?? null,
            type: 'Deduction',
            category: input.category,
            quantity,
            unitPrice: unitPrice.toFixed(4),
            amount: totalCost.toFixed(4),
            balanceAfter: walletBalance.toFixed(4),
            status: 'Failed',
            note: 'Monthly spend cap exceeded',
          },
        });
        return {
          ok: false,
          reason: 'SPEND_CAP_EXCEEDED',
          required: totalCost,
          availableBalance,
        };
      }

      const nextBalance = Number((walletBalance - totalCost).toFixed(4));
      const nextMonthlySpend = Number((monthlySpend + totalCost).toFixed(4));

      await tx.customer.update({
        where: { id: input.customerId },
        data: {
          walletBalance: nextBalance.toFixed(4),
          monthlySpend: nextMonthlySpend.toFixed(4),
        },
      });

      await tx.walletTransaction.create({
        data: {
          customerId: input.customerId,
          campaignId: input.campaignId ?? null,
          type: 'Deduction',
          category: input.category,
          quantity,
          unitPrice: unitPrice.toFixed(4),
          amount: totalCost.toFixed(4),
          balanceAfter: nextBalance.toFixed(4),
          status: 'Success',
          ...(input.idempotencyKey ? { gatewayReference: input.idempotencyKey } : {}),
          note: input.note ?? `${input.category} WhatsApp message deduction`,
        },
      });

      return {
        ok: true,
        deducted: totalCost,
        unitPrice,
        balanceAfter: nextBalance,
      };
    });
  }

  /**
   * Idempotently refunds a previously deducted LeadFinder_Search charge when
   * an async scraper job fails or times out.
   */
  async refundSearchDeduction(input: {
    customerId: string;
    searchId: string;
    amount: number;
    note?: string;
  }): Promise<{ ok: boolean; idempotent: boolean; balanceAfter?: number }> {
    const prisma = this.getPrisma();
    const refundAmount = Number(Number(input.amount).toFixed(4));
    if (refundAmount <= 0) {
      return { ok: true, idempotent: false };
    }

    const gatewayReference = `refund:google_search:${input.searchId}`;
    const existing = await prisma.walletTransaction.findUnique({
      where: { gatewayReference },
      select: { id: true, balanceAfter: true },
    });
    if (existing) {
      return { ok: true, idempotent: true, balanceAfter: Number(existing.balanceAfter) };
    }

    return prisma.$transaction(async (tx) => {
      const existingInTx = await tx.walletTransaction.findUnique({
        where: { gatewayReference },
        select: { id: true, balanceAfter: true },
      });
      if (existingInTx) {
        return { ok: true, idempotent: true, balanceAfter: Number(existingInTx.balanceAfter) };
      }

      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`
          SELECT "id" FROM "Customer"
          WHERE "id" = ${input.customerId}::uuid AND "deletedAt" IS NULL
          FOR UPDATE
        `;
      }

      const customer = await tx.customer.findFirst({
        where: { id: input.customerId, deletedAt: null },
        select: { id: true, walletBalance: true, monthlySpend: true },
      });
      if (!customer) {
        return { ok: false, idempotent: false };
      }

      const nextBalance = Number((Number(customer.walletBalance) + refundAmount).toFixed(4));
      const nextMonthlySpend = Math.max(
        0,
        Number((Number(customer.monthlySpend ?? 0) - refundAmount).toFixed(4))
      );

      await tx.customer.update({
        where: { id: input.customerId },
        data: {
          walletBalance: nextBalance.toFixed(4),
          monthlySpend: nextMonthlySpend.toFixed(4),
        },
      });

      await tx.walletTransaction.create({
        data: {
          customerId: input.customerId,
          type: 'Credit',
          category: 'LeadFinder_Search',
          quantity: 1,
          unitPrice: refundAmount.toFixed(4),
          amount: refundAmount.toFixed(4),
          balanceAfter: nextBalance.toFixed(4),
          status: 'Success',
          paymentMethod: 'System Refund',
          gatewayReference,
          note: input.note ?? `Refund for failed Google Scraper search ${input.searchId}`,
        },
      });

      return { ok: true, idempotent: false, balanceAfter: nextBalance };
    });
  }

  async refundMessageDeduction(
    input: RefundMessageDeductionInput
  ): Promise<RefundMessageDeductionResult> {
    const amount = Number(input.amount.toFixed(4));
    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: true, refunded: 0 };
    }

    const prisma = this.getPrisma();
    const refundRef = `${input.idempotencyKey}:refund`;

    if (
      typeof (prisma as unknown as { walletTransaction?: { findUnique?: unknown } })
        .walletTransaction?.findUnique === 'function'
    ) {
      const existingRefund = await prisma.walletTransaction.findUnique({
        where: { gatewayReference: refundRef },
      });
      if (existingRefund) {
        return {
          ok: true,
          refunded: 0,
          alreadyRefunded: true,
          balanceAfter: Number(existingRefund.balanceAfter),
        };
      }
    }

    return prisma.$transaction(async (tx) => {
      let lockedCustomer:
        | {
            id: string;
            walletBalance: Prisma.Decimal | string | number;
            monthlySpend?: Prisma.Decimal | string | number;
          }
        | undefined;

      if (typeof tx.$queryRaw === 'function') {
        const rows = await tx.$queryRaw<
          Array<{
            id: string;
            walletBalance: string;
            monthlySpend: string;
          }>
        >`
          SELECT "id", "walletBalance", "monthlySpend"
          FROM "Customer"
          WHERE "id" = ${input.customerId}::uuid AND "deletedAt" IS NULL
          FOR UPDATE
        `;
        lockedCustomer = rows[0];
      } else {
        const found = await tx.customer.findFirst({
          where: { id: input.customerId, deletedAt: null },
        });
        lockedCustomer = found ?? undefined;
      }

      if (!lockedCustomer) {
        return { ok: false, refunded: 0 };
      }

      const currentBalance = Number(lockedCustomer.walletBalance);
      const currentMonthlySpend = Number(lockedCustomer.monthlySpend ?? 0);
      const nextBalance = Number((currentBalance + amount).toFixed(4));
      const nextMonthlySpend = Number(Math.max(0, currentMonthlySpend - amount).toFixed(4));

      await tx.customer.update({
        where: { id: input.customerId },
        data: {
          walletBalance: nextBalance.toFixed(4),
          monthlySpend: nextMonthlySpend.toFixed(4),
        },
      });

      await tx.walletTransaction.create({
        data: {
          customerId: input.customerId,
          campaignId: input.campaignId ?? null,
          type: 'Credit',
          category: input.category ?? null,
          quantity: 1,
          unitPrice: amount.toFixed(4),
          amount: amount.toFixed(4),
          balanceAfter: nextBalance.toFixed(4),
          status: 'Success',
          gatewayReference: refundRef,
          note: input.note ?? 'Refund for failed WhatsApp message dispatch',
        },
      });

      return {
        ok: true,
        refunded: amount,
        balanceAfter: nextBalance,
      };
    });
  }
}
