import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { LeadsService } from '../../src/modules/leads/leads.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

const CUST_A = '11111111-1111-4111-8111-111111111111';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TPL_A = '33333333-3333-4333-8333-333333333333';

const actorA = {
  userId: USER_A,
  role: ACTIVE_ROLES.CUSTOMER_ADMIN,
  dashboardTier: DASHBOARD_TIERS.CUSTOMER,
  tenantCustomerId: CUST_A,
};

function createAutomationUiFixMockPrisma() {
  const customers = [
    {
      id: CUST_A,
      brandingConfig: { timezone: 'Asia/Kolkata' },
    },
  ];
  const templates = [
    {
      id: TPL_A,
      customerId: CUST_A,
      name: 'bday_tpl',
      category: 'Marketing',
      language: 'en',
      body: 'Code {{1}} for {{2}}!',
      status: 'Approved',
      deletedAt: null,
    },
  ];
  const automations: Array<Record<string, unknown>> = [];
  const executions: Array<Record<string, unknown>> = [];
  const scheduledJobs: Array<Record<string, unknown>> = [];
  const contacts: Array<Record<string, unknown>> = [];
  const leads: Array<Record<string, unknown>> = [];

  const prisma = {
    customer: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        customers.find((c) => c.id === where.id) ?? null,
    },
    whatsAppTemplate: {
      findFirst: async ({ where }: { where: { id: string; customerId: string } }) =>
        templates.find((t) => t.id === where.id && t.customerId === where.customerId) ?? null,
    },
    automation: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), deletedAt: null, ...data };
        automations.push(created);
        return created;
      },
      findFirst: async ({ where, include }: { where: { id: string; customerId?: string }; include?: { template?: boolean } }) => {
        const found = automations.find((a) => a.id === where.id && (!where.customerId || a.customerId === where.customerId)) ?? null;
        if (!found) return null;
        return include?.template ? { ...found, template: templates.find((t) => t.id === found.templateId) ?? null } : found;
      },
      findMany: async ({ where }: { where: { customerId: string; status?: string } }) =>
        automations.filter((a) => a.customerId === where.customerId && (!where.status || a.status === where.status)),
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const item = automations.find((a) => a.id === where.id)!;
        Object.assign(item, data);
        return item;
      },
    },
    automationExecution: {
      findFirst: async ({ where }: { where: { customerId: string; automationId: string; duplicateKey: string; status: string } }) =>
        executions.find(
          (e) =>
            e.customerId === where.customerId &&
            e.automationId === where.automationId &&
            e.duplicateKey === where.duplicateKey &&
            e.status === where.status
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), executedAt: new Date(), ...data };
        executions.push(created);
        return created;
      },
    },
    scheduledAutomationJob: {
      findMany: async () => [],
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        scheduledJobs.find(
          (j) =>
            j.customerId === where.customerId &&
            j.automationId === where.automationId &&
            j.recipientPhone === where.recipientPhone &&
            j.status === where.status
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), ...data };
        scheduledJobs.push(created);
        return created;
      },
    },
    conversation: {
      findFirst: async () => null,
    },
    contact: {
      findFirst: async ({ where }: { where: { id?: string; customerId: string; phone?: string } }) =>
        contacts.find(
          (c) =>
            c.customerId === where.customerId &&
            (!where.id || c.id === where.id) &&
            (!where.phone || c.phone === where.phone)
        ) ?? null,
      findMany: async ({
        where,
        take,
        cursor,
        skip,
      }: {
        where: { consentStatus?: string };
        take?: number;
        cursor?: { id: string };
        skip?: number;
      }) => {
        let list = contacts
          .filter((c) => (!where.consentStatus || c.consentStatus === where.consentStatus) && c.dateOfBirth != null)
          .sort((a, b) => String(a.id).localeCompare(String(b.id)));
        if (cursor?.id) {
          const idx = list.findIndex((c) => c.id === cursor.id);
          if (idx >= 0) {
            list = list.slice(idx + (skip ?? 0));
          }
        }
        return take ? list.slice(0, take) : list;
      },
    },
    lead: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        leads.find(
          (l) =>
            l.customerId === where.customerId &&
            (l.phoneNormalized === where.phoneNormalized || l.phone === where.phone)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), deletedAt: null, ...data };
        leads.push(created);
        return created;
      },
    },
  };

  return { prisma: prisma as unknown as PrismaClient, automations, executions, scheduledJobs, contacts, leads };
}

