import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { parseEnv } from '../../src/config/env';
import {
  AutomationsService,
  computeNextQuietHoursEndUtc,
  isWithinQuietHours,
  parseAppointmentDateTime,
} from '../../src/modules/automations/automations.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

const META_SECRET = 'meta-app-secret-for-wa3-tests-123456';
const VERIFY_TOKEN = 'meta-verify-token-wa3-12345';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  META_APP_SECRET: META_SECRET,
  META_WEBHOOK_VERIFY_TOKEN: VERIFY_TOKEN,
});

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';

function signMetaPayload(raw: string): string {
  return `sha256=${crypto.createHmac('sha256', META_SECRET).update(raw).digest('hex')}`;
}

function createWa3MockPrisma() {
  const customers: Array<Record<string, unknown>> = [
    {
      id: CUST_A,
      brandingConfig: { timezone: 'Asia/Kolkata' },
    },
    {
      id: CUST_B,
      brandingConfig: { timezone: 'America/New_York' },
    },
  ];
  const channelAccounts: Array<Record<string, unknown>> = [
    {
      id: 'chan-a',
      customerId: CUST_A,
      channelType: 'WhatsApp',
      wabaId: 'waba-a',
      phoneNumberId: 'pn-a',
      status: 'connected',
      updatedAt: new Date(),
    },
    {
      id: 'chan-b',
      customerId: CUST_B,
      channelType: 'WhatsApp',
      wabaId: 'waba-b',
      phoneNumberId: 'pn-b',
      status: 'connected',
      updatedAt: new Date(),
    },
  ];
  const contacts: Array<Record<string, unknown>> = [];
  const leads: Array<Record<string, unknown>> = [];
  const conversations: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [];
  const automations: Array<Record<string, unknown>> = [];
  const automationExecutions: Array<Record<string, unknown>> = [];
  const scheduledAutomationJobs: Array<Record<string, unknown>> = [];
  const webhookEvents: Array<Record<string, unknown>> = [];

  const mockPrisma = {
    customer: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        customers.find((c) => c.id === where.id) ?? null,
    },
    channelAccount: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        channelAccounts.find(
          (c) =>
            (!where.channelType || c.channelType === where.channelType) &&
            (!where.phoneNumberId || c.phoneNumberId === where.phoneNumberId) &&
            (!where.wabaId || c.wabaId === where.wabaId)
        ) ?? null,
    },
    contact: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        contacts.find(
          (c) =>
            c.deletedAt === null &&
            (!where.id || c.id === where.id) &&
            (!where.customerId || c.customerId === where.customerId) &&
            (!where.phone || c.phone === where.phone)
        ) ?? null,
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        contacts.filter((c) => {
          if (c.deletedAt !== null) return false;
          if (where.customerId && c.customerId !== where.customerId) return false;
          if (where.consentStatus && c.consentStatus !== where.consentStatus) return false;
          if (where.dateOfBirth && c.dateOfBirth == null) return false;
          const phoneIn = (where.phone as { in?: string[] } | undefined)?.in;
          if (phoneIn && !phoneIn.includes(String(c.phone))) return false;
          return true;
        }),
      updateMany: async () => ({ count: 0 }),
    },
    lead: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        leads.find(
          (l) =>
            l.deletedAt === null &&
            (!where.customerId || l.customerId === where.customerId) &&
            (!where.phone || l.phone === where.phone)
        ) ?? null,
    },
    conversation: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        conversations.find(
          (c) =>
            c.customerId === where.customerId &&
            (!where.channel || c.channel === where.channel) &&
            (!where.externalContactId || c.externalContactId === where.externalContactId)
        ) ?? null,
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { customerId_channel_externalContactId: { customerId: string; channel: string; externalContactId: string } };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const key = where.customerId_channel_externalContactId;
        let conv = conversations.find(
          (c) =>
            c.customerId === key.customerId &&
            c.channel === key.channel &&
            c.externalContactId === key.externalContactId
        );
        if (!conv) {
          conv = { id: `conv-${conversations.length + 1}`, ...create };
          conversations.push(conv);
        } else {
          Object.assign(conv, {
            ...update,
            unreadCount: Number(conv.unreadCount ?? 0) + 1,
          });
        }
        return conv;
      },
    },
    message: {
      findUnique: async ({ where }: { where: { externalMessageId?: string } }) =>
        messages.find((m) => m.externalMessageId === where.externalMessageId) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `msg-${messages.length + 1}`, ...data };
        messages.push(row);
        return row;
      },
    },
    automation: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        automations.find(
          (a) =>
            a.id === where.id &&
            a.customerId === where.customerId &&
            (where.deletedAt === undefined || a.deletedAt === where.deletedAt)
        ) ?? null,
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        automations.filter(
          (a) =>
            a.customerId === where.customerId &&
            (!where.status || a.status === where.status) &&
            (where.deletedAt === undefined || a.deletedAt === where.deletedAt)
        ),
    },
    automationExecution: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        automationExecutions.find(
          (e) =>
            e.customerId === where.customerId &&
            e.automationId === where.automationId &&
            e.duplicateKey === where.duplicateKey &&
            e.status === where.status
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `exec-${automationExecutions.length + 1}`, ...data };
        automationExecutions.push(row);
        return row;
      },
    },
    scheduledAutomationJob: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        scheduledAutomationJobs.find((j) => {
          if (where.customerId && j.customerId !== where.customerId) return false;
          if (where.automationId && j.automationId !== where.automationId) return false;
          if (where.recipientPhone && j.recipientPhone !== where.recipientPhone) return false;
          if (where.eventType && j.eventType !== where.eventType) return false;
          if (where.status && j.status !== where.status) return false;
          if (
            where.scheduledFor instanceof Date &&
            j.scheduledFor instanceof Date &&
            j.scheduledFor.getTime() !== where.scheduledFor.getTime()
          ) {
            return false;
          }
          return true;
        }) ?? null,
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        const lte = (where.scheduledFor as { lte?: Date } | undefined)?.lte;
        return scheduledAutomationJobs.filter(
          (j) =>
            (!where.status || j.status === where.status) &&
            (!lte || (j.scheduledFor instanceof Date && j.scheduledFor.getTime() <= lte.getTime()))
        );
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `job-${scheduledAutomationJobs.length + 1}`, ...data };
        scheduledAutomationJobs.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = scheduledAutomationJobs.find((j) => j.id === where.id);
        if (!found) throw new Error('Job not found');
        Object.assign(found, data);
        return found;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        const eventIn = (where.eventType as { in?: string[] } | undefined)?.in;
        const orList = where.OR as Array<Record<string, unknown>> | undefined;
        for (const j of scheduledAutomationJobs) {
          if (where.id && j.id !== where.id) continue;
          if (where.customerId && j.customerId !== where.customerId) continue;
          if (where.status && j.status !== where.status) continue;
          if (eventIn && !eventIn.includes(String(j.eventType))) continue;
          if (orList) {
            const matchesOr = orList.some((cond) => {
              const phoneIn = (cond.recipientPhone as { in?: string[] } | undefined)?.in;
              if (phoneIn) return phoneIn.includes(String(j.recipientPhone));
              const cidIn = (cond.contactId as { in?: string[] } | undefined)?.in;
              if (cidIn) return cidIn.includes(String(j.contactId));
              return false;
            });
            if (!matchesOr) continue;
          }
          Object.assign(j, data);
          count += 1;
        }
        return { count };
      },
    },
    metaWebhookEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (webhookEvents.some((e) => e.idempotencyKey === data.idempotencyKey)) {
          const err = new Error('Unique constraint') as Error & { code?: string };
          err.code = 'P2002';
          throw err;
        }
        const row = { id: `evt-${webhookEvents.length + 1}`, attempts: 0, status: 'received', ...data };
        webhookEvents.push(row);
        return row;
      },
      findUnique: async ({ where }: { where: { id?: string; idempotencyKey?: string } }) =>
        webhookEvents.find(
          (e) =>
            (where.id && e.id === where.id) ||
            (where.idempotencyKey && e.idempotencyKey === where.idempotencyKey)
        ) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = webhookEvents.find((e) => e.id === where.id);
        if (!found) throw new Error('Event not found');
        Object.assign(found, data);
        return found;
      },
    },
  };

  return {
    mockPrisma: mockPrisma as unknown as PrismaClient,
    store: {
      customers,
      contacts,
      leads,
      conversations,
      messages,
      automations,
      automationExecutions,
      scheduledAutomationJobs,
    },
  };
}

