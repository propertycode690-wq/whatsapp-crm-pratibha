import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { PricingCategory, Prisma, PrismaClient } from '@prisma/client';
import { ACTIVE_ROLES, type ActiveRole } from '../../common/constants/roles';
import { BadRequestError, NotFoundError } from '../../common/errors/AppError';
import { buildPaginationMeta } from '../../common/utils/pagination';
import { buildSignatureHeaders } from '../../common/utils/requestSignature';
import { getPrismaClient } from '../../config/database';
import { enqueueAutomationJob, type AutomationRunJobData } from '../../queues';
import { normalizePhoneE164 } from '../ingest/ingest.service';
import type { WhatsAppDispatchService } from '../whatsapp/whatsappDispatch.service';
import {
  workflowGraphSchema,
  type CreateAutomationDto,
  type ExecuteWorkflowDto,
  type ListAutomationsQuery,
  type TestAutomationDto,
  type UpdateAutomationDto,
  type WorkflowGraph,
  type WorkflowNode,
} from './automations.dto';
import {
  buildTemplateSendComponents,
  getBodyPlaceholderKeys,
  type SendableTemplate,
  type TemplateSendResult,
  type TemplateValueMapping,
} from '../templates/templateSend';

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
  timezone?: string | null;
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

const FOLLOW_UP_EVENT_TYPES = new Set([
  'lead.created',
  'lead.followup',
  'lead_followup',
  'follow_up',
  'followup',
]);

const TIMEZONE_DISPLAY_ALIASES: Record<string, string> = {
  'GMT+5:30 (IST - India)': 'Asia/Kolkata',
  'GMT+0:00 (UTC / London)': 'UTC',
  'GMT+4:00 (GST - Dubai)': 'Asia/Dubai',
  'GMT-5:00 (EST - New York)': 'America/New_York',
  'GMT+8:00 (SGT / HKT)': 'Asia/Singapore',
  'GMT+1:00 (CET - Berlin/Paris)': 'Europe/Berlin',
};

export function normalizeTimeZone(tz: string | null | undefined): string | null {
  if (!tz || typeof tz !== 'string') return null;
  const trimmed = tz.trim();
  if (!trimmed) return null;
  const mapped = TIMEZONE_DISPLAY_ALIASES[trimmed] ?? trimmed;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: mapped });
    return mapped;
  } catch {
    return null;
  }
}

export function isValidTimeZone(tz: string | null | undefined): tz is string {
  return normalizeTimeZone(tz) !== null;
}

export function getLocalPartsInTimeZone(
  date: Date,
  timeZone: string = 'UTC'
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const tz = normalizeTimeZone(timeZone) ?? 'UTC';
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  const map: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = Number(p.value);
    }
  }
  const hour = map.hour ?? 0;
  return {
    year: map.year ?? date.getUTCFullYear(),
    month: map.month ?? date.getUTCMonth() + 1,
    day: map.day ?? date.getUTCDate(),
    hour: hour === 24 ? 0 : hour,
    minute: map.minute ?? 0,
    second: map.second ?? 0,
  };
}

export function zonedLocalToUtc(params: {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second?: number;
  timeZone?: string;
}): Date {
  const tz = isValidTimeZone(params.timeZone) ? params.timeZone.trim() : 'UTC';
  const second = params.second ?? 0;
  const targetMs = Date.UTC(params.year, params.month - 1, params.day, params.hour, params.minute, second, 0);
  if (tz === 'UTC') {
    return new Date(targetMs);
  }
  // Iterative offset resolution handles DST transitions cleanly
  let guessMs = targetMs;
  for (let i = 0; i < 3; i += 1) {
    const local = getLocalPartsInTimeZone(new Date(guessMs), tz);
    const localAsUtc = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second,
      0
    );
    const diffMs = targetMs - localAsUtc;
    if (diffMs === 0) break;
    guessMs += diffMs;
  }
  return new Date(guessMs);
}

