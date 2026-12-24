import type { PrismaClient } from '@prisma/client';
import { QuotaExceededError } from '../../common/errors/AppError';
import { getPrismaClient } from '../../config/database';
import { getMonthlyWhatsAppMessagesUsedMap } from '../customers/customers.service';

/**
 * Monthly WhatsApp message quota.
 *
 * Rules
 *  - Only outgoing WhatsApp messages count (not inbound, not internal notes, not Telegram).
 *  - "Used" is the existing calculation (sent/delivered/read in the current UTC month) so the
 *    reported number and the enforced number can never diverge.
 *  - "Reserved" = messages admitted but not yet provider-accepted (queued / in retry). A message
 *    holds at most ONE reservation (UNIQUE messageId), so retries never double-count.
 *  - Admission runs in a transaction that locks the Customer row (SELECT ... FOR UPDATE), so
 *    concurrent requests are serialised and cannot jointly exceed the quota.
 *  - The month rolls over at 00:00 UTC on the 1st (usage queries are bounded by UTC month start).
 *  - Quota is independent of subscription expiry and of wallet balance.
 */

export const QUOTA_WARNING_PERCENT = 80;
export const QUOTA_PAUSE_REASON = 'MONTHLY_QUOTA_EXHAUSTED';
export const QUOTA_EXHAUSTED_MESSAGE = 'Monthly message quota exhausted';
const STALE_RESERVATION_MS = 30 * 60 * 1000;

export type QuotaState = 'ok' | 'warning' | 'exhausted';

export interface QuotaUsage {
  monthlyQuota: number;
  used: number;
  reserved: number;
  remaining: number;
  percentUsed: number;
  state: QuotaState;
  period: string;
  resetsAt: string;
}

export type ReserveResult =
  | { ok: true; alreadyReserved: boolean; usage: QuotaUsage }
  | { ok: false; reason: 'QUOTA_EXHAUSTED' | 'WORKSPACE_NOT_FOUND'; usage: QuotaUsage | null };

