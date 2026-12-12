import type { PricingCategory, Prisma, PrismaClient } from '@prisma/client';
import { ACTIVE_ROLES, type ActiveRole } from '../../common/constants/roles';
import { BadRequestError, NotFoundError } from '../../common/errors/AppError';
import { buildPaginationMeta } from '../../common/utils/pagination';
import { getPrismaClient } from '../../config/database';
import { enqueueAutomationJob, type AutomationRunJobData } from '../../queues';
import type { WhatsAppDispatchService } from '../whatsapp/whatsappDispatch.service';
import type {
  CreateAutomationDto,
  ListAutomationsQuery,
  TestAutomationDto,
  UpdateAutomationDto,
} from './automations.dto';

export interface AutomationActorContext {
  userId: string;
  role: ActiveRole;
  tenantCustomerId: string | null;
}

export const SUPPORTED_AUTOMATION_EVENTS = [
  'appointment.booked',
  'appointment.reminder',
  'appointment.day_reminder',
  'appointment.rescheduled',
  'appointment.cancelled',
  'payment.due',
  'payment.received',
  'birthday',
  'lead.created',
  'external.event',
] as const;

export type AutomationEventType = (typeof SUPPORTED_AUTOMATION_EVENTS)[number] | string;

export interface FireEventTriggerInput {
  customerId: string;
  eventType: AutomationEventType;
  recipientName: string;
  recipientPhone: string;
  duplicateKey?: string;
  variables?: Record<string, string>;
  appointmentId?: string;
  invoiceId?: string;
  contactId?: string;
}

export interface AppointmentReminderTarget {
  id: string;
  customerId: string;
  contactId?: string | null;
  customerName: string;
  phone: string;
  appointmentType: string;
  counselorName?: string | null;
  scheduledDate: string;
  scheduledTime: string;
  status: string;
}

const LEGACY_TYPE_ALIASES: Record<string, string[]> = {
  'appointment.booked': ['appointment_booked', 'appointment_confirmation'],
  'appointment.reminder': ['appointment_reminder'],
  'appointment.day_reminder': ['appointment_day_reminder', 'appointment_reminder'],
  'appointment.rescheduled': ['appointment_reschedule', 'appointment_rescheduled'],
  'appointment.cancelled': ['appointment_cancelled', 'appointment_cancel'],
  'payment.due': ['payment_reminder', 'payment_due'],
  'payment.received': ['payment_received'],
  birthday: ['birthday'],
  festival: ['festival'],
  'lead.created': ['lead_welcome', 'new_lead', 'custom'],
  'external.event': ['external_event', 'custom'],
};

const URGENT_TRANSACTIONAL_EVENTS = new Set([
  'appointment.booked',
  'appointment.rescheduled',
  'appointment.cancelled',
  'payment.received',
]);

export function parseAppointmentDateTime(scheduledDate: string, scheduledTime: string): Date | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(scheduledDate.trim());
  if (!dateMatch) {
    const parsed = new Date(`${scheduledDate} ${scheduledTime}`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]) - 1;
  const day = Number(dateMatch[3]);

  let hours = 9;
  let minutes = 0;
  const timeMatch = /^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i.exec(scheduledTime.trim());
  if (timeMatch) {
    hours = Number(timeMatch[1]);
    minutes = Number(timeMatch[2]);
    const meridiem = timeMatch[3]?.toUpperCase();
    if (meridiem === 'PM' && hours < 12) hours += 12;
    if (meridiem === 'AM' && hours === 12) hours = 0;
  }

  const dt = new Date(Date.UTC(year, month, day, hours, minutes, 0, 0));
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function isWithinQuietHours(quietHours: unknown, now: Date = new Date()): boolean {
  if (!quietHours || typeof quietHours !== 'object') return false;
  const qh = quietHours as { enabled?: boolean; startHour?: number; endHour?: number };
  if (!qh.enabled) return false;
  const start = typeof qh.startHour === 'number' ? qh.startHour : 21;
  const end = typeof qh.endHour === 'number' ? qh.endHour : 9;
  const hour = now.getUTCHours();

  if (start === end) return false;
  if (start > end) {
    return hour >= start || hour < end;
  }
  return hour >= start && hour < end;
}