export function parseAppointmentDateTime(
  scheduledDate: string,
  scheduledTime: string,
  timeZone: string = 'UTC'
): Date | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(scheduledDate.trim());
  if (!dateMatch) {
    const parsed = new Date(`${scheduledDate} ${scheduledTime}`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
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

  const dt = zonedLocalToUtc({
    year,
    month,
    day,
    hour: hours,
    minute: minutes,
    second: 0,
    timeZone,
  });
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function normalizePhoneVariants(phone: string): string[] {
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, '');
  const variants = new Set<string>();
  if (trimmed) variants.add(trimmed);
  if (digits) {
    variants.add(digits);
    variants.add(`+${digits}`);
  }
  return Array.from(variants);
}

export function isWithinQuietHours(
  quietHours: unknown,
  now: Date = new Date(),
  fallbackTimeZone: string = 'UTC'
): boolean {
  if (!quietHours || typeof quietHours !== 'object') return false;
  const qh = quietHours as {
    enabled?: boolean;
    startHour?: number;
    endHour?: number;
    timezone?: string;
  };
  if (!qh.enabled) return false;
  const start = typeof qh.startHour === 'number' ? qh.startHour : 21;
  const end = typeof qh.endHour === 'number' ? qh.endHour : 9;
  const tz = isValidTimeZone(qh.timezone) ? qh.timezone.trim() : fallbackTimeZone;
  const hour = getLocalPartsInTimeZone(now, tz).hour;

  if (start === end) return false;
  if (start > end) {
    return hour >= start || hour < end;
  }
  return hour >= start && hour < end;
}

export function computeNextQuietHoursEndUtc(
  quietHours: unknown,
  now: Date = new Date(),
  fallbackTimeZone: string = 'UTC'
): Date {
  const qh =
    quietHours && typeof quietHours === 'object'
      ? (quietHours as { startHour?: number; endHour?: number; timezone?: string })
      : {};
  const start = typeof qh.startHour === 'number' ? qh.startHour : 21;
  const end = typeof qh.endHour === 'number' ? qh.endHour : 9;
  const tz = isValidTimeZone(qh.timezone) ? qh.timezone.trim() : fallbackTimeZone;
  const local = getLocalPartsInTimeZone(now, tz);

  let addDays = 0;
  if (start > end) {
    if (local.hour >= start) {
      addDays = 1;
    }
  } else if (local.hour >= end) {
    addDays = 1;
  }

  const targetDateUtc = new Date(Date.UTC(local.year, local.month - 1, local.day + addDays));
  return zonedLocalToUtc({
    year: targetDateUtc.getUTCFullYear(),
    month: targetDateUtc.getUTCMonth() + 1,
    day: targetDateUtc.getUTCDate(),
    hour: end,
    minute: 0,
    second: 0,
    timeZone: tz,
  });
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

    if (
      dto.templateId &&
      typeof (prisma as unknown as { whatsAppTemplate?: { findFirst?: unknown } }).whatsAppTemplate
        ?.findFirst === 'function'
    ) {
      const scopedTemplate = await prisma.whatsAppTemplate.findFirst({
        where: { id: dto.templateId, customerId, deletedAt: null },
        select: { id: true },
      });
      if (!scopedTemplate) {
        throw new BadRequestError('WhatsApp template not found in this workspace');
      }
    }

    if (dto.conditions && typeof dto.conditions === 'object' && 'workflowGraph' in dto.conditions) {
      workflowGraphSchema.parse((dto.conditions as { workflowGraph: unknown }).workflowGraph);
    }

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
    const existing = await this.findScopedAutomation(id, actor);

    if (
      dto.templateId &&
      typeof (prisma as unknown as { whatsAppTemplate?: { findFirst?: unknown } }).whatsAppTemplate
        ?.findFirst === 'function'
    ) {
      const scopedTemplate = await prisma.whatsAppTemplate.findFirst({
        where: { id: dto.templateId, customerId: existing.customerId, deletedAt: null },
        select: { id: true },
      });
      if (!scopedTemplate) {
        throw new BadRequestError('WhatsApp template not found in this workspace');
      }
    }

    if (dto.conditions && typeof dto.conditions === 'object' && 'workflowGraph' in dto.conditions) {
      workflowGraphSchema.parse((dto.conditions as { workflowGraph: unknown }).workflowGraph);
    }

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

  private isPrivateIpAddress(ip: string): boolean {
    const clean = ip.replace(/^\[|\]$/g, '').toLowerCase();
    if (clean.startsWith('::ffff:')) {
      return this.isPrivateIpAddress(clean.slice(7));
    }
    if (clean === '::1' || clean === '::' || clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) {
      return true;
    }
    const parts = clean.split('.').map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      return false;
    }
    const a = parts[0] ?? -1;
    const b = parts[1] ?? -1;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  private async assertSafeExternalUrl(rawUrl: string): Promise<boolean> {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
      const host = parsed.hostname.toLowerCase();
      if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
        return false;
      }
      if (net.isIP(host)) {
        return !this.isPrivateIpAddress(host);
      }
      const records = await dns.lookup(host, { all: true }).catch(() => null);
      if (!records || records.length === 0) {
        return false;
      }
      return records.every((rec) => !this.isPrivateIpAddress(rec.address));
    } catch {
      return false;
    }
  }

  private interpolateTemplate(text: string, vars: Record<string, string>): string {
    return text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key: string) => vars[key] ?? '');
  }

  private evaluateFilterNode(node: WorkflowNode, vars: Record<string, string>): boolean {
    const cfg = node.config || {};
    const field = String(cfg.field || 'phone');
    const operator = String(cfg.operator || 'exists');
    const expected = String(cfg.value || '');
    const actual = vars[field] ?? '';

    if (operator === 'equals') return actual.toLowerCase() === expected.toLowerCase();
    if (operator === 'not_equals') return actual.toLowerCase() !== expected.toLowerCase();
    if (operator === 'contains') return actual.toLowerCase().includes(expected.toLowerCase());
    return actual.trim().length > 0;
  }

  private evaluateBranchNode(
    node: WorkflowNode,
    replyText: string,
    buttonPayload: string
  ): boolean {
    const cfg = node.config || {};
    const rawKeywords = Array.isArray(cfg.keywords)
      ? cfg.keywords.map((k) => String(k).trim().toLowerCase()).filter(Boolean)
      : String(cfg.keywords || '')
          .split(',')
          .map((k) => k.trim().toLowerCase())
          .filter(Boolean);
    const candidate = (buttonPayload || replyText || '').trim().toLowerCase();
    if (!candidate || rawKeywords.length === 0) return false;
    return rawKeywords.some((kw) => candidate === kw || candidate.includes(kw));
  }

  async executeWorkflowGraph(params: {
    automation: {
      id: string;
      customerId: string;
      name: string;
      templateId: string | null;
      conditions: unknown;
      variableMappings?: unknown;
    };
    graph: WorkflowGraph;
    recipientName: string;
    recipientPhone: string;
    replyText?: string;
    buttonPayload?: string;
    variables?: Record<string, string>;
    startNodeId?: string;
    isTest: boolean;
  }) {
    const prisma = this.getPrisma();
    const normalizedPhone = normalizePhoneE164(params.recipientPhone) || params.recipientPhone;
    const vars: Record<string, string> = {
      name: params.recipientName,
      phone: normalizedPhone,
      replyText: params.replyText ?? '',
      buttonPayload: params.buttonPayload ?? '',
      ...(params.variables ?? {}),
    };

    const nodeMap = new Map(params.graph.nodes.map((n) => [n.id, n]));
    let current: WorkflowNode | undefined = params.startNodeId
      ? nodeMap.get(params.startNodeId)
      : params.graph.nodes.find((n) => n.type === 'trigger');
    const stepResults: Array<{
      nodeId: string;
      type: string;
      label: string;
      status: 'completed' | 'scheduled' | 'skipped' | 'failed';
      detail: string;
    }> = [];

    let steps = 0;
    let overallStatus: 'Success' | 'Failed' = 'Success';
    let failureReason: string | null = null;

    while (current && steps < 30) {
      steps += 1;
      let nextCondition: 'default' | 'true' | 'false' | 'matched' | 'fallback' = 'default';

      if (current.type === 'trigger') {
        stepResults.push({
          nodeId: current.id,
          type: current.type,
          label: current.label,
          status: 'completed',
          detail: `Triggered for ${params.recipientName} (${normalizedPhone})`,
        });
      } else if (current.type === 'filter') {
        const passed = this.evaluateFilterNode(current, vars);
        nextCondition = passed ? 'true' : 'false';
        stepResults.push({
          nodeId: current.id,
          type: current.type,
          label: current.label,
          status: 'completed',
          detail: `Condition evaluated to ${passed}`,
        });
      } else if (current.type === 'branch') {
        const matched = this.evaluateBranchNode(
          current,
          vars.replyText ?? '',
          vars.buttonPayload ?? ''
        );
        nextCondition = matched ? 'matched' : 'fallback';
        stepResults.push({
          nodeId: current.id,
          type: current.type,
          label: current.label,
          status: 'completed',
          detail: matched ? 'Reply/button branch matched' : 'Routed to fallback branch',
        });
      } else if (current.type === 'delay') {
        const delayMinutes = Number(current.config?.delayMinutes ?? 0);
        const nextEdge =
          params.graph.edges.find(
            (e) => e.source === current!.id && e.condition === 'default'
          ) ?? params.graph.edges.find((e) => e.source === current!.id);

        if (!params.isTest && delayMinutes > 0 && nextEdge) {
          await enqueueAutomationJob(
            {
              customerId: params.automation.customerId,
              automationId: params.automation.id,
              recipientPhone: normalizedPhone,
              recipientName: params.recipientName,
              workflowResumeNodeId: nextEdge.target,
              replyText: params.replyText,
              buttonPayload: params.buttonPayload,
              variables: params.variables,
              isTest: false,
            },
            { delayMs: Math.round(delayMinutes * 60_000) }
          );
          stepResults.push({
            nodeId: current.id,
            type: current.type,
            label: current.label,
            status: 'scheduled',
            detail: `Delayed ${delayMinutes} min; queued async resumption at ${nextEdge.target}`,
          });
          break;
        }

        stepResults.push({
          nodeId: current.id,
          type: current.type,
          label: current.label,
          status: 'completed',
          detail: `Delay step (${delayMinutes} min)`,
        });
      } else if (current.type === 'action') {
        const messageText = this.interpolateTemplate(
          String(current.config?.message || `Hello ${params.recipientName}`),
          vars
        );
        if (params.isTest) {
          stepResults.push({
            nodeId: current.id,
            type: current.type,
            label: current.label,
            status: 'completed',
            detail: `Test WhatsApp action prepared: "${messageText.slice(0, 80)}"`,
          });
        } else {
          const consent = await this.checkRecipientConsent(prisma, {
            customerId: params.automation.customerId,
            recipientPhone: normalizedPhone,
          });
          if (!consent.allowed) {
            overallStatus = 'Failed';
            failureReason = consent.reason || 'Consent check blocked action';
            stepResults.push({
              nodeId: current.id,
              type: current.type,
              label: current.label,
              status: 'failed',
              detail: failureReason,
            });
            break;
          }
          if (this.whatsappDispatch) {
            const templateId =
              typeof current.config?.templateId === 'string' && current.config.templateId
                ? current.config.templateId
                : params.automation.templateId;
            const template = templateId
              ? await prisma.whatsAppTemplate.findFirst({
                  where: { id: templateId, customerId: params.automation.customerId, deletedAt: null },
                })
              : null;

            const variableMappings =
              current.config?.variableMappings ?? params.automation.variableMappings;
            const templateVars: Record<string, string> = {
              name: params.recipientName,
              phone: normalizedPhone,
              ...Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, String(v ?? '')])),
            };
            const bodyParameters = template
              ? this.resolveTemplateParameters({
                  variableMappings,
                  templateBody: template.body,
                  vars: templateVars,
                })
              : [];
            const built: TemplateSendResult = template
              ? this.buildTemplateComponents({
                  template,
                  bodyParameters,
                  variableMappings,
                  vars: templateVars,
                })
              : { ok: true, components: undefined };

            const dispatchRes = !built.ok ? built : await this.whatsappDispatch.sendDirectMessage({
              customerId: params.automation.customerId,
              phone: normalizedPhone,
              contactName: params.recipientName,
              type: template ? 'template' : 'text',
              body: template
                ? renderTemplateText(
                    template.body,
                    Object.fromEntries(bodyParameters.map((v, i) => [String(i + 1), v]))
                  )
                : messageText,
              templateName: template?.name,
              templateLanguage: template?.language,
              templateComponents: built.components,
              pricingCategory: template?.category ?? 'Utility',
              note: `Workflow: ${params.automation.name}`,
            });
            if (!dispatchRes.ok) {
              overallStatus = 'Failed';
              failureReason = dispatchRes.errorReason || 'WhatsApp dispatch failed';
              stepResults.push({
                nodeId: current.id,
                type: current.type,
                label: current.label,
                status: 'failed',
                detail: failureReason,
              });
              break;
            }
          }
          stepResults.push({
            nodeId: current.id,
            type: current.type,
            label: current.label,
            status: 'completed',
            detail: `WhatsApp message dispatched to ${normalizedPhone}`,
          });
        }
      } else if (current.type === 'http' || current.type === 'webhook') {
        const rawUrl = String(current.config?.url || '').trim();
        if (!(await this.assertSafeExternalUrl(rawUrl))) {
          overallStatus = 'Failed';
          failureReason = 'Invalid or restricted HTTP/Webhook URL';
          stepResults.push({
            nodeId: current.id,
            type: current.type,
            label: current.label,
            status: 'failed',
            detail: failureReason,
          });
          break;
        }
        const method =
          current.type === 'webhook'
            ? 'POST'
            : String(current.config?.method || 'POST').toUpperCase();
        const bodyRaw = this.interpolateTemplate(
          String(
            current.config?.bodyTemplate ||
              JSON.stringify({
                automationId: params.automation.id,
                name: params.recipientName,
                phone: normalizedPhone,
              })
          ),
          vars
        );

        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        if (current.type === 'webhook' && typeof current.config?.secret === 'string' && current.config.secret) {
          // INT-2: timestamped HMAC-SHA256 over `${timestamp}.${body}`.
          const signed = buildSignatureHeaders(current.config.secret, bodyRaw);
          headers['X-WCRM-Timestamp'] = signed.timestamp;
          if (current.config.signatureVersion === 'v1') {
            headers['X-WCRM-Signature'] = signed.signature; // sha256=<hex>
          } else {
            // Legacy receivers keep working: bare hex of the body in X-WCRM-Signature.
            // New receivers verify the additive X-WCRM-Signature-V1 header instead.
            headers['X-WCRM-Signature'] = crypto
              .createHmac('sha256', current.config.secret)
              .update(bodyRaw)
              .digest('hex');
            headers['X-WCRM-Signature-V1'] = signed.signature;
          }
        }

        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 8000);
          const resp = await fetch(rawUrl, {
            method,
            headers,
            redirect: 'manual',
            ...(method !== 'GET' && method !== 'HEAD' ? { body: bodyRaw } : {}),
            signal: controller.signal,
          });
          clearTimeout(timer);
          if (resp.status >= 300 && resp.status < 400) {
            overallStatus = 'Failed';
            failureReason = `Unsafe HTTP redirect (${resp.status}) blocked for ${rawUrl}`;
            stepResults.push({
              nodeId: current.id,
              type: current.type,
              label: current.label,
              status: 'failed',
              detail: failureReason,
            });
            break;
          }
          if (!resp.ok) {
            overallStatus = 'Failed';
            failureReason = `HTTP ${resp.status} from ${rawUrl}`;
            stepResults.push({
              nodeId: current.id,
              type: current.type,
              label: current.label,
              status: 'failed',
              detail: failureReason,
            });
            break;
          }
          stepResults.push({
            nodeId: current.id,
            type: current.type,
            label: current.label,
            status: 'completed',
            detail: `${method} ${rawUrl} -> ${resp.status}`,
          });
        } catch (err) {
          overallStatus = 'Failed';
          failureReason = err instanceof Error ? err.message : 'HTTP request failed';
          stepResults.push({
            nodeId: current.id,
            type: current.type,
            label: current.label,
            status: 'failed',
            detail: failureReason,
          });
          break;
        }
      }

      const nextEdge =
        params.graph.edges.find(
          (e) => e.source === current!.id && e.condition === nextCondition
        ) ??
        params.graph.edges.find(
          (e) => e.source === current!.id && e.condition === 'default'
        );
      current = nextEdge ? nodeMap.get(nextEdge.target) : undefined;
    }

    const execRecord = await prisma.automationExecution.create({
      data: {
        customerId: params.automation.customerId,
        automationId: params.automation.id,
        recipientName: params.recipientName,
        recipientPhone: normalizedPhone,
        status: overallStatus,
        reason: failureReason ?? `Workflow executed (${stepResults.length} step(s))`,
        isTest: params.isTest,
      },
    });

    return {
      ...execRecord,
      stepResults,
    };
  }

  async executeWorkflow(id: string, dto: ExecuteWorkflowDto, actor: AutomationActorContext) {
    const automation = await this.findScopedAutomation(id, actor);
    const rawGraph =
      automation.conditions &&
      typeof automation.conditions === 'object' &&
      'workflowGraph' in automation.conditions
        ? (automation.conditions as { workflowGraph: unknown }).workflowGraph
        : null;

    if (!rawGraph) {
      throw new BadRequestError('This automation does not contain a visual workflowGraph');
    }

    const graph = workflowGraphSchema.parse(rawGraph);
    return this.executeWorkflowGraph({
      automation,
      graph,
      recipientName: dto.recipientName,
      recipientPhone: dto.recipientPhone,
      replyText: dto.replyText,
      buttonPayload: dto.buttonPayload,
      variables: dto.variables,
      isTest: dto.isTest,
    });
  }

  async testRun(id: string, dto: TestAutomationDto, actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    const automation = await this.findScopedAutomation(id, actor);

    const rawGraph =
      automation.conditions &&
      typeof automation.conditions === 'object' &&
      'workflowGraph' in automation.conditions
        ? (automation.conditions as { workflowGraph: unknown }).workflowGraph
        : null;

    if (rawGraph) {
      const graph = workflowGraphSchema.parse(rawGraph);
      return this.executeWorkflowGraph({
        automation,
        graph,
        recipientName: dto.recipientName,
        recipientPhone: dto.recipientPhone,
        replyText: dto.replyText,
        buttonPayload: dto.buttonPayload,
        variables: dto.variables,
        isTest: true,
      });
    }

    const execRecord = await prisma.automationExecution.create({
      data: {
        customerId: automation.customerId,
        automationId: automation.id,
        recipientName: dto.recipientName,
        recipientPhone: dto.recipientPhone,
        status: 'Success',
        reason: 'Test simulation recorded (no live WhatsApp dispatch)',
        isTest: true,
      },
    });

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

  private async resolveTenantTimeZone(
    prisma: PrismaClient,
    customerId: string,
    preferredTz?: string | null
  ): Promise<string> {
    if (isValidTimeZone(preferredTz)) {
      return preferredTz.trim();
    }
    const customerModel = (prisma as unknown as {
      customer?: { findFirst?: (args: unknown) => Promise<{ brandingConfig?: unknown } | null> };
    }).customer;
    if (typeof customerModel?.findFirst === 'function') {
      const cust = await customerModel
        .findFirst({
          where: { id: customerId },
          select: { brandingConfig: true },
        })
        .catch(() => null);
      const cfg =
        cust?.brandingConfig && typeof cust.brandingConfig === 'object'
          ? (cust.brandingConfig as { timezone?: string })
          : null;
      if (isValidTimeZone(cfg?.timezone)) {
        return cfg.timezone.trim();
      }
    }
    return 'UTC';
  }

  private resolveRuleTimeZone(
    rule: { quietHours?: unknown; schedule?: unknown; conditions?: unknown },
    fallbackTimeZone: string
  ): string {
    const qhTz =
      rule.quietHours && typeof rule.quietHours === 'object'
        ? (rule.quietHours as { timezone?: string }).timezone
        : undefined;
    if (isValidTimeZone(qhTz)) return qhTz.trim();
    const schedTz =
      rule.schedule && typeof rule.schedule === 'object'
        ? (rule.schedule as { timezone?: string }).timezone
        : undefined;
    if (isValidTimeZone(schedTz)) return schedTz.trim();
    const condTz =
      rule.conditions && typeof rule.conditions === 'object'
        ? (rule.conditions as { timezone?: string }).timezone
        : undefined;
    if (isValidTimeZone(condTz)) return condTz.trim();
    return fallbackTimeZone;
  }

  private async checkRecipientConsent(
    prisma: PrismaClient,
    params: { customerId: string; recipientPhone: string; contactId?: string }
  ): Promise<{ allowed: boolean; reason: string }> {
    const phoneVariants = normalizePhoneVariants(params.recipientPhone);

    const convModel = (prisma as unknown as {
      conversation?: { findFirst?: (args: unknown) => Promise<{ optedOut?: boolean } | null> };
    }).conversation;
    if (typeof convModel?.findFirst === 'function') {
      for (const variant of phoneVariants) {
        const conv = await convModel
          .findFirst({
            where: {
              customerId: params.customerId,
              channel: 'WhatsApp',
              externalContactId: variant,
            },
            select: { optedOut: true },
          })
          .catch(() => null);
        if (conv?.optedOut) {
          return { allowed: false, reason: 'Skipped: Contact has opted out (STOP)' };
        }
      }
    }

    let matchedContact: { consentStatus?: string } | null = null;
    const contactModel = (prisma as unknown as {
      contact?: { findFirst?: (args: unknown) => Promise<{ consentStatus?: string } | null> };
    }).contact;
    if (typeof contactModel?.findFirst === 'function') {
      if (params.contactId) {
        matchedContact = await contactModel
          .findFirst({
            where: { id: params.contactId, customerId: params.customerId, deletedAt: null },
            select: { consentStatus: true },
          })
          .catch(() => null);
      }
      if (!matchedContact) {
        for (const variant of phoneVariants) {
          const found = await contactModel
            .findFirst({
              where: { customerId: params.customerId, phone: variant, deletedAt: null },
              select: { consentStatus: true },
            })
            .catch(() => null);
          if (found) {
            matchedContact = found;
            break;
          }
        }
      }
    }

    if (matchedContact?.consentStatus === 'Opted_Out') {
      return { allowed: false, reason: 'Skipped: Contact has opted out' };
    }
    if (matchedContact?.consentStatus === 'Opted_In') {
      return { allowed: true, reason: 'Opted_In' };
    }

    let matchedLead: { consentStatus?: string } | null = null;
    const leadModel = (prisma as unknown as {
      lead?: { findFirst?: (args: unknown) => Promise<{ consentStatus?: string } | null> };
    }).lead;
    if (typeof leadModel?.findFirst === 'function') {
      for (const variant of phoneVariants) {
        const found = await leadModel
          .findFirst({
            where: { customerId: params.customerId, phone: variant, deletedAt: null },
            select: { consentStatus: true },
          })
          .catch(() => null);
        if (found) {
          matchedLead = found;
          break;
        }
      }
    }

    if (matchedLead?.consentStatus === 'Opted_Out') {
      return { allowed: false, reason: 'Skipped: Lead has opted out' };
    }
    if (matchedLead?.consentStatus === 'Opted_In') {
      return { allowed: true, reason: 'Opted_In' };
    }

    return { allowed: false, reason: 'Skipped: Missing WhatsApp opt-in consent' };
  }

  private toMappingRecord(variableMappings: unknown): Record<string, TemplateValueMapping> {
    const mappingRecord: Record<string, TemplateValueMapping> = {};

    if (Array.isArray(variableMappings)) {
      for (const item of variableMappings) {
        if (item && typeof item === 'object' && 'key' in item) {
          const k = String((item as { key: unknown }).key ?? '').trim();
          if (k) {
            mappingRecord[k] = item as TemplateValueMapping;
          }
        }
      }
    } else if (
      variableMappings &&
      typeof variableMappings === 'object'
    ) {
      for (const [k, v] of Object.entries(
        variableMappings as Record<string, unknown>
      )) {
        if (v && typeof v === 'object') {
          mappingRecord[k] = v as TemplateValueMapping;
        }
      }
    }

    return mappingRecord;
  }

  /** Header and button values of a template, taken from the same mappings as the body. */
  private buildTemplateComponents(params: {
    template: SendableTemplate;
    bodyParameters: string[];
    variableMappings: unknown;
    vars: Record<string, string>;
  }): TemplateSendResult {
    const mappingRecord = this.toMappingRecord(params.variableMappings);
    return buildTemplateSendComponents({
      template: params.template,
      bodyParameters: params.bodyParameters,
      resolveExtra: (key) => {
        const mapping = mappingRecord[key];
        if (!mapping) return undefined;
        const value =
          !mapping.source || mapping.source === 'custom'
            ? mapping.customValue
            : params.vars[mapping.source];
        return value?.trim() ? value : mapping.fallback;
      },
    });
  }

  private resolveTemplateParameters(params: {
    variableMappings: unknown;
    templateBody?: string | null;
    vars: Record<string, string>;
  }): string[] {
    const expectedKeys = getBodyPlaceholderKeys(params.templateBody);
    // Meta rejects a template that gets more values than it has placeholders
    if (params.templateBody && expectedKeys.length === 0) return [];

    const mappingRecord = this.toMappingRecord(params.variableMappings);

    const mappingKeys = Object.keys(mappingRecord)
      .filter((k) => /^\d+$/.test(k))
      .sort((a, b) => Number(a) - Number(b));

    if (mappingKeys.length > 0) {
      const targetKeys = expectedKeys.length > 0 ? expectedKeys : mappingKeys;
      return targetKeys.map((k) => {
        const m = mappingRecord[k];
        if (!m) {
          return String(params.vars[k] ?? params.vars.name ?? '');
        }
        if (m.source === 'custom') {
          return String(
            m.customValue?.trim() || m.fallback || params.vars[k] || ''
          );
        }
        const srcKey = m.source || k;
        return String(
          params.vars[srcKey] || params.vars[k] || m.fallback || ''
        );
      });
    }

    const fallbackValues = Object.values(params.vars).map((v) => String(v));
    if (expectedKeys.length > 0) {
      return expectedKeys.map((_, idx) => fallbackValues[idx] ?? '');
    }
    return fallbackValues;
  }

  async executeAutomationForRecipient(params: {
    automationId: string;
    customerId: string;
    recipientName: string;
    recipientPhone: string;
    eventType?: string;
    duplicateKey?: string;
    variables?: Record<string, string>;
    contactId?: string;
    appointmentId?: string;
    invoiceId?: string;
    now?: Date;
    deferIfQuietHours?: boolean;
  }): Promise<{ status: 'Success' | 'Failed' | 'Skipped'; reason: string; deferredFor?: Date }> {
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

    const now = params.now ?? new Date();
    const tenantTz = await this.resolveTenantTimeZone(prisma, params.customerId);
    const effectiveTz = this.resolveRuleTimeZone(automation, tenantTz);

    if (
      params.eventType &&
      !URGENT_TRANSACTIONAL_EVENTS.has(params.eventType) &&
      isWithinQuietHours(automation.quietHours, now, effectiveTz)
    ) {
      const deferredFor = computeNextQuietHoursEndUtc(automation.quietHours, now, effectiveTz);

      if (
        params.deferIfQuietHours !== false &&
        typeof (prisma as unknown as { scheduledAutomationJob?: unknown })
          .scheduledAutomationJob === 'object'
      ) {
        const existingPending = await prisma.scheduledAutomationJob
          .findFirst({
            where: {
              customerId: params.customerId,
              automationId: automation.id,
              recipientPhone: params.recipientPhone,
              eventType: params.eventType,
              status: 'Pending',
              scheduledFor: deferredFor,
            },
            select: { id: true },
          })
          .catch(() => null);

        if (!existingPending) {
          await prisma.scheduledAutomationJob
            .create({
              data: {
                customerId: params.customerId,
                automationId: automation.id,
                appointmentId: params.appointmentId ?? null,
                invoiceId: params.invoiceId ?? null,
                contactId: params.contactId ?? null,
                eventType: params.eventType,
                recipientName: params.recipientName,
                recipientPhone: params.recipientPhone,
                scheduledFor: deferredFor,
                status: 'Pending',
                payload: {
                  ...(params.variables ?? {}),
                  timezone: effectiveTz,
                },
              },
            })
            .catch(() => {});
        }
      }

      await prisma.automationExecution.create({
        data: {
          customerId: params.customerId,
          automationId: automation.id,
          recipientName: params.recipientName,
          recipientPhone: params.recipientPhone,
          status: 'Skipped',
          reason: `Deferred due to quiet hours window until ${deferredFor.toISOString()}`,
          duplicateKey: null,
        },
      });
      return { status: 'Skipped', reason: 'Quiet hours active', deferredFor };
    }

    const consent = await this.checkRecipientConsent(prisma, {
      customerId: params.customerId,
      recipientPhone: params.recipientPhone,
      contactId: params.contactId,
    });
    if (!consent.allowed) {
      await prisma.automationExecution.create({
        data: {
          customerId: params.customerId,
          automationId: automation.id,
          recipientName: params.recipientName,
          recipientPhone: params.recipientPhone,
          status: 'Skipped',
          reason: consent.reason.slice(0, 255),
          duplicateKey: null,
        },
      });
      return { status: 'Skipped', reason: consent.reason };
    }

    const vars: Record<string, string> = {
      name: params.recipientName,
      phone: params.recipientPhone,
      ...(params.variables ?? {}),
    };

    const resolvedParams = this.resolveTemplateParameters({
      variableMappings: automation.variableMappings,
      templateBody: automation.template?.body,
      vars,
    });

    const bodyText = automation.template
      ? renderTemplateText(
          automation.template.body,
          resolvedParams.length > 0
            ? Object.fromEntries(resolvedParams.map((v, i) => [String(i + 1), v]))
            : vars
        )
      : renderTemplateText(
          automation.description || `Automated update: ${automation.name}`,
          vars
        );

    let execStatus: 'Success' | 'Failed' = 'Success';
    let execReason = 'WhatsApp message dispatched';

    if (this.whatsappDispatch) {
      const category: PricingCategory = automation.template?.category ?? 'Utility';
      const built: TemplateSendResult = automation.template
        ? this.buildTemplateComponents({
            template: automation.template,
            bodyParameters: resolvedParams,
            variableMappings: automation.variableMappings,
            vars,
          })
        : { ok: true, components: undefined };

      const res = !built.ok ? built : await this.whatsappDispatch.sendDirectMessage({
        customerId: params.customerId,
        phone: params.recipientPhone,
        contactName: params.recipientName,
        type: automation.template ? 'template' : 'text',
        body: bodyText,
        templateName: automation.template?.name,
        templateLanguage: automation.template?.language,
        templateComponents: built.components,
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

  async fireEventTrigger(
    input: FireEventTriggerInput & { now?: Date; deferIfQuietHours?: boolean }
  ): Promise<{
    matchedRules: number;
    executed: number;
    skipped: number;
    failed: number;
    deferredFor?: Date;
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
    let deferredFor: Date | undefined;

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
        contactId: input.contactId,
        appointmentId: input.appointmentId,
        invoiceId: input.invoiceId,
        now: input.now,
        deferIfQuietHours: input.deferIfQuietHours,
      });

      if (result.status === 'Success') executed += 1;
      else if (result.status === 'Skipped') {
        skipped += 1;
        if (result.deferredFor && (!deferredFor || result.deferredFor < deferredFor)) {
          deferredFor = result.deferredFor;
        }
      } else failed += 1;
    }

    return {
      matchedRules: matching.length,
      executed,
      skipped,
      failed,
      ...(deferredFor ? { deferredFor } : {}),
    };
  }

  async cancelPendingFollowUpsForLead(params: {
    customerId: string;
    phone: string;
  }): Promise<number> {
    const prisma = this.getPrisma();
    if (
      typeof (prisma as unknown as { scheduledAutomationJob?: unknown }).scheduledAutomationJob !==
      'object'
    ) {
      return 0;
    }

    const variants = normalizePhoneVariants(params.phone);
    if (variants.length === 0) return 0;

    const contactIds: string[] = [];
    const contactModel = (prisma as unknown as {
      contact?: { findMany?: (args: unknown) => Promise<Array<{ id: string }>> };
    }).contact;
    if (typeof contactModel?.findMany === 'function') {
      const contacts = await contactModel
        .findMany({
          where: {
            customerId: params.customerId,
            deletedAt: null,
            phone: { in: variants },
          },
          select: { id: true },
        })
        .catch(() => []);
      for (const c of contacts) {
        if (c.id) contactIds.push(c.id);
      }
    }

    const res = await prisma.scheduledAutomationJob.updateMany({
      where: {
        customerId: params.customerId,
        status: 'Pending',
        eventType: { in: Array.from(FOLLOW_UP_EVENT_TYPES) },
        OR: [
          { recipientPhone: { in: variants } },
          ...(contactIds.length > 0 ? [{ contactId: { in: contactIds } }] : []),
        ],
      },
      data: {
        status: 'Cancelled',
        cancelReason: 'Cancelled due to inbound lead reply',
      },
    });

    return res.count;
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

    const effectiveTz = await this.resolveTenantTimeZone(
      prisma,
      appointment.customerId,
      appointment.timezone
    );
    const appointmentAt = parseAppointmentDateTime(
      appointment.scheduledDate,
      appointment.scheduledTime,
      effectiveTz
    );
    if (!appointmentAt) {
      return { scheduledCount: 0 };
    }

    const now = options.now ?? new Date();
    const oneDayBefore = new Date(appointmentAt.getTime() - 24 * 60 * 60 * 1000);
    const twoHoursBefore = new Date(appointmentAt.getTime() - 2 * 60 * 60 * 1000);
    const localAppt = getLocalPartsInTimeZone(appointmentAt, effectiveTz);
    const morningOfDay = zonedLocalToUtc({
      year: localAppt.year,
      month: localAppt.month,
      day: localAppt.day,
      hour: 9,
      minute: 0,
      second: 0,
      timeZone: effectiveTz,
    });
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
            timezone: effectiveTz,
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
    if (data.workflowResumeNodeId) {
      const automation = await prisma.automation.findFirst({
        where: { id: data.automationId, customerId: data.customerId, deletedAt: null },
      });
      if (
        automation &&
        automation.conditions &&
        typeof automation.conditions === 'object' &&
        'workflowGraph' in automation.conditions
      ) {
        const graph = workflowGraphSchema.parse(
          (automation.conditions as { workflowGraph: unknown }).workflowGraph
        );
        await this.executeWorkflowGraph({
          automation,
          graph,
          recipientName: data.recipientName,
          recipientPhone: data.recipientPhone,
          replyText: data.replyText,
          buttonPayload: data.buttonPayload,
          variables: data.variables,
          startNodeId: data.workflowResumeNodeId,
          isTest: Boolean(data.isTest),
        });
        return;
      }
    }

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
        if (
          typeof (prisma.scheduledAutomationJob as unknown as { updateMany?: unknown })
            .updateMany === 'function'
        ) {
          const claimed = await prisma.scheduledAutomationJob.updateMany({
            where: { id: job.id, status: 'Pending' },
            data: { status: 'Processing' },
          });
          if (claimed.count === 0) continue;
        }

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
          now,
          deferIfQuietHours: false,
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

        if (summary.deferredFor && summary.executed === 0) {
          await prisma.scheduledAutomationJob.update({
            where: { id: job.id },
            data: {
              status: 'Pending',
              scheduledFor: summary.deferredFor,
            },
          });
        } else {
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
        }
        processedJobs += 1;
      }
    }

    // Daily birthday check across contacts with dateOfBirth matching today's MM-DD in tenant timezone
    if (typeof (prisma as unknown as { contact?: unknown }).contact === 'object') {
      const tzCache = new Map<string, string>();
      const BATCH_SIZE = 250;
      let cursorId: string | undefined;

      while (true) {
        const contactsWithDob = await prisma.contact.findMany({
          where: {
            deletedAt: null,
            dateOfBirth: { not: null },
            consentStatus: 'Opted_In',
          },
          select: {
            id: true,
            customerId: true,
            name: true,
            phone: true,
            dateOfBirth: true,
          },
          orderBy: { id: 'asc' },
          take: BATCH_SIZE,
          ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
        });

        if (contactsWithDob.length === 0) break;

        for (const contact of contactsWithDob) {
          if (!contact.dateOfBirth) continue;
          let tenantTz = tzCache.get(contact.customerId);
          if (!tenantTz) {
            tenantTz = await this.resolveTenantTimeZone(prisma, contact.customerId);
            tzCache.set(contact.customerId, tenantTz);
          }
          const localNow = getLocalPartsInTimeZone(now, tenantTz);
          const dob = new Date(contact.dateOfBirth);
          if (dob.getUTCMonth() + 1 !== localNow.month || dob.getUTCDate() !== localNow.day) {
            continue;
          }

          const res = await this.fireEventTrigger({
            customerId: contact.customerId,
            eventType: 'birthday',
            recipientName: contact.name,
            recipientPhone: contact.phone,
            contactId: contact.id,
            now,
            duplicateKey: `birthday:${contact.id}:${localNow.year}`,
            variables: { name: contact.name },
          });
          birthdaysTriggered += res.executed;
        }

        const lastId = contactsWithDob[contactsWithDob.length - 1]?.id;
        if (contactsWithDob.length < BATCH_SIZE || !lastId || lastId === cursorId) {
          break;
        }
        cursorId = lastId;
      }
    }

    return { processedJobs, birthdaysTriggered };
  }
}
