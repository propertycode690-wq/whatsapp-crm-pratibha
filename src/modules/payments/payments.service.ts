import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { ACTIVE_ROLES } from '../../common/constants/roles';
import { BadRequestError, ConflictError, NotFoundError } from '../../common/errors/AppError';
import { buildPaginationMeta, paginationQuerySchema } from '../../common/utils/pagination';
import { getPrismaClient } from '../../config/database';
import type { OpsActorContext } from '../appointments/appointments.service';
import type { AutomationsService } from '../automations/automations.service';

export const invoiceStatusEnum = z.enum(['Overdue', 'Pending', 'Partially_Paid', 'Paid']);

export const listPaymentsQuerySchema = paginationQuerySchema.extend({
  customerId: z.string().uuid().optional(),
  status: invoiceStatusEnum.optional(),
});

export const paymentIdParamsSchema = z.object({
  id: z.string().uuid('Valid invoice ID is required'),
});

export const createPaymentInvoiceDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    contactId: z.string().uuid().nullable().optional(),
    invoiceNumber: z.string().trim().min(2).max(64),
    clientName: z.string().trim().min(1).max(191),
    phone: z.string().trim().min(6).max(32),
    email: z.string().trim().email().max(191).nullable().optional(),
    totalAmount: z.coerce.number().positive().max(10000000),
    paidAmount: z.coerce.number().min(0).max(10000000).default(0),
    currency: z.string().trim().min(3).max(16).default('USD'),
    dueDate: z.coerce.date(),
  })
  .strict();

export const updatePaymentInvoiceDtoSchema = z
  .object({
    paidAmount: z.coerce.number().min(0).max(10000000).optional(),
    status: invoiceStatusEnum.optional(),
  })
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided',
  });

export class PaymentsService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly automationsService?: AutomationsService
  ) {}

  private resolveCustomerId(dtoCustomerId: string | undefined, actor: OpsActorContext): string {
    const customerId =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? (dtoCustomerId ?? actor.tenantCustomerId)
        : actor.tenantCustomerId;
    if (!customerId) throw new BadRequestError('customerId is required');
    return customerId;
  }

  async list(query: z.infer<typeof listPaymentsQuerySchema>, actor: OpsActorContext) {
    const prisma = this.getPrisma();
    const where: Prisma.PaymentInvoiceWhereInput = {
      ...(actor.tenantCustomerId ? { customerId: actor.tenantCustomerId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? {
            OR: [
              { invoiceNumber: { contains: query.search, mode: 'insensitive' } },
              { clientName: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const skip = (query.page - 1) * query.limit;
    const [items, total] = await Promise.all([
      prisma.paymentInvoice.findMany({ where, skip, take: query.limit, orderBy: { dueDate: 'asc' } }),
      prisma.paymentInvoice.count({ where }),
    ]);
    return {
      items: items.map((inv) => ({
        ...inv,
        totalAmount: Number(inv.totalAmount),
        paidAmount: Number(inv.paidAmount),
        outstandingAmount: Number(inv.outstandingAmount),
      })),
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async create(dto: z.infer<typeof createPaymentInvoiceDtoSchema>, actor: OpsActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);

    if (
      dto.contactId &&
      typeof (prisma as unknown as { contact?: { findFirst?: unknown } }).contact?.findFirst === 'function'
    ) {
      const scopedContact = await prisma.contact.findFirst({
        where: { id: dto.contactId, customerId, deletedAt: null },
        select: { id: true },
      });
      if (!scopedContact) {
        throw new BadRequestError('Contact not found in this workspace');
      }
    }

    const existing = await prisma.paymentInvoice.findUnique({
      where: { customerId_invoiceNumber: { customerId, invoiceNumber: dto.invoiceNumber } },
      select: { id: true },
    });
    if (existing) throw new ConflictError('Invoice number already exists in this workspace');

    const outstanding = Math.max(0, Number((dto.totalAmount - dto.paidAmount).toFixed(4)));
    const status =
      outstanding === 0 ? 'Paid' : dto.paidAmount > 0 ? 'Partially_Paid' : 'Pending';

    const created = await prisma.paymentInvoice.create({
      data: {
        customerId,
        contactId: dto.contactId ?? null,
        invoiceNumber: dto.invoiceNumber,
        clientName: dto.clientName,
        phone: dto.phone,
        email: dto.email ?? null,
        totalAmount: dto.totalAmount.toFixed(4),
        paidAmount: dto.paidAmount.toFixed(4),
        outstandingAmount: outstanding.toFixed(4),
        currency: dto.currency,
        dueDate: dto.dueDate,
        status,
      },
    });

    if (this.automationsService) {
      await this.automationsService
        .handlePaymentEvent({
          customerId,
          invoiceId: created.id,
          invoiceNumber: created.invoiceNumber,
          clientName: created.clientName,
          phone: created.phone,
          eventType: status === 'Paid' ? 'payment.received' : 'payment.due',
          amount: status === 'Paid' ? Number(created.paidAmount) : Number(created.outstandingAmount),
          currency: created.currency,
          dueDate: created.dueDate,
        })
        .catch(() => {});
    }

    return {
      ...created,
      totalAmount: Number(created.totalAmount),
      paidAmount: Number(created.paidAmount),
      outstandingAmount: Number(created.outstandingAmount),
    };
  }

  async update(
    id: string,
    dto: z.infer<typeof updatePaymentInvoiceDtoSchema>,
    actor: OpsActorContext
  ) {
    const prisma = this.getPrisma();
    const existing = await prisma.paymentInvoice.findFirst({
      where: {
        id,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
    });
    if (!existing) throw new NotFoundError('Payment invoice not found');

    const total = Number(existing.totalAmount);
    const nextPaid = dto.paidAmount !== undefined ? Math.min(total, dto.paidAmount) : Number(existing.paidAmount);
    const nextOutstanding = Math.max(0, Number((total - nextPaid).toFixed(4)));
    const nextStatus =
      dto.status ?? (nextOutstanding === 0 ? 'Paid' : nextPaid > 0 ? 'Partially_Paid' : existing.status);

    const updated = await prisma.paymentInvoice.update({
      where: { id },
      data: {
        paidAmount: nextPaid.toFixed(4),
        outstandingAmount: nextOutstanding.toFixed(4),
        status: nextStatus,
      },
    });

    if (this.automationsService) {
      const paymentIncreased = nextPaid > Number(existing.paidAmount);
      if (updated.status === 'Paid' || paymentIncreased) {
        await this.automationsService
          .handlePaymentEvent({
            customerId: updated.customerId,
            invoiceId: updated.id,
            invoiceNumber: updated.invoiceNumber,
            clientName: updated.clientName,
            phone: updated.phone,
            eventType: 'payment.received',
            amount: paymentIncreased ? nextPaid - Number(existing.paidAmount) : Number(updated.paidAmount),
            currency: updated.currency,
            dueDate: updated.dueDate,
          })
          .catch(() => {});
      } else if (updated.status === 'Overdue') {
        await this.automationsService
          .handlePaymentEvent({
            customerId: updated.customerId,
            invoiceId: updated.id,
            invoiceNumber: updated.invoiceNumber,
            clientName: updated.clientName,
            phone: updated.phone,
            eventType: 'payment.due',
            amount: Number(updated.outstandingAmount),
            currency: updated.currency,
            dueDate: updated.dueDate,
          })
          .catch(() => {});
      }
    }

    return {
      ...updated,
      totalAmount: Number(updated.totalAmount),
      paidAmount: Number(updated.paidAmount),
      outstandingAmount: Number(updated.outstandingAmount),
    };
  }
}