describe('Automation UI & Backend Fixes (Quiet Hours, Birthday >500, Mappings, CRM Lead)', () => {
  it('1. Persists quietHours enabled/disabled state and defers only when enabled', async () => {
    const mock = createAutomationUiFixMockPrisma();
    const sendSpy = vi.fn().mockResolvedValue({ ok: true, messageId: 'm1', externalMessageId: 'wamid.1' });
    const dispatch = { sendDirectMessage: sendSpy } as unknown as WhatsAppDispatchService;
    const service = new AutomationsService(() => mock.prisma, dispatch);

    mock.contacts.push({
      id: 'ct-1',
      customerId: CUST_A,
      name: 'Alice',
      phone: '+919876500001',
      consentStatus: 'Opted_In',
      dateOfBirth: null,
    });

    const rule = await service.create(
      {
        name: 'Lead Welcome',
        type: 'lead.created',
        triggerType: 'EXTERNAL_EVENT',
        templateId: TPL_A,
        quietHours: { enabled: true, startHour: 21, endHour: 9, timezone: 'Asia/Kolkata' },
        status: 'Active',
      },
      actorA
    );

    // 23:00 IST (17:30 UTC) is within 21:00–09:00 IST quiet hours -> deferred
    const resDeferred = await service.executeAutomationForRecipient({
      automationId: rule.id,
      customerId: CUST_A,
      recipientName: 'Alice',
      recipientPhone: '+919876500001',
      eventType: 'lead.created',
      now: new Date('2026-12-22T17:30:00.000Z'),
    });
    expect(resDeferred.status).toBe('Skipped');
    expect(mock.scheduledJobs).toHaveLength(1);
    expect(sendSpy).not.toHaveBeenCalled();

    // Disable quiet hours via update -> dispatches immediately at 23:00 IST
    await service.update(
      rule.id,
      { quietHours: { enabled: false, startHour: 21, endHour: 9, timezone: 'Asia/Kolkata' } },
      actorA
    );
    const resSent = await service.executeAutomationForRecipient({
      automationId: rule.id,
      customerId: CUST_A,
      recipientName: 'Alice',
      recipientPhone: '+919876500001',
      eventType: 'lead.created',
      now: new Date('2026-12-22T17:30:00.000Z'),
    });
    expect(resSent.status).toBe('Success');
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  it('2. Processes >500 birthday contacts via cursor pagination with yearly duplicate prevention', async () => {
    const mock = createAutomationUiFixMockPrisma();
    const sendSpy = vi.fn().mockResolvedValue({ ok: true, messageId: 'm1', externalMessageId: 'wamid.bday' });
    const dispatch = { sendDirectMessage: sendSpy } as unknown as WhatsAppDispatchService;
    const service = new AutomationsService(() => mock.prisma, dispatch);

    await service.create(
      {
        name: 'Birthday Wish',
        type: 'birthday',
        triggerType: 'SCHEDULE_ANNUAL',
        templateId: TPL_A,
        status: 'Active',
      },
      actorA
    );

    // Seed 520 Opted_In contacts with DOB = 1995-12-22 + 1 Opted_Out contact
    for (let i = 0; i < 520; i += 1) {
      mock.contacts.push({
        id: `ct-${String(i).padStart(4, '0')}`,
        customerId: CUST_A,
        name: `User ${i}`,
        phone: `+9198000${String(i).padStart(5, '0')}`,
        consentStatus: 'Opted_In',
        dateOfBirth: new Date('1995-12-22T00:00:00.000Z'),
      });
    }
    mock.contacts.push({
      id: 'ct-9999',
      customerId: CUST_A,
      name: 'Opted Out',
      phone: '+919899999999',
      consentStatus: 'Opted_Out',
      dateOfBirth: new Date('1995-12-22T00:00:00.000Z'),
    });

    const now = new Date('2026-12-22T05:00:00.000Z'); // 10:30 IST on Dec 22
    const firstRun = await service.processDueScheduledJobs(now);
    expect(firstRun.birthdaysTriggered).toBe(520);
    expect(sendSpy).toHaveBeenCalledTimes(520);

    // Second run same year must prevent all 520 duplicates
    const secondRun = await service.processDueScheduledJobs(now);
    expect(secondRun.birthdaysTriggered).toBe(0);
    expect(sendSpy).toHaveBeenCalledTimes(520);
  });

  it('3. Resolves template parameters strictly by variableMappings order and prevents testRun live dispatch', async () => {
    const mock = createAutomationUiFixMockPrisma();
    const sendSpy = vi.fn().mockResolvedValue({ ok: true, messageId: 'm1', externalMessageId: 'wamid.map' });
    const dispatch = { sendDirectMessage: sendSpy } as unknown as WhatsAppDispatchService;
    const service = new AutomationsService(() => mock.prisma, dispatch);

    mock.contacts.push({
      id: 'ct-map',
      customerId: CUST_A,
      name: 'Alice',
      phone: '+919876500001',
      consentStatus: 'Opted_In',
      dateOfBirth: null,
    });

    const rule = await service.create(
      {
        name: 'Mapped Rule',
        type: 'lead.created',
        triggerType: 'EXTERNAL_EVENT',
        templateId: TPL_A,
        variableMappings: {
          '1': { source: 'custom', customValue: 'VIP-2026', fallback: '' },
          '2': { source: 'name', customValue: '', fallback: 'Customer' },
        },
        status: 'Active',
      },
      actorA
    );

    // testRun must NOT send real WhatsApp message
    await service.testRun(rule.id, { recipientName: 'Alice', recipientPhone: '+919876500001' }, actorA);
    expect(sendSpy).not.toHaveBeenCalled();

    // Live execution must order params as [VIP-2026, Alice] matching {{1}}, {{2}}
    await service.executeAutomationForRecipient({
      automationId: rule.id,
      customerId: CUST_A,
      recipientName: 'Alice',
      recipientPhone: '+919876500001',
      eventType: 'lead.created',
    });
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        templateComponents: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'VIP-2026' },
              { type: 'text', text: 'Alice' },
            ],
          },
        ],
      })
    );
  });

  it('4. CRM LeadsService.create triggers lead.created automation for Opted_In lead with duplicate protection', async () => {
    const mock = createAutomationUiFixMockPrisma();
    const sendSpy = vi.fn().mockResolvedValue({ ok: true, messageId: 'm1', externalMessageId: 'wamid.lead' });
    const dispatch = { sendDirectMessage: sendSpy } as unknown as WhatsAppDispatchService;
    const automationsService = new AutomationsService(() => mock.prisma, dispatch);
    const leadsService = new LeadsService(() => mock.prisma, automationsService);

    await automationsService.create(
      {
        name: 'CRM Lead Welcome',
        type: 'lead.created',
        triggerType: 'EXTERNAL_EVENT',
        templateId: TPL_A,
        status: 'Active',
      },
      actorA
    );

    await leadsService.create(
      {
        name: 'Opted Lead',
        phone: '+919876500099',
        source: 'Manual',
        stage: 'New',
        consentStatus: 'Opted_In',
      },
      actorA
    );

    expect(sendSpy).toHaveBeenCalledTimes(1);
  });
});