describe('WA-3 Automation Reliability (Timezone, Quiet Hours, Consent, Reply Cancel)', () => {
  let store: ReturnType<typeof createWa3MockPrisma>['store'];
  let mockPrisma: PrismaClient;
  let sentDispatches: Array<Record<string, unknown>>;
  let automationsService: AutomationsService;
  let webhooksService: WebhooksService;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    const setup = createWa3MockPrisma();
    store = setup.store;
    mockPrisma = setup.mockPrisma;
    sentDispatches = [];

    const mockDispatch = {
      sendDirectMessage: async (params: Record<string, unknown>) => {
        sentDispatches.push(params);
        return { ok: true, messageId: `sent-${sentDispatches.length}` };
      },
    } as unknown as WhatsAppDispatchService;

    automationsService = new AutomationsService(() => mockPrisma, mockDispatch);
    webhooksService = new WebhooksService(() => mockPrisma, testEnv);
    webhooksService.setInboundReplyHandler(async (payload) => {
      await automationsService.cancelPendingFollowUpsForLead(payload);
    });
    app = createApp({ env: testEnv, webhooksService });
  });

  // =========================================================================
  // TIMEZONE (Tests 1-4)
  // =========================================================================
  it('1. schedules birthday reminders using tenant timezone (Asia/Kolkata) rather than UTC', async () => {
    // 2026-06-15 20:00 UTC is 2026-06-16 01:30 IST (already June 16 in Kolkata!)
    const now = new Date('2026-06-15T20:00:00.000Z');
    store.automations.push({
      id: 'auto-bday',
      customerId: CUST_A,
      type: 'birthday',
      name: 'Birthday Wish',
      status: 'Active',
      quietHours: { enabled: false },
      deletedAt: null,
      template: null,
    });
    store.contacts.push({
      id: 'c-bday',
      customerId: CUST_A,
      name: 'Asha',
      phone: '+919811111111',
      consentStatus: 'Opted_In',
      dateOfBirth: new Date('1994-06-16T00:00:00.000Z'),
      deletedAt: null,
    });

    const res = await automationsService.processDueScheduledJobs(now);
    expect(res.birthdaysTriggered).toBe(1);
    expect(sentDispatches).toHaveLength(1);
  });

  it('2 & 3. prefers appointment timezone over tenant timezone and stores UTC timestamps accurately', async () => {
    // CUST_A tenant is Asia/Kolkata, but appointment specifies America/New_York in winter (EST = UTC-5)
    await automationsService.scheduleAppointmentReminders(
      {
        id: 'appt-1',
        customerId: CUST_A,
        customerName: 'John',
        phone: '+12125550100',
        appointmentType: 'Consultation',
        scheduledDate: '2026-01-20',
        scheduledTime: '14:00',
        timezone: 'America/New_York',
        status: 'Scheduled',
      },
      { now: new Date('2026-01-18T00:00:00.000Z') }
    );

    const jobs = store.scheduledAutomationJobs;
    expect(jobs).toHaveLength(2);
    // 2026-01-20 14:00 EST = 19:00 UTC -> 24h before is 2026-01-19T19:00:00.000Z
    expect((jobs[0].scheduledFor as Date).toISOString()).toBe('2026-01-19T19:00:00.000Z');
    // Day reminder 9:00 AM EST = 14:00 UTC
    expect((jobs[1].scheduledFor as Date).toISOString()).toBe('2026-01-20T14:00:00.000Z');
  });

  it('4. handles Daylight Saving Time (EDT UTC-4 vs EST UTC-5) accurately', () => {
    const winterUtc = parseAppointmentDateTime('2026-01-15', '09:00', 'America/New_York');
    const summerUtc = parseAppointmentDateTime('2026-07-15', '09:00', 'America/New_York');
    expect(winterUtc?.toISOString()).toBe('2026-01-15T14:00:00.000Z'); // UTC-5
    expect(summerUtc?.toISOString()).toBe('2026-07-15T13:00:00.000Z'); // UTC-4
  });

  // =========================================================================
  // QUIET HOURS & 9 AM DEFERRAL (Tests 5-8)
  // =========================================================================
  it('5. defers message triggered inside quiet hours to 9:00 AM local timezone', async () => {
    store.automations.push({
      id: 'auto-lead',
      customerId: CUST_A,
      type: 'lead.created',
      name: 'Lead Followup',
      status: 'Active',
      quietHours: { enabled: true, startHour: 21, endHour: 9 },
      deletedAt: null,
      template: null,
    });
    store.contacts.push({
      id: 'c-1',
      customerId: CUST_A,
      name: 'Priya',
      phone: '+919822222222',
      consentStatus: 'Opted_In',
      deletedAt: null,
    });

    // 2026-05-10 17:00 UTC = 22:30 IST (inside 21:00-09:00 quiet hours in Asia/Kolkata)
    const nightUtc = new Date('2026-05-10T17:00:00.000Z');
    const res = await automationsService.executeAutomationForRecipient({
      automationId: 'auto-lead',
      customerId: CUST_A,
      recipientName: 'Priya',
      recipientPhone: '+919822222222',
      eventType: 'lead.created',
      now: nightUtc,
    });

    expect(res.status).toBe('Skipped');
    expect(res.reason).toBe('Quiet hours active');
    // Next 9:00 AM IST on 2026-05-11 = 2026-05-11T03:30:00.000Z
    expect(res.deferredFor?.toISOString()).toBe('2026-05-11T03:30:00.000Z');
    expect(sentDispatches).toHaveLength(0);
    expect(store.scheduledAutomationJobs).toHaveLength(1);
    expect((store.scheduledAutomationJobs[0].scheduledFor as Date).toISOString()).toBe(
      '2026-05-11T03:30:00.000Z'
    );
  });

  it('6. sends immediately outside quiet hours without deferral', async () => {
    store.automations.push({
      id: 'auto-lead',
      customerId: CUST_A,
      type: 'lead.created',
      name: 'Lead Followup',
      status: 'Active',
      quietHours: { enabled: true, startHour: 21, endHour: 9 },
      deletedAt: null,
      template: null,
    });
    store.contacts.push({
      id: 'c-1',
      customerId: CUST_A,
      name: 'Priya',
      phone: '+919822222222',
      consentStatus: 'Opted_In',
      deletedAt: null,
    });

    // 2026-05-10 08:30 UTC = 14:00 IST (outside quiet hours)
    const dayUtc = new Date('2026-05-10T08:30:00.000Z');
    const res = await automationsService.executeAutomationForRecipient({
      automationId: 'auto-lead',
      customerId: CUST_A,
      recipientName: 'Priya',
      recipientPhone: '+919822222222',
      eventType: 'lead.created',
      now: dayUtc,
    });

    expect(res.status).toBe('Success');
    expect(sentDispatches).toHaveLength(1);
    expect(store.scheduledAutomationJobs).toHaveLength(0);
  });

  it('7. keeps different tenants quiet-hours settings and timezones isolated', () => {
    // 2026-05-10 17:00 UTC = 22:30 IST (quiet) vs 13:00 EDT in New York (active)
    const instant = new Date('2026-05-10T17:00:00.000Z');
    expect(isWithinQuietHours({ enabled: true, startHour: 21, endHour: 9 }, instant, 'Asia/Kolkata')).toBe(true);
    expect(isWithinQuietHours({ enabled: true, startHour: 21, endHour: 9 }, instant, 'America/New_York')).toBe(false);
    expect(
      computeNextQuietHoursEndUtc({ startHour: 21, endHour: 9 }, instant, 'Asia/Kolkata').toISOString()
    ).toBe('2026-05-11T03:30:00.000Z');
  });

  it('8. prevents duplicate deferred jobs and duplicate messages on repeated quiet-hours triggers', async () => {
    store.automations.push({
      id: 'auto-lead',
      customerId: CUST_A,
      type: 'lead.created',
      name: 'Lead Followup',
      status: 'Active',
      quietHours: { enabled: true, startHour: 21, endHour: 9 },
      deletedAt: null,
      template: null,
    });
    store.contacts.push({
      id: 'c-1',
      customerId: CUST_A,
      name: 'Priya',
      phone: '+919822222222',
      consentStatus: 'Opted_In',
      deletedAt: null,
    });

    const nightUtc = new Date('2026-05-10T17:00:00.000Z');
    await automationsService.executeAutomationForRecipient({
      automationId: 'auto-lead',
      customerId: CUST_A,
      recipientName: 'Priya',
      recipientPhone: '+919822222222',
      eventType: 'lead.created',
      now: nightUtc,
    });
    await automationsService.executeAutomationForRecipient({
      automationId: 'auto-lead',
      customerId: CUST_A,
      recipientName: 'Priya',
      recipientPhone: '+919822222222',
      eventType: 'lead.created',
      now: nightUtc,
    });

    expect(store.scheduledAutomationJobs).toHaveLength(1);

    // Now run at 03:30 UTC (9:00 AM IST) -> executes once
    const morningUtc = new Date('2026-05-11T03:30:00.000Z');
    await automationsService.processDueScheduledJobs(morningUtc);
    expect(sentDispatches).toHaveLength(1);
    expect(store.scheduledAutomationJobs[0].status).toBe('Executed');
  });

  // =========================================================================
  // CONSENT ENFORCEMENT (Tests 9-12)
  // =========================================================================
  it('9, 10, 11. enforces Opted_In consent and blocks Opted_Out or missing/pending consent', async () => {
    store.automations.push({
      id: 'auto-1',
      customerId: CUST_A,
      type: 'appointment.booked',
      name: 'Appt Confirm',
      status: 'Active',
      quietHours: { enabled: false },
      deletedAt: null,
      template: null,
    });
    store.contacts.push(
      {
        id: 'c-in',
        customerId: CUST_A,
        name: 'Opted In',
        phone: '+919800000001',
        consentStatus: 'Opted_In',
        deletedAt: null,
      },
      {
        id: 'c-out',
        customerId: CUST_A,
        name: 'Opted Out',
        phone: '+919800000002',
        consentStatus: 'Opted_Out',
        deletedAt: null,
      },
      {
        id: 'c-pending',
        customerId: CUST_A,
        name: 'Pending',
        phone: '+919800000003',
        consentStatus: 'Consent_Pending',
        deletedAt: null,
      }
    );

    const ok = await automationsService.executeAutomationForRecipient({
      automationId: 'auto-1',
      customerId: CUST_A,
      recipientName: 'Opted In',
      recipientPhone: '+919800000001',
      eventType: 'appointment.booked',
    });
    const out = await automationsService.executeAutomationForRecipient({
      automationId: 'auto-1',
      customerId: CUST_A,
      recipientName: 'Opted Out',
      recipientPhone: '+919800000002',
      eventType: 'appointment.booked',
    });
    const pend = await automationsService.executeAutomationForRecipient({
      automationId: 'auto-1',
      customerId: CUST_A,
      recipientName: 'Pending',
      recipientPhone: '+919800000003',
      eventType: 'appointment.booked',
    });
    const unknown = await automationsService.executeAutomationForRecipient({
      automationId: 'auto-1',
      customerId: CUST_A,
      recipientName: 'Unknown',
      recipientPhone: '+919800000099',
      eventType: 'appointment.booked',
    });

    expect(ok.status).toBe('Success');
    expect(out.status).toBe('Skipped');
    expect(out.reason).toContain('opted out');
    expect(pend.status).toBe('Skipped');
    expect(pend.reason).toContain('opt-in consent');
    expect(unknown.status).toBe('Skipped');
    expect(sentDispatches).toHaveLength(1);
  });

  it('12. blocks sending when consent changes to Opted_Out after job was scheduled', async () => {
    store.automations.push({
      id: 'auto-rem',
      customerId: CUST_A,
      type: 'appointment.reminder',
      name: 'Reminder',
      status: 'Active',
      quietHours: { enabled: false },
      deletedAt: null,
      template: null,
    });
    store.contacts.push({
      id: 'c-in',
      customerId: CUST_A,
      name: 'Later OptOut',
      phone: '+919800000005',
      consentStatus: 'Opted_In',
      deletedAt: null,
    });
    store.scheduledAutomationJobs.push({
      id: 'job-due-1',
      customerId: CUST_A,
      contactId: 'c-in',
      eventType: 'appointment.reminder',
      recipientName: 'Later OptOut',
      recipientPhone: '+919800000005',
      scheduledFor: new Date('2026-05-10T10:00:00.000Z'),
      status: 'Pending',
      payload: {},
    });

    // Contact opts out before the scheduled job runs
    store.contacts[0].consentStatus = 'Opted_Out';

    await automationsService.processDueScheduledJobs(new Date('2026-05-10T10:05:00.000Z'));
    expect(sentDispatches).toHaveLength(0);
    expect(store.scheduledAutomationJobs[0].status).toBe('Skipped');
  });

  // =========================================================================
  // FOLLOW-UP CANCELLATION ON INBOUND REPLY (Tests 13-18)
  // =========================================================================
  it('13, 14, 15, 16, 17. inbound reply cancels only pending follow-ups for that lead & tenant, is idempotent, and preserves completed & unrelated jobs', async () => {
    store.contacts.push({
      id: 'c-lead-a',
      customerId: CUST_A,
      name: 'Lead A',
      phone: '+919812345678',
      consentStatus: 'Opted_In',
      deletedAt: null,
    });

    store.scheduledAutomationJobs.push(
      {
        id: 'job-followup-pending',
        customerId: CUST_A,
        contactId: 'c-lead-a',
        eventType: 'lead.created',
        recipientName: 'Lead A',
        recipientPhone: '+919812345678',
        scheduledFor: new Date('2026-05-12T10:00:00.000Z'),
        status: 'Pending',
      },
      {
        id: 'job-followup-done',
        customerId: CUST_A,
        contactId: 'c-lead-a',
        eventType: 'lead.followup',
        recipientName: 'Lead A',
        recipientPhone: '+919812345678',
        scheduledFor: new Date('2026-05-09T10:00:00.000Z'),
        status: 'Executed',
      },
      {
        id: 'job-appt-unrelated',
        customerId: CUST_A,
        contactId: 'c-lead-a',
        eventType: 'appointment.reminder',
        recipientName: 'Lead A',
        recipientPhone: '+919812345678',
        scheduledFor: new Date('2026-05-12T11:00:00.000Z'),
        status: 'Pending',
      },
      {
        id: 'job-tenant-b',
        customerId: CUST_B,
        eventType: 'lead.created',
        recipientName: 'Lead B',
        recipientPhone: '+919812345678',
        scheduledFor: new Date('2026-05-12T10:00:00.000Z'),
        status: 'Pending',
      }
    );

    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-a',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'pn-a' },
                messages: [
                  {
                    id: 'wamid.reply.1',
                    from: '919812345678',
                    type: 'text',
                    text: { body: 'Yes, tell me more' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(payload);
    const sig = signMetaPayload(raw);

    const res1 = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sig)
      .send(raw);
    expect(res1.status).toBe(200);

    expect(store.scheduledAutomationJobs[0].status).toBe('Cancelled');
    expect(store.scheduledAutomationJobs[0].cancelReason).toContain('inbound lead reply');
    expect(store.scheduledAutomationJobs[1].status).toBe('Executed');
    expect(store.scheduledAutomationJobs[2].status).toBe('Pending');
    expect(store.scheduledAutomationJobs[3].status).toBe('Pending');

    // Duplicate webhook replay remains safe & consistent
    const res2 = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sig)
      .send(raw);
    expect(res2.status).toBe(200);
    expect(res2.body.data.duplicate).toBe(true);
    expect(store.scheduledAutomationJobs[2].status).toBe('Pending');
    expect(store.scheduledAutomationJobs[3].status).toBe('Pending');
  });

  it('18. handles race condition safely when job is cancelled right before scheduler claims it', async () => {
    store.automations.push({
      id: 'auto-fu',
      customerId: CUST_A,
      type: 'lead.created',
      name: 'Followup',
      status: 'Active',
      quietHours: { enabled: false },
      deletedAt: null,
      template: null,
    });
    store.contacts.push({
      id: 'c-race',
      customerId: CUST_A,
      name: 'Race Lead',
      phone: '+919877777777',
      consentStatus: 'Opted_In',
      deletedAt: null,
    });
    store.scheduledAutomationJobs.push({
      id: 'job-race',
      customerId: CUST_A,
      contactId: 'c-race',
      eventType: 'lead.created',
      recipientName: 'Race Lead',
      recipientPhone: '+919877777777',
      scheduledFor: new Date('2026-05-10T10:00:00.000Z'),
      status: 'Pending',
      payload: {},
    });

    // Simulate concurrent reply cancelling the job before processDueScheduledJobs claims it
    await automationsService.cancelPendingFollowUpsForLead({
      customerId: CUST_A,
      phone: '919877777777',
    });

    const proc = await automationsService.processDueScheduledJobs(new Date('2026-05-10T10:01:00.000Z'));
    expect(proc.processedJobs).toBe(0);
    expect(sentDispatches).toHaveLength(0);
    expect(store.scheduledAutomationJobs[0].status).toBe('Cancelled');
  });
});