function renderTemplateText(body: string, variables: Record<string, string>): string {
  let rendered = body;
  const values = Object.values(variables);
  values.forEach((val, idx) => {
    rendered = rendered.replace(new RegExp(`\\{\\{${idx + 1}\\}\\}`, 'g'), val);
  });
  for (const [k, v] of Object.entries(variables)) {
    rendered = rendered.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'gi'), v);
  }
  return rendered;
}

export class AutomationsService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly whatsappDispatch?: WhatsAppDispatchService
  ) {}

  private resolveCustomerId(
    dtoCustomerId: string | undefined,
    actor: AutomationActorContext
  ): string {
    const customerId =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? (dtoCustomerId ?? actor.tenantCustomerId)
        : actor.tenantCustomerId;
    if (!customerId) {
      throw new BadRequestError('customerId is required');
    }
    return customerId;
  }

  async list(query: ListAutomationsQuery, actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    const where: Prisma.AutomationWhereInput = {
      deletedAt: null,
      ...(actor.tenantCustomerId ? { customerId: actor.tenantCustomerId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { type: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [items, total] = await Promise.all([
      prisma.automation.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.automation.count({ where }),
    ]);

    return {
      items,
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async listExecutions(actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    return prisma.automationExecution.findMany({
      where: {
        ...(actor.tenantCustomerId ? { customerId: actor.tenantCustomerId } : {}),
      },
      include: {
        automation: { select: { id: true, name: true, type: true } },
      },
      orderBy: { executedAt: 'desc' },
      take: 100,
    });
  }

  async create(dto: CreateAutomationDto, actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);

    return prisma.automation.create({
      data: {
        customerId,
        templateId: dto.templateId ?? null,
        name: dto.name,
        description: dto.description ?? null,
        type: dto.type,
        triggerType: dto.triggerType,
        quietHours: dto.quietHours ? (dto.quietHours as Prisma.InputJsonValue) : undefined,
        conditions: dto.conditions ? (dto.conditions as Prisma.InputJsonValue) : undefined,
        audienceConfig: dto.audienceConfig
          ? (dto.audienceConfig as Prisma.InputJsonValue)
          : undefined,
        variableMappings: dto.variableMappings
          ? (dto.variableMappings as Prisma.InputJsonValue)
          : undefined,
        schedule: dto.schedule ? (dto.schedule as Prisma.InputJsonValue) : undefined,
        status: dto.status,
      },
    });
  }

  private async findScopedAutomation(id: string, actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    const item = await prisma.automation.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
    });
    if (!item) {
      throw new NotFoundError('Automation not found');
    }
    return item;
  }

  async update(id: string, dto: UpdateAutomationDto, actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    await this.findScopedAutomation(id, actor);

    return prisma.automation.update({
      where: { id },
      data: {
        ...(dto.templateId !== undefined ? { templateId: dto.templateId } : {}),
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.description !== undefined ? { description: dto.description } : {}),
        ...(dto.type !== undefined ? { type: dto.type } : {}),
        ...(dto.triggerType !== undefined ? { triggerType: dto.triggerType } : {}),
        ...(dto.quietHours !== undefined
          ? { quietHours: dto.quietHours as Prisma.InputJsonValue }
          : {}),
        ...(dto.conditions !== undefined
          ? { conditions: dto.conditions as Prisma.InputJsonValue }
          : {}),
        ...(dto.audienceConfig !== undefined
          ? { audienceConfig: dto.audienceConfig as Prisma.InputJsonValue }
          : {}),
        ...(dto.variableMappings !== undefined
          ? { variableMappings: dto.variableMappings as Prisma.InputJsonValue }
          : {}),
        ...(dto.schedule !== undefined
          ? { schedule: dto.schedule as Prisma.InputJsonValue }
          : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
      },
    });
  }

  async softDelete(id: string, actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    await this.findScopedAutomation(id, actor);
    await prisma.automation.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  async testRun(id: string, dto: TestAutomationDto, actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    const automation = await this.findScopedAutomation(id, actor);

    const execRecord = await prisma.automationExecution.create({
      data: {
        customerId: automation.customerId,
        automationId: automation.id,
        recipientName: dto.recipientName,
        recipientPhone: dto.recipientPhone,
        status: 'Success',
        reason: 'Manual test execution triggered',
        isTest: true,
      },
    });

    enqueueAutomationJob({
      customerId: automation.customerId,
      automationId: automation.id,
      recipientPhone: dto.recipientPhone,
      recipientName: dto.recipientName,
    }).catch(() => {});

    return execRecord;
  }

  private matchesEvent(
    rule: { type: string; conditions: unknown },
    eventType: AutomationEventType
  ): boolean {
    if (rule.type === eventType) return true;
    if (rule.conditions && typeof rule.conditions === 'object') {
      const condEvent = (rule.conditions as { eventType?: string }).eventType;
      if (condEvent === eventType) return true;
    }
    const aliases = LEGACY_TYPE_ALIASES[eventType] ?? [];
    return aliases.includes(rule.type);
  }

  async executeAutomationForRecipient(params: {
    automationId: string;
    customerId: string;
    recipientName: string;
    recipientPhone: string;
    eventType?: string;
    duplicateKey?: string;
    variables?: Record<string, string>;
  }): Promise<{ status: 'Success' | 'Failed' | 'Skipped'; reason: string }> {
    const prisma = this.getPrisma();

    if (params.duplicateKey) {
      const alreadyRan = await prisma.automationExecution.findFirst({
        where: {
          customerId: params.customerId,
          automationId: params.automationId,
          duplicateKey: params.duplicateKey,
          status: 'Success',
        },
        select: { id: true },
      });
      if (alreadyRan) {
        return { status: 'Skipped', reason: 'Duplicate trigger prevented' };
      }
    }

    const automation = await prisma.automation.findFirst({
      where: { id: params.automationId, customerId: params.customerId, deletedAt: null },
      include: { template: true },
    });

    if (!automation || automation.status !== 'Active') {
      return { status: 'Skipped', reason: 'Automation rule is not active' };
    }

    if (
      params.eventType &&
      !URGENT_TRANSACTIONAL_EVENTS.has(params.eventType) &&
      isWithinQuietHours(automation.quietHours)
    ) {
      await prisma.automationExecution.create({
        data: {
          customerId: params.customerId,
          automationId: automation.id,
          recipientName: params.recipientName,
          recipientPhone: params.recipientPhone,
          status: 'Skipped',
          reason: 'Deferred due to quiet hours window',
          duplicateKey: params.duplicateKey ?? null,
        },
      });
      return { status: 'Skipped', reason: 'Quiet hours active' };
    }

    const vars: Record<string, string> = {
      name: params.recipientName,
      ...(params.variables ?? {}),
    };

    const bodyText = automation.template
      ? renderTemplateText(automation.template.body, vars)
      : renderTemplateText(
          automation.description || `Automated update: ${automation.name}`,
          vars
        );

    let execStatus: 'Success' | 'Failed' = 'Success';
    let execReason = 'WhatsApp message dispatched';

    if (this.whatsappDispatch) {
      const category: PricingCategory = automation.template?.category ?? 'Utility';
      const templateParams = Object.values(vars).map((val) => ({
        type: 'text',
        text: String(val),
      }));

      const res = await this.whatsappDispatch.sendDirectMessage({
        customerId: params.customerId,
        phone: params.recipientPhone,
        contactName: params.recipientName,
        type: automation.template ? 'template' : 'text',
        body: bodyText,
        templateName: automation.template?.name,
        templateLanguage: automation.template?.language,
        templateComponents:
          automation.template && templateParams.length > 0
            ? [{ type: 'body', parameters: templateParams }]
            : undefined,
        pricingCategory: category,
        note: `Automation (${params.eventType || automation.type}): ${automation.name}`,
      });

      if (!res.ok) {
        execStatus = 'Failed';
        execReason = (res.errorReason || 'WhatsApp dispatch failed').slice(0, 255);
      }
    } else {
      execReason = 'Dispatch service unavailable in current context';
    }

    await prisma.automationExecution.create({
      data: {
        customerId: params.customerId,
        automationId: automation.id,
        recipientName: params.recipientName,
        recipientPhone: params.recipientPhone,
        status: execStatus,
        reason: execReason,
        duplicateKey: params.duplicateKey ?? null,
      },
    });

    return { status: execStatus, reason: execReason };
  }

  async fireEventTrigger(input: FireEventTriggerInput): Promise<{
    matchedRules: number;
    executed: number;
    skipped: number;
    failed: number;
  }> {
    const prisma = this.getPrisma();
    const activeRules = await prisma.automation.findMany({
      where: {
        customerId: input.customerId,
        status: 'Active',
        deletedAt: null,
      },
    });

    const matching = activeRules.filter((rule) => this.matchesEvent(rule, input.eventType));
    let executed = 0;
    let skipped = 0;
    let failed = 0;

    for (const rule of matching) {
      const dupKey = input.duplicateKey
        ? `${rule.id}:${input.duplicateKey}`
        : undefined;
      const result = await this.executeAutomationForRecipient({
        automationId: rule.id,
        customerId: input.customerId,
        recipientName: input.recipientName,
        recipientPhone: input.recipientPhone,
        eventType: input.eventType,
        duplicateKey: dupKey,
        variables: input.variables,
      });

      if (result.status === 'Success') executed += 1;
      else if (result.status === 'Skipped') skipped += 1;
      else failed += 1;
    }

    return {
      matchedRules: matching.length,
      executed,
      skipped,
      failed,
    };
  }

  async cancelAppointmentReminders(
    customerId: string,
    appointmentId: string,
    reason: string
  ): Promise<number> {
    const prisma = this.getPrisma();
    if (
      typeof (prisma as unknown as { scheduledAutomationJob?: unknown }).scheduledAutomationJob !==
      'object'
    ) {
      return 0;
    }

    const res = await prisma.scheduledAutomationJob.updateMany({
      where: {
        customerId,
        appointmentId,
        status: 'Pending',
      },
      data: {
        status: 'Cancelled',
        cancelReason: reason.slice(0, 255),
      },
    });

    return res.count;
  }

  async scheduleAppointmentReminders(
    appointment: AppointmentReminderTarget,
    options: { now?: Date } = {}
  ): Promise<{ scheduledCount: number }> {
    const prisma = this.getPrisma();
    if (
      typeof (prisma as unknown as { scheduledAutomationJob?: unknown }).scheduledAutomationJob !==
      'object'
    ) {
      return { scheduledCount: 0 };
    }

    if (appointment.status === 'Cancelled' || appointment.status === 'Completed') {
      return { scheduledCount: 0 };
    }

    const appointmentAt = parseAppointmentDateTime(
      appointment.scheduledDate,
      appointment.scheduledTime
    );
    if (!appointmentAt) {
      return { scheduledCount: 0 };
    }

    const now = options.now ?? new Date();
    const oneDayBefore = new Date(appointmentAt.getTime() - 24 * 60 * 60 * 1000);
    const twoHoursBefore = new Date(appointmentAt.getTime() - 2 * 60 * 60 * 1000);
    const morningOfDay = new Date(appointmentAt);
    morningOfDay.setUTCHours(9, 0, 0, 0);
    const dayReminderAt =
      morningOfDay.getTime() < twoHoursBefore.getTime() ? morningOfDay : twoHoursBefore;

    const jobsToCreate: Array<{ eventType: string; scheduledFor: Date }> = [];
    if (oneDayBefore.getTime() > now.getTime()) {
      jobsToCreate.push({ eventType: 'appointment.reminder', scheduledFor: oneDayBefore });
    }
    if (dayReminderAt.getTime() > now.getTime() && dayReminderAt.getTime() < appointmentAt.getTime()) {
      jobsToCreate.push({ eventType: 'appointment.day_reminder', scheduledFor: dayReminderAt });
    }

    for (const job of jobsToCreate) {
      await prisma.scheduledAutomationJob.create({
        data: {
          customerId: appointment.customerId,
          appointmentId: appointment.id,
          contactId: appointment.contactId ?? null,
          eventType: job.eventType,
          recipientName: appointment.customerName,
          recipientPhone: appointment.phone,
          scheduledFor: job.scheduledFor,
          status: 'Pending',
          payload: {
            appointmentId: appointment.id,
            appointmentType: appointment.appointmentType,
            counselorName: appointment.counselorName ?? '',
            scheduledDate: appointment.scheduledDate,
            scheduledTime: appointment.scheduledTime,
          },
        },
      });
    }

    return { scheduledCount: jobsToCreate.length };
  }

  async handleAppointmentBooked(appointment: AppointmentReminderTarget): Promise<void> {
    await this.scheduleAppointmentReminders(appointment);
    await this.fireEventTrigger({
      customerId: appointment.customerId,
      eventType: 'appointment.booked',
      recipientName: appointment.customerName,
      recipientPhone: appointment.phone,
      appointmentId: appointment.id,
      duplicateKey: `appointment.booked:${appointment.id}`,
      variables: {
        name: appointment.customerName,
        appointmentType: appointment.appointmentType,
        date: appointment.scheduledDate,
        time: appointment.scheduledTime,
      },
    });
  }

  async handleAppointmentRescheduled(appointment: AppointmentReminderTarget): Promise<{
    cancelledPrevious: number;
    scheduledNext: number;
  }> {
    const cancelledPrevious = await this.cancelAppointmentReminders(
      appointment.customerId,
      appointment.id,
      'Appointment rescheduled'
    );
    const { scheduledCount } = await this.scheduleAppointmentReminders(appointment);

    await this.fireEventTrigger({
      customerId: appointment.customerId,
      eventType: 'appointment.rescheduled',
      recipientName: appointment.customerName,
      recipientPhone: appointment.phone,
      appointmentId: appointment.id,
      duplicateKey: `appointment.rescheduled:${appointment.id}:${appointment.scheduledDate}:${appointment.scheduledTime}`,
      variables: {
        name: appointment.customerName,
        appointmentType: appointment.appointmentType,
        date: appointment.scheduledDate,
        time: appointment.scheduledTime,
      },
    });

    return { cancelledPrevious, scheduledNext: scheduledCount };
  }

  async handleAppointmentCancelled(appointment: AppointmentReminderTarget): Promise<{
    cancelledPrevious: number;
  }> {
    const cancelledPrevious = await this.cancelAppointmentReminders(
      appointment.customerId,
      appointment.id,
      'Appointment cancelled'
    );

    await this.fireEventTrigger({
      customerId: appointment.customerId,
      eventType: 'appointment.cancelled',
      recipientName: appointment.customerName,
      recipientPhone: appointment.phone,
      appointmentId: appointment.id,
      duplicateKey: `appointment.cancelled:${appointment.id}`,
      variables: {
        name: appointment.customerName,
        appointmentType: appointment.appointmentType,
        date: appointment.scheduledDate,
        time: appointment.scheduledTime,
      },
    });

    return { cancelledPrevious };
  }

  async handlePaymentEvent(params: {
    customerId: string;
    invoiceId: string;
    invoiceNumber: string;
    clientName: string;
    phone: string;
    eventType: 'payment.due' | 'payment.received';
    amount: number;
    currency: string;
    dueDate: Date;
  }): Promise<void> {
    const prisma = this.getPrisma();

    if (
      params.eventType === 'payment.received' &&
      typeof (prisma as unknown as { scheduledAutomationJob?: unknown }).scheduledAutomationJob ===
        'object'
    ) {
      await prisma.scheduledAutomationJob.updateMany({
        where: {
          customerId: params.customerId,
          invoiceId: params.invoiceId,
          status: 'Pending',
        },
        data: {
          status: 'Cancelled',
          cancelReason: 'Payment received',
        },
      });
    }

    await this.fireEventTrigger({
      customerId: params.customerId,
      eventType: params.eventType,
      recipientName: params.clientName,
      recipientPhone: params.phone,
      invoiceId: params.invoiceId,
      duplicateKey: `${params.eventType}:${params.invoiceId}:${params.dueDate.toISOString().slice(0, 10)}`,
      variables: {
        name: params.clientName,
        invoiceNumber: params.invoiceNumber,
        amount: `${params.currency} ${params.amount.toFixed(2)}`,
        dueDate: params.dueDate.toISOString().slice(0, 10),
      },
    });
  }

  async runAutomationJob(data: AutomationRunJobData): Promise<void> {
    const prisma = this.getPrisma();
    const res = await this.executeAutomationForRecipient({
      automationId: data.automationId,
      customerId: data.customerId,
      recipientName: data.recipientName,
      recipientPhone: data.recipientPhone,
      variables: data.variables,
    });

    if (
      data.scheduledJobId &&
      typeof (prisma as unknown as { scheduledAutomationJob?: unknown }).scheduledAutomationJob ===
        'object'
    ) {
      await prisma.scheduledAutomationJob
        .update({
          where: { id: data.scheduledJobId },
          data: {
            status: res.status === 'Success' ? 'Executed' : res.status,
            executedAt: new Date(),
          },
        })
        .catch(() => {});
    }
  }

  async processDueScheduledJobs(now: Date = new Date()): Promise<{
    processedJobs: number;
    birthdaysTriggered: number;
  }> {
    const prisma = this.getPrisma();
    let processedJobs = 0;
    let birthdaysTriggered = 0;

    if (
      typeof (prisma as unknown as { scheduledAutomationJob?: unknown }).scheduledAutomationJob ===
      'object'
    ) {
      const dueJobs = await prisma.scheduledAutomationJob.findMany({
        where: {
          status: 'Pending',
          scheduledFor: { lte: now },
        },
        orderBy: { scheduledFor: 'asc' },
        take: 50,
      });

      for (const job of dueJobs) {
        const payloadObj =
          job.payload && typeof job.payload === 'object'
            ? (job.payload as Record<string, string>)
            : {};

        const summary = await this.fireEventTrigger({
          customerId: job.customerId,
          eventType: job.eventType,
          recipientName: job.recipientName,
          recipientPhone: job.recipientPhone,
          appointmentId: job.appointmentId ?? undefined,
          invoiceId: job.invoiceId ?? undefined,
          contactId: job.contactId ?? undefined,
          duplicateKey: `${job.eventType}:${job.appointmentId || job.invoiceId || job.id}:${job.scheduledFor
            .toISOString()
            .slice(0, 13)}`,
          variables: {
            name: job.recipientName,
            date: payloadObj.scheduledDate || '',
            time: payloadObj.scheduledTime || '',
            appointmentType: payloadObj.appointmentType || '',
          },
        });

        await prisma.scheduledAutomationJob.update({
          where: { id: job.id },
          data: {
            status:
              summary.executed > 0
                ? 'Executed'
                : summary.failed > 0
                ? 'Failed'
                : 'Skipped',
            executedAt: new Date(),
          },
        });
        processedJobs += 1;
      }
    }

    // Daily birthday check across contacts with dateOfBirth matching today's MM-DD
    if (typeof (prisma as unknown as { contact?: unknown }).contact === 'object') {
      const mm = now.getUTCMonth() + 1;
      const dd = now.getUTCDate();
      const yyyy = now.getUTCFullYear();

      const contactsWithDob = await prisma.contact.findMany({
        where: {
          deletedAt: null,
          dateOfBirth: { not: null },
          consentStatus: { not: 'Opted_Out' },
        },
        select: {
          id: true,
          customerId: true,
          name: true,
          phone: true,
          dateOfBirth: true,
        },
        take: 500,
      });

      for (const contact of contactsWithDob) {
        if (!contact.dateOfBirth) continue;
        const dob = new Date(contact.dateOfBirth);
        if (dob.getUTCMonth() + 1 !== mm || dob.getUTCDate() !== dd) continue;

        const res = await this.fireEventTrigger({
          customerId: contact.customerId,
          eventType: 'birthday',
          recipientName: contact.name,
          recipientPhone: contact.phone,
          contactId: contact.id,
          duplicateKey: `birthday:${contact.id}:${yyyy}`,
          variables: { name: contact.name },
        });
        birthdaysTriggered += res.executed;
      }
    }

    return { processedJobs, birthdaysTriggered };
  }
}
