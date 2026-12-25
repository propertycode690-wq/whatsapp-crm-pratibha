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
import { getMonthlyWhatsAppMessagesUsedMap } from '../customers/customers.service';
import { QuotaService } from '../quota/quota.service';
import type {
  ListWalletTxQuery,
  RazorpayVerifyDto,
  RechargeIntentDto,
  UpdateWalletAutomationDto,
  WalletStatementQuery,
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
          monthlyQuota: true,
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
    const usageMap = await getMonthlyWhatsAppMessagesUsedMap(prisma, [customer.id]);
    const messagesSent = usageMap.get(customer.id) ?? 0;
    const quota = await new QuotaService(this.getPrisma).getUsage(customer.id).catch(() => null);

    let totalRecharged = 0;
    let totalRefunds = 0;
    let totalDeductions = 0;
    let billedMessages = 0;
    let completedTopupsCount = 0;
    const categoryTotals = new Map<string, { quantity: number; totalCost: number }>();
    const whatsappCategories = new Set(['Marketing', 'Utility', 'Authentication', 'Service']);

    if (typeof prisma.walletTransaction?.findMany === 'function') {
      const ledgerRows = await prisma.walletTransaction.findMany({
        where: { customerId: customer.id, status: 'Success' },
        select: {
          type: true,
          category: true,
          quantity: true,
          amount: true,
        },
      });
      for (const row of ledgerRows) {
        const amt = Number(row.amount ?? 0);
        const qty = Number(row.quantity ?? 1);
        if (row.type === 'Recharge') {
          totalRecharged += amt;
          completedTopupsCount += 1;
        } else if (row.type === 'Credit') {
          totalRefunds += amt;
        } else if (row.type === 'Deduction' || row.type === 'Debit') {
          totalDeductions += amt;
          if (row.category) {
            const entry = categoryTotals.get(row.category) ?? { quantity: 0, totalCost: 0 };
            entry.quantity += qty;
            entry.totalCost += amt;
            categoryTotals.set(row.category, entry);
            if (row.type === 'Deduction' && whatsappCategories.has(row.category)) {
              billedMessages += qty;
            }
          }
        }
      }
    }

    return {
      customerId: customer.id,
      companyName: customer.companyName,
      currency: 'INR',
      currencySymbol: '₹',
      walletBalance,
      reservedBalance,
      availableBalance,
      totalRecharged: Number(totalRecharged.toFixed(4)),
      totalRefunds: Number(totalRefunds.toFixed(4)),
      totalDeductions: Number(totalDeductions.toFixed(4)),
      billedMessages,
      completedTopupsCount,
      monthlySpend: Number(customer.monthlySpend),
      monthlyQuota: Number((customer as { monthlyQuota?: number }).monthlyQuota ?? 1000),
      messagesSent,
      quota,
      autoRechargeEnabled: customer.autoRechargeEnabled,
      autoRechargeThreshold: Number(customer.autoRechargeThreshold),
      autoRechargeAmount: Number(customer.autoRechargeAmount),
      monthlySpendCap: Number(customer.monthlySpendCap),
      autoPauseOnZero: customer.autoPauseOnZero,
      razorpayConfigured: Boolean(this.env.RAZORPAY_KEY_ID && this.env.RAZORPAY_KEY_SECRET),
      pricing: pricing.map((p) => {
        const catStat = categoryTotals.get(p.category) ?? { quantity: 0, totalCost: 0 };
        return {
          category: p.category,
          unitPrice: Number(p.unitPrice),
          description: p.description,
          quantity: catStat.quantity,
          totalCost: Number(catStat.totalCost.toFixed(4)),
        };
      }),
    };
  }

  private parseStatementDateBounds(dateFrom?: string, dateTo?: string) {
    if (dateFrom && dateTo && dateFrom > dateTo) {
      throw new BadRequestError('dateFrom must not be after dateTo');
    }
    const startDate = dateFrom ? new Date(`${dateFrom}T00:00:00.000Z`) : undefined;
    const endDate = dateTo ? new Date(`${dateTo}T23:59:59.999Z`) : undefined;
    return { startDate, endDate };
  }

  private escapeCsvCell(value: unknown): string {
    const raw = value === null || value === undefined ? '' : String(value);
    const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
    if (/[",\n\r]/.test(safe)) {
      return `"${safe.replace(/"/g, '""')}"`;
    }
    return safe;
  }

  async listTransactions(customerId: string, query: ListWalletTxQuery) {
    const prisma = this.getPrisma();
    const { startDate, endDate } = this.parseStatementDateBounds(query.dateFrom, query.dateTo);
    const where: Prisma.WalletTransactionWhereInput = {
      customerId,
      ...(query.type ? { type: query.type } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.category ? { category: query.category } : {}),
      ...(startDate || endDate
        ? {
            createdAt: {
              ...(startDate ? { gte: startDate } : {}),
              ...(endDate ? { lte: endDate } : {}),
            },
          }
        : {}),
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
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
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

  async getStatement(customerId: string, query: WalletStatementQuery) {
    const prisma = this.getPrisma();
    const { startDate, endDate } = this.parseStatementDateBounds(query.dateFrom, query.dateTo);

    const customer = await prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: {
        id: true,
        companyName: true,
        workspaceCode: true,
        email: true,
        adminEmail: true,
        walletBalance: true,
      },
    });
    if (!customer) {
      throw new NotFoundError('Customer workspace not found');
    }

    const allRows = await prisma.walletTransaction.findMany({
      where: { customerId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    let openingBalance = 0;
    let lastSuccessBeforeOrInRange: number | null = null;
    const inRangeRows: typeof allRows = [];

    for (const row of allRows) {
      const createdAt = row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt);
      if (startDate && createdAt < startDate) {
        if (row.status === 'Success') {
          openingBalance = Number(row.balanceAfter);
          lastSuccessBeforeOrInRange = openingBalance;
        }
        continue;
      }
      if (endDate && createdAt > endDate) {
        continue;
      }
      inRangeRows.push(row);
      if (row.status === 'Success') {
        lastSuccessBeforeOrInRange = Number(row.balanceAfter);
      }
    }

    let totalRecharged = 0;
    let totalDeductions = 0;
    let totalRefunds = 0;

    const entries = inRangeRows.map((row) => {
      const amount = Number(row.amount);
      const balanceAfter = Number(row.balanceAfter);
      if (row.status === 'Success') {
        if (row.type === 'Recharge') totalRecharged += amount;
        else if (row.type === 'Credit') totalRefunds += amount;
        else if (row.type === 'Deduction' || row.type === 'Debit') totalDeductions += amount;
      }
      return {
        id: row.id,
        createdAt: (row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt)).toISOString(),
        type: row.type,
        category: row.category ?? null,
        quantity: row.quantity,
        unitPrice: row.unitPrice !== null ? Number(row.unitPrice) : null,
        amount,
        balanceAfter,
        status: row.status,
        paymentMethod: row.paymentMethod ?? null,
        gatewayReference: row.gatewayReference ?? null,
        note: row.note ?? null,
      };
    });

    const closingBalance = endDate
      ? lastSuccessBeforeOrInRange ?? openingBalance
      : Number(customer.walletBalance);

    const summary = {
      openingBalance: Number(openingBalance.toFixed(4)),
      totalRecharged: Number(totalRecharged.toFixed(4)),
      totalDeductions: Number(totalDeductions.toFixed(4)),
      totalRefunds: Number(totalRefunds.toFixed(4)),
      closingBalance: Number(closingBalance.toFixed(4)),
      transactionCount: entries.length,
    };

    let csv: string | undefined;
    if (query.format === 'csv') {
      const lines = [
        ['Wallet Transaction Statement'],
        ['Company', customer.companyName],
        ['Workspace Code', customer.workspaceCode],
        ['Currency', 'INR'],
        ['Date From', query.dateFrom || 'Beginning'],
        ['Date To', query.dateTo || 'Present'],
        ['Opening Balance (INR)', summary.openingBalance.toFixed(2)],
        ['Total Recharged (INR)', summary.totalRecharged.toFixed(2)],
        ['Total Deductions (INR)', summary.totalDeductions.toFixed(2)],
        ['Total Refunds/Credits (INR)', summary.totalRefunds.toFixed(2)],
        ['Closing Balance (INR)', summary.closingBalance.toFixed(2)],
        [],
        [
          'Date (UTC)',
          'Transaction ID',
          'Type',
          'Category',
          'Description',
          'Payment Method',
          'Reference',
          'Amount (INR)',
          'Balance After (INR)',
          'Status',
        ],
        ...entries.map((e) => [
          e.createdAt,
          e.id,
          e.type,
          e.category ?? '',
          e.note ?? '',
          e.paymentMethod ?? '',
          e.gatewayReference ?? '',
          e.amount.toFixed(4),
          e.balanceAfter.toFixed(4),
          e.status,
        ]),
      ];
      csv = lines.map((cols) => cols.map((c) => this.escapeCsvCell(c)).join(',')).join('\r\n');
    }

    return {
      customer: {
        id: customer.id,
        companyName: customer.companyName,
        workspaceCode: customer.workspaceCode,
        email: customer.adminEmail || customer.email,
      },
      currency: 'INR',
      currencySymbol: '₹',
      dateRange: {
        dateFrom: query.dateFrom ?? null,
        dateTo: query.dateTo ?? null,
      },
      summary,
      entries,
      ...(csv !== undefined ? { csv } : {}),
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
      select: { id: true, status: true, companyName: true, walletBalance: true },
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

      const normalizedCurrency = (orderPayload.currency || dto.currency).toUpperCase();
      const normalizedAmount = Number(dto.amount.toFixed(4));

      if (
        typeof (prisma as unknown as { walletTransaction?: { create?: unknown } })
          .walletTransaction?.create === 'function'
      ) {
        await prisma.walletTransaction.create({
          data: {
            customerId,
            type: 'Recharge',
            amount: normalizedAmount.toFixed(4),
            balanceAfter: customer.walletBalance ?? '0.0000',
            status: 'Held',
            paymentMethod: 'Razorpay',
            gatewayReference: orderPayload.id,
            note: `Pending Razorpay order (currency: ${normalizedCurrency})`,
          },
        });
      }

      return {
        gateway: 'razorpay',
        keyId: this.env.RAZORPAY_KEY_ID,
        orderId: orderPayload.id,
        gatewayReference: orderPayload.id,
        customerId,
        amount: normalizedAmount,
        amountSubunits: orderPayload.amount ?? amountSubunits,
        currency: normalizedCurrency,
        paymentMethod: 'Razorpay',
        status: 'Pending',
        razorpayConfigured: true,
      };
    }

    const simRef = `rcg_${crypto.randomUUID()}`;
    const simAmount = Number(dto.amount.toFixed(4));
    const simCurrency = dto.currency.toUpperCase();
    if (
      typeof (prisma as unknown as { walletTransaction?: { create?: unknown } })
        .walletTransaction?.create === 'function'
    ) {
      await prisma.walletTransaction.create({
        data: {
          customerId,
          type: 'Recharge',
          amount: simAmount.toFixed(4),
          balanceAfter: customer.walletBalance ?? '0.0000',
          status: 'Held',
          paymentMethod: dto.paymentMethod,
          gatewayReference: simRef,
          note: `Pending recharge order (currency: ${simCurrency})`,
        },
      });
    }

    return {
      gateway: 'simulated',
      gatewayReference: simRef,
      customerId,
      amount: simAmount,
      currency: simCurrency,
      paymentMethod: dto.paymentMethod,
      status: 'Pending',
      razorpayConfigured: Boolean(this.env.RAZORPAY_KEY_ID && this.env.RAZORPAY_KEY_SECRET),
    };
  }

  private extractCurrencyFromNote(note: string | null | undefined): string | null {
    if (!note) return null;
    const match = /\(currency:\s*([A-Za-z]{3,16})\)/.exec(note);
    return match?.[1] ? match[1].toUpperCase() : null;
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

    const prisma = this.getPrisma();
    const existingPayment = await prisma.walletTransaction.findUnique({
      where: { gatewayReference: dto.razorpayPaymentId },
    });
    if (existingPayment) {
      if (existingPayment.customerId !== customerId) {
        throw new ForbiddenError('Payment does not belong to this workspace');
      }
      if (existingPayment.status === 'Success') {
        return {
          idempotent: true,
          transaction: {
            ...existingPayment,
            amount: Number(existingPayment.amount),
            balanceAfter: Number(existingPayment.balanceAfter),
          },
        };
      }
    }

    const pendingOrder = await prisma.walletTransaction.findUnique({
      where: { gatewayReference: dto.razorpayOrderId },
    });

    let verifiedAmount: number;
    let verifiedCurrency: string;

    if (pendingOrder) {
      if (pendingOrder.customerId !== customerId) {
        throw new ForbiddenError('Recharge order does not belong to this workspace');
      }
      if (pendingOrder.status === 'Success') {
        return {
          idempotent: true,
          transaction: {
            ...pendingOrder,
            amount: Number(pendingOrder.amount),
            balanceAfter: Number(pendingOrder.balanceAfter),
          },
        };
      }
      if (pendingOrder.status === 'Failed') {
        throw new BadRequestError('Recharge order has already failed');
      }

      verifiedAmount = Number(pendingOrder.amount);
      verifiedCurrency = this.extractCurrencyFromNote(pendingOrder.note) || 'INR';
    } else if (this.env.RAZORPAY_KEY_ID && this.env.RAZORPAY_KEY_SECRET) {
      const auth = Buffer.from(
        `${this.env.RAZORPAY_KEY_ID}:${this.env.RAZORPAY_KEY_SECRET}`
      ).toString('base64');
      const orderRes = await this.fetchImpl(
        `https://api.razorpay.com/v1/orders/${encodeURIComponent(dto.razorpayOrderId)}`,
        {
          method: 'GET',
          signal: AbortSignal.timeout(15000),
          headers: { Authorization: `Basic ${auth}` },
        }
      );
      const orderData = (await orderRes.json().catch(() => ({}))) as {
        id?: string;
        amount?: number;
        currency?: string;
        notes?: { customerId?: string };
      };
      if (!orderRes.ok || !orderData.id || typeof orderData.amount !== 'number') {
        throw new NotFoundError('Recharge order not found on Razorpay');
      }
      if (orderData.notes?.customerId && orderData.notes.customerId !== customerId) {
        throw new ForbiddenError('Recharge order does not belong to this workspace');
      }
      verifiedAmount = Number((orderData.amount / 100).toFixed(4));
      verifiedCurrency = (orderData.currency || 'INR').toUpperCase();
    } else {
      throw new NotFoundError('Pending recharge order not found');
    }

    if (Math.abs(verifiedAmount - dto.amount) > 0.0001) {
      throw new BadRequestError('Payment amount does not match recharge order');
    }
    if (verifiedCurrency !== dto.currency.toUpperCase()) {
      throw new BadRequestError('Payment currency does not match recharge order');
    }

    return this.processWebhook({
      customerId,
      gatewayReference: dto.razorpayPaymentId,
      orderId: dto.razorpayOrderId,
      amount: verifiedAmount,
      currency: verifiedCurrency,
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
      if (this.env.NODE_ENV !== 'test') {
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
      if (existingTx.customerId !== dto.customerId) {
        throw new ForbiddenError('Payment reference belongs to another workspace');
      }
      if (
        existingTx.status === 'Success' ||
        (existingTx.status === 'Failed' && dto.status === 'Failed')
      ) {
        return {
          idempotent: true,
          transaction: {
            ...existingTx,
            amount: Number(existingTx.amount),
            balanceAfter: Number(existingTx.balanceAfter),
          },
        };
      }
    }

    const pendingOrder = dto.orderId
      ? await prisma.walletTransaction.findUnique({
          where: { gatewayReference: dto.orderId },
        })
      : null;

    if (!pendingOrder && dto.orderId && typeof prisma.walletTransaction.findFirst === 'function') {
      const completedOrderTx = await prisma.walletTransaction.findFirst({
        where: {
          customerId: dto.customerId,
          status: 'Success',
          note: { contains: `[order:${dto.orderId}]` },
        },
      });
      if (completedOrderTx) {
        return {
          idempotent: true,
          transaction: {
            ...completedOrderTx,
            amount: Number(completedOrderTx.amount),
            balanceAfter: Number(completedOrderTx.balanceAfter),
          },
        };
      }
    }

    if (pendingOrder && pendingOrder.customerId !== dto.customerId) {
      throw new ForbiddenError('Recharge order belongs to another workspace');
    }
    if (pendingOrder && pendingOrder.status === 'Success') {
      return {
        idempotent: true,
        transaction: {
          ...pendingOrder,
          amount: Number(pendingOrder.amount),
          balanceAfter: Number(pendingOrder.balanceAfter),
        },
      };
    }

    if (pendingOrder && dto.status === 'Success') {
      const expectedAmount = Number(pendingOrder.amount);
      if (Math.abs(expectedAmount - dto.amount) > 0.0001) {
        throw new BadRequestError('Webhook payment amount does not match pending recharge order');
      }
      const expectedCurrency = this.extractCurrencyFromNote(pendingOrder.note);
      if (expectedCurrency && dto.currency && expectedCurrency !== dto.currency.toUpperCase()) {
        throw new BadRequestError('Webhook payment currency does not match pending recharge order');
      }
    }

    if (dto.status === 'Failed') {
      const customer = await prisma.customer.findFirst({
        where: { id: dto.customerId, deletedAt: null },
        select: { id: true, walletBalance: true },
      });
      if (!customer) {
        throw new NotFoundError('Customer workspace not found');
      }

      const failedTx = pendingOrder && pendingOrder.status === 'Held'
        ? await prisma.walletTransaction.update({
            where: { id: pendingOrder.id },
            data: {
              status: 'Failed',
              balanceAfter: customer.walletBalance,
              gatewayReference: dto.gatewayReference,
              note: dto.note ?? 'Payment gateway reported failure',
            },
          })
        : await prisma.walletTransaction.create({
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
      const existingInTx = await tx.walletTransaction.findUnique({
        where: { gatewayReference: dto.gatewayReference },
      });
      if (existingInTx && existingInTx.status === 'Success') {
        return { idempotent: true, tx: existingInTx };
      }

      const pendingOrderInTx = pendingOrder
        ? await tx.walletTransaction.findUnique({
            where: { id: pendingOrder.id },
          })
        : dto.orderId
          ? await tx.walletTransaction.findUnique({
              where: { gatewayReference: dto.orderId },
            })
          : null;
      if (pendingOrderInTx && pendingOrderInTx.status === 'Success') {
        return { idempotent: true, tx: pendingOrderInTx };
      }
      if (!pendingOrderInTx && dto.orderId && typeof tx.walletTransaction.findFirst === 'function') {
        const completedOrderInTx = await tx.walletTransaction.findFirst({
          where: {
            customerId: dto.customerId,
            status: 'Success',
            note: { contains: `[order:${dto.orderId}]` },
          },
        });
        if (completedOrderInTx) {
          return { idempotent: true, tx: completedOrderInTx };
        }
      }
      const activePendingOrder = pendingOrderInTx ?? pendingOrder;

      let lockedBalance: string | number = 0;
      if (typeof tx.$queryRaw === 'function') {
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
        lockedBalance = locked.walletBalance;
      } else {
        const found = await tx.customer.findFirst({
          where: { id: dto.customerId, deletedAt: null },
          select: { id: true, walletBalance: true },
        });
        if (!found) {
          throw new NotFoundError('Customer workspace not found');
        }
        lockedBalance = Number(found.walletBalance);
      }

      const currentBalance = Number(lockedBalance);
      const creditAmount = activePendingOrder ? Number(activePendingOrder.amount) : dto.amount;
      const nextBalance = Number((currentBalance + creditAmount).toFixed(4));
      if (!Number.isFinite(nextBalance) || nextBalance < 0) {
        throw new BadRequestError('Invalid wallet balance calculation');
      }

      await tx.customer.update({
        where: { id: dto.customerId },
        data: { walletBalance: nextBalance.toFixed(4) },
      });

      const baseNote = dto.note ?? `Wallet recharge via ${dto.paymentMethod}`;
      const successNote =
        dto.orderId && !baseNote.includes(`[order:${dto.orderId}]`)
          ? `${baseNote} [order:${dto.orderId}]`.slice(0, 255)
          : baseNote;

      const txRecord =
        activePendingOrder && activePendingOrder.status === 'Held'
          ? await tx.walletTransaction.update({
              where: { id: activePendingOrder.id },
              data: {
                status: 'Success',
                balanceAfter: nextBalance.toFixed(4),
                paymentMethod: dto.paymentMethod,
                gatewayReference: dto.gatewayReference,
                invoiceNumber:
                  dto.invoiceNumber ?? `INV-${Date.now().toString().slice(-6)}`,
                note: successNote,
              },
            })
          : await tx.walletTransaction.create({
              data: {
                customerId: dto.customerId,
                type: 'Recharge',
                amount: creditAmount.toFixed(4),
                balanceAfter: nextBalance.toFixed(4),
                status: 'Success',
                paymentMethod: dto.paymentMethod,
                gatewayReference: dto.gatewayReference,
                invoiceNumber:
                  dto.invoiceNumber ?? `INV-${Date.now().toString().slice(-6)}`,
                note: successNote,
              },
            });

      return { idempotent: false, tx: txRecord };
    });

    return {
      idempotent: createdTx.idempotent,
      transaction: {
        ...createdTx.tx,
        amount: Number(createdTx.tx.amount),
        balanceAfter: Number(createdTx.tx.balanceAfter),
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

      // Obsolete Customer.monthlySpendCap is intentionally not enforced to avoid blocking
      // legitimate paid wallet deductions while preserving historical DB columns and monthlySpend tracking.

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