export function utcPeriod(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function nextQuotaResetUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

export function computeQuotaUsage(
  monthlyQuota: number,
  used: number,
  reserved: number,
  now: Date = new Date()
): QuotaUsage {
  const quota = Math.max(0, Math.trunc(monthlyQuota));
  const consumed = used + reserved;
  const remaining = Math.max(0, quota - consumed);
  const percentUsed = quota > 0 ? Math.min(100, Math.floor((consumed / quota) * 100)) : 100;
  const state: QuotaState =
    quota > 0 && consumed < quota
      ? percentUsed >= QUOTA_WARNING_PERCENT
        ? 'warning'
        : 'ok'
      : 'exhausted';
  return {
    monthlyQuota: quota,
    used,
    reserved,
    remaining,
    percentUsed,
    state,
    period: utcPeriod(now),
    resetsAt: nextQuotaResetUtc(now).toISOString(),
  };
}

export function quotaExhaustedMessage(usage: QuotaUsage | null): string {
  const detail = usage
    ? ` (${usage.used + usage.reserved} of ${usage.monthlyQuota} used)`
    : '';
  return `${QUOTA_EXHAUSTED_MESSAGE}${detail}. Outgoing WhatsApp messaging is paused until the quota is increased or the next billing month starts.`;
}

type AnyDelegate = Record<string, (...args: never[]) => Promise<unknown>>;

function delegate(prisma: unknown, name: string): AnyDelegate | null {
  const d = (prisma as Record<string, unknown>)[name];
  return d && typeof d === 'object' ? (d as AnyDelegate) : null;
}

export class QuotaService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  /** True when the Prisma client has the reservation model (false only for partial test doubles). */
  private supported(prisma: unknown): boolean {
    return delegate(prisma, 'messageQuotaReservation') !== null && delegate(prisma, 'customer') !== null;
  }

  private async countReserved(
    prisma: PrismaClient,
    customerId: string,
    period: string
  ): Promise<number> {
    return prisma.messageQuotaReservation.count({
      where: { customerId, period, status: 'Reserved' },
    });
  }

  /** Batched count of active in-flight quota reservations per workspace (avoids N+1 queries). */
  async getReservedMap(
    customerIds: string[],
    now: Date = new Date()
  ): Promise<Map<string, number>> {
    const reservedMap = new Map<string, number>();
    const prisma = this.getPrisma();
    if (customerIds.length === 0 || !this.supported(prisma)) return reservedMap;

    const period = utcPeriod(now);
    const model = delegate(prisma, 'messageQuotaReservation');
    if (model && typeof model.groupBy === 'function') {
      const grouped = (await model.groupBy({
        by: ['customerId'],
        where: { customerId: { in: customerIds }, period, status: 'Reserved' },
        _count: { _all: true },
      } as never)) as Array<{ customerId: string; _count: { _all: number } }>;
      for (const row of grouped) {
        if (row.customerId) {
          reservedMap.set(row.customerId, Number(row._count?._all ?? 0));
        }
      }
      return reservedMap;
    }

    if (model && typeof model.findMany === 'function') {
      const rows = (await model.findMany({
        where: { customerId: { in: customerIds }, period, status: 'Reserved' },
        select: { customerId: true },
      } as never)) as Array<{ customerId: string }>;
      for (const row of rows) {
        if (row.customerId) {
          reservedMap.set(row.customerId, (reservedMap.get(row.customerId) ?? 0) + 1);
        }
      }
    }
    return reservedMap;
  }

  async getUsage(customerId: string, now: Date = new Date()): Promise<QuotaUsage | null> {
    const prisma = this.getPrisma();
    if (!delegate(prisma, 'customer') || typeof (prisma.customer as { findFirst?: unknown }).findFirst !== 'function') {
      return null;
    }
    const customer = await prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { monthlyQuota: true },
    });
    if (!customer) return null;
    const usedMap = await getMonthlyWhatsAppMessagesUsedMap(prisma, [customerId], now);
    const reserved = this.supported(prisma)
      ? await this.countReserved(prisma, customerId, utcPeriod(now))
      : 0;
    return computeQuotaUsage(customer.monthlyQuota, usedMap.get(customerId) ?? 0, reserved, now);
  }

  /**
   * Atomically admit one outgoing WhatsApp message against the monthly quota.
   * Idempotent per messageId: a retry of an already-admitted message does not consume again.
   */
  async reserve(customerId: string, messageId: string, now: Date = new Date()): Promise<ReserveResult> {
    const prisma = this.getPrisma();
    if (!this.supported(prisma)) {
      // Partial test double without the reservation model: nothing to enforce against.
      return { ok: true, alreadyReserved: false, usage: computeQuotaUsage(Number.MAX_SAFE_INTEGER, 0, 0, now) };
    }
    const period = utcPeriod(now);

    return prisma.$transaction(async (tx) => {
      let monthlyQuota: number | undefined;
      if (typeof tx.$queryRaw === 'function') {
        const rows = await tx.$queryRaw<Array<{ monthlyQuota: number }>>`
          SELECT "monthlyQuota" FROM "Customer"
          WHERE "id" = ${customerId}::uuid AND "deletedAt" IS NULL
          FOR UPDATE
        `;
        monthlyQuota = rows[0]?.monthlyQuota;
      } else {
        const found = await tx.customer.findFirst({
          where: { id: customerId, deletedAt: null },
          select: { monthlyQuota: true },
        });
        monthlyQuota = found?.monthlyQuota;
      }
      if (monthlyQuota === undefined || monthlyQuota === null) {
        return { ok: false, reason: 'WORKSPACE_NOT_FOUND', usage: null } as ReserveResult;
      }

      const usedMap = await getMonthlyWhatsAppMessagesUsedMap(tx as unknown as PrismaClient, [customerId], now);
      const used = usedMap.get(customerId) ?? 0;
      const reserved = await this.countReserved(tx as unknown as PrismaClient, customerId, period);

      const existing = await tx.messageQuotaReservation.findUnique({ where: { messageId } });
      if (existing && (existing.status === 'Reserved' || existing.status === 'Consumed')) {
        return {
          ok: true,
          alreadyReserved: true,
          usage: computeQuotaUsage(monthlyQuota, used, reserved, now),
        } as ReserveResult;
      }

      if (used + reserved >= monthlyQuota) {
        return {
          ok: false,
          reason: 'QUOTA_EXHAUSTED',
          usage: computeQuotaUsage(monthlyQuota, used, reserved, now),
        } as ReserveResult;
      }

      if (existing) {
        await tx.messageQuotaReservation.update({
          where: { messageId },
          data: { status: 'Reserved', period },
        });
      } else {
        await tx.messageQuotaReservation.create({
          data: { customerId, messageId, period, status: 'Reserved' },
        });
      }
      return {
        ok: true,
        alreadyReserved: false,
        usage: computeQuotaUsage(monthlyQuota, used, reserved + 1, now),
      } as ReserveResult;
    });
  }

  /** Provider accepted the message: it is now counted through the message row itself. */
  async consume(messageId: string): Promise<void> {
    const prisma = this.getPrisma();
    if (!this.supported(prisma)) return;
    await prisma.messageQuotaReservation
      .updateMany({ where: { messageId, status: 'Reserved' }, data: { status: 'Consumed' } })
      .catch(() => {});
  }

  /** Message permanently failed (or was blocked by another restriction): give the slot back. */
  async release(messageId: string): Promise<void> {
    const prisma = this.getPrisma();
    if (!this.supported(prisma)) return;
    await prisma.messageQuotaReservation
      .updateMany({ where: { messageId, status: 'Reserved' }, data: { status: 'Released' } })
      .catch(() => {});
  }

  /** Throws QuotaExceededError when a message cannot be admitted. */
  async assertReserved(customerId: string, messageId: string): Promise<QuotaUsage> {
    const res = await this.reserve(customerId, messageId);
    if (!res.ok) {
      throw new QuotaExceededError(quotaExhaustedMessage(res.usage));
    }
    return res.usage;
  }

  /**
   * Reconciles reservations that outlived their message (worker crash between provider ack and
   * consume, etc.). Returns the number of reservations settled.
   */
  async settleStaleReservations(now: Date = new Date()): Promise<number> {
    const prisma = this.getPrisma();
    if (!this.supported(prisma)) return 0;
    const stale = await prisma.messageQuotaReservation.findMany({
      where: { status: 'Reserved', updatedAt: { lt: new Date(now.getTime() - STALE_RESERVATION_MS) } },
      take: 200,
    });
    let settled = 0;
    for (const row of stale) {
      const msg = await prisma.message.findUnique({
        where: { id: row.messageId },
        select: { status: true },
      });
      if (msg?.status === 'queued') continue; // still legitimately waiting for dispatch / retry
      const next = msg && msg.status !== 'failed' ? 'Consumed' : 'Released';
      const res = await prisma.messageQuotaReservation.updateMany({
        where: { id: row.id, status: 'Reserved' },
        data: { status: next },
      });
      settled += res.count;
    }
    return settled;
  }

  /**
   * Resumes WhatsApp campaigns that were paused because the quota ran out, but only for workspaces
   * that have quota available again (quota raised, or a new UTC month). Atomic status transition
   * (Paused -> Running) plus the per-recipient claim in dispatch prevent duplicate sends.
   */
  async resumeQuotaPausedCampaigns(
    enqueue: (data: { customerId: string; campaignId: string }) => Promise<unknown>,
    customerId?: string,
    now: Date = new Date()
  ): Promise<number> {
    const prisma = this.getPrisma();
    const paused = await prisma.campaign.findMany({
      where: {
        status: 'Paused',
        deletedAt: null,
        channel: 'WhatsApp',
        ...(customerId ? { customerId } : {}),
        stats: { path: ['pauseReason'], equals: QUOTA_PAUSE_REASON },
      },
      select: { id: true, customerId: true, stats: true },
      take: 50,
    });

    let resumed = 0;
    const usageByCustomer = new Map<string, QuotaUsage | null>();
    for (const camp of paused) {
      if (!usageByCustomer.has(camp.customerId)) {
        usageByCustomer.set(camp.customerId, await this.getUsage(camp.customerId, now));
      }
      const usage = usageByCustomer.get(camp.customerId);
      if (!usage || usage.remaining <= 0) continue;

      const claim = await prisma.campaign.updateMany({
        where: { id: camp.id, status: 'Paused' },
        data: { status: 'Running' },
      });
      if (claim.count !== 1) continue;

      const stats = { ...((camp.stats as Record<string, unknown> | null) ?? {}) };
      delete stats.pauseReason;
      delete stats.pauseMessage;
      await prisma.campaign
        .update({ where: { id: camp.id }, data: { stats: stats as never } })
        .catch(() => {});
      await enqueue({ customerId: camp.customerId, campaignId: camp.id }).catch(() => {});
      resumed += 1;
    }
    return resumed;
  }
}
