import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { ACTIVE_ROLES, type ActiveRole } from '../../common/constants/roles';
import { BadRequestError, NotFoundError } from '../../common/errors/AppError';
import { buildPaginationMeta, paginationQuerySchema } from '../../common/utils/pagination';
import { getPrismaClient } from '../../config/database';
import type { AutomationsService } from '../automations/automations.service';

export const appointmentStatusEnum = z.enum([
  'Scheduled',
  'Confirmed',
  'Completed',
  'Missed',
  'Rescheduled',
  'Cancelled',
]);

export const listAppointmentsQuerySchema = paginationQuerySchema.extend({
  customerId: z.string().uuid().optional(),
  status: appointmentStatusEnum.optional(),
});

export const appointmentIdParamsSchema = z.object({
  id: z.string().uuid('Valid appointment ID is required'),
});

export const createAppointmentDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    contactId: z.string().uuid().nullable().optional(),
    externalAppointmentId: z.string().trim().max(128).nullable().optional(),
    customerName: z.string().trim().min(1).max(191),
    phone: z.string().trim().min(6).max(32),
    appointmentType: z.string().trim().min(2).max(128),
    counselorName: z.string().trim().max(191).nullable().optional(),
    scheduledDate: z.string().trim().min(4).max(32),
    scheduledTime: z.string().trim().min(2).max(32),
    timezone: z.string().trim().max(64).nullable().optional(),
    source: z.string().trim().min(1).max(64).default('Manual'),
    notes: z.string().trim().max(2000).nullable().optional(),
  })
  .strict();

export const updateAppointmentDtoSchema = z
  .object({
    counselorName: z.string().trim().max(191).nullable().optional(),
    scheduledDate: z.string().trim().min(4).max(32).optional(),
    scheduledTime: z.string().trim().min(2).max(32).optional(),
    status: appointmentStatusEnum.optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
  })
  .strict()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided',
  });

export interface OpsActorContext {
  userId: string;
  role: ActiveRole;
  tenantCustomerId: string | null;
}

export class AppointmentsService {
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

  async list(query: z.infer<typeof listAppointmentsQuerySchema>, actor: OpsActorContext) {
    const prisma = this.getPrisma();
    const where: Prisma.AppointmentWhereInput = {
      ...(actor.tenantCustomerId ? { customerId: actor.tenantCustomerId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? {
            OR: [
              { customerName: { contains: query.search, mode: 'insensitive' } },
              { phone: { contains: query.search, mode: 'insensitive' } },
              { appointmentType: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const skip = (query.page - 1) * query.limit;
    const [items, total] = await Promise.all([
      prisma.appointment.findMany({ where, skip, take: query.limit, orderBy: { createdAt: 'desc' } }),
      prisma.appointment.count({ where }),
    ]);
    return { items, meta: buildPaginationMeta(total, query.page, query.limit) };
  }

  async create(dto: z.infer<typeof createAppointmentDtoSchema>, actor: OpsActorContext) {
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

    const created = await prisma.appointment.create({
      data: {
        customerId,
        contactId: dto.contactId ?? null,
        externalAppointmentId: dto.externalAppointmentId ?? null,
        customerName: dto.customerName,
        phone: dto.phone,
        appointmentType: dto.appointmentType,
        counselorName: dto.counselorName ?? null,
        scheduledDate: dto.scheduledDate,
        scheduledTime: dto.scheduledTime,
        timezone: dto.timezone ?? null,
        source: dto.source,
        notes: dto.notes ?? null,
      },
    });

    if (this.automationsService) {
      await this.automationsService.handleAppointmentBooked(created).catch(() => {});
    }

    return created;
  }

  async update(
    id: string,
    dto: z.infer<typeof updateAppointmentDtoSchema>,
    actor: OpsActorContext
  ) {
    const prisma = this.getPrisma();
    const existing = await prisma.appointment.findFirst({
      where: {
        id,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
    });
    if (!existing) throw new NotFoundError('Appointment not found');

    const prevStatus = existing.status;
    const scheduleChanged =
      (dto.scheduledDate !== undefined && dto.scheduledDate !== existing.scheduledDate) ||
      (dto.scheduledTime !== undefined && dto.scheduledTime !== existing.scheduledTime);

    const nextStatus =
      dto.status ?? (scheduleChanged ? 'Rescheduled' : existing.status);

    const updated = await prisma.appointment.update({
      where: { id },
      data: {
        ...(dto.counselorName !== undefined ? { counselorName: dto.counselorName } : {}),
        ...(dto.scheduledDate !== undefined ? { scheduledDate: dto.scheduledDate } : {}),
        ...(dto.scheduledTime !== undefined ? { scheduledTime: dto.scheduledTime } : {}),
        ...(dto.status !== undefined || scheduleChanged ? { status: nextStatus } : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
      },
    });

    if (this.automationsService) {
      if (updated.status === 'Cancelled' && prevStatus !== 'Cancelled') {
        await this.automationsService.handleAppointmentCancelled(updated).catch(() => {});
      } else if (scheduleChanged || updated.status === 'Rescheduled') {
        await this.automationsService.handleAppointmentRescheduled(updated).catch(() => {});
      }
    }

    return updated;
  }
}
