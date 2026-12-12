import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { AppointmentsService } from '../../src/modules/appointments/appointments.service';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';
import { PaymentsService } from '../../src/modules/payments/payments.service';
import { ReportsService } from '../../src/modules/reports/reports.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});

const UUID_CUST_1 = '11111111-1111-4111-8111-111111111111';
const UUID_ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_AGENT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function createMockPrisma() {
  const campaigns: Array<Record<string, unknown>> = [];
  const campaignRecipients: Array<Record<string, unknown>> = [];
  const audienceGroups: Array<Record<string, unknown>> = [];
  const audienceContacts: Array<Record<string, unknown>> = [];
  const automations: Array<Record<string, unknown>> = [];
  const automationExecutions: Array<Record<string, unknown>> = [];
  const appointments: Array<Record<string, unknown>> = [];
  const paymentInvoices: Array<Record<string, unknown>> = [];

  const mockPrisma = {
    campaign: {
      findMany: async () => campaigns.filter((c) => c.deletedAt === null),
      count: async () => campaigns.filter((c) => c.deletedAt === null).length,
      findFirst: async ({ where }: { where: { id: string; customerId?: string } }) =>
        campaigns.find(
          (c) =>
            c.id === where.id &&
            c.deletedAt === null &&
            (!where.customerId || c.customerId === where.customerId)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `61000000-0000-4000-8000-00000000000${campaigns.length + 1}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
          ...data,
        };
        campaigns.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = campaigns.find((c) => c.id === where.id);
        if (!found) throw new Error('Campaign not found');
        Object.assign(found, data);
        return found;
      },
    },
    campaignRecipient: {
      createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
        campaignRecipients.push(...data);
        return { count: data.length };
      },
    },
    audienceGroup: {
      findMany: async () => audienceGroups.map((g) => ({ ...g, _count: { contacts: audienceContacts.length } })),
      upsert: async ({ create }: { create: Record<string, unknown> }) => {
        const created = { id: `grp-${audienceGroups.length + 1}`, ...create };
        audienceGroups.push(created);
        return created;
      },
    },
    audienceContact: {
      upsert: async ({ create }: { create: Record<string, unknown> }) => {
        const created = { id: `ac-${audienceContacts.length + 1}`, ...create };
        audienceContacts.push(created);
        return created;
      },
    },
    automation: {
      findMany: async () => automations.filter((a) => a.deletedAt === null),
      count: async () => automations.filter((a) => a.deletedAt === null).length,
      findFirst: async ({ where }: { where: { id: string; customerId?: string } }) =>
        automations.find(
          (a) =>
            a.id === where.id &&
            a.deletedAt === null &&
            (!where.customerId || a.customerId === where.customerId)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `62000000-0000-4000-8000-00000000000${automations.length + 1}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
          ...data,
        };
        automations.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = automations.find((a) => a.id === where.id);
        if (!found) throw new Error('Automation not found');
        Object.assign(found, data);
        return found;
      },
    },
    automationExecution: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const exec = { id: `exec-${automationExecutions.length + 1}`, executedAt: new Date(), ...data };
        automationExecutions.push(exec);
        return exec;
      },
    },
    appointment: {
      findMany: async () => appointments,
      count: async () => appointments.length,
      findFirst: async ({ where }: { where: { id: string; customerId?: string } }) =>
        appointments.find(
          (a) => a.id === where.id && (!where.customerId || a.customerId === where.customerId)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `63000000-0000-4000-8000-00000000000${appointments.length + 1}`,
          status: 'Scheduled',
          createdAt: new Date(),
          ...data,
        };
        appointments.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = appointments.find((a) => a.id === where.id);
        if (!found) throw new Error('Appointment not found');
        Object.assign(found, data);
        return found;
      },
    },
    paymentInvoice: {
      findMany: async () => paymentInvoices,
      count: async () => paymentInvoices.length,
      findUnique: async ({
        where,
      }: {
        where: { customerId_invoiceNumber: { customerId: string; invoiceNumber: string } };
      }) =>
        paymentInvoices.find(
          (p) =>
            p.customerId === where.customerId_invoiceNumber.customerId &&
            p.invoiceNumber === where.customerId_invoiceNumber.invoiceNumber
        ) ?? null,
      findFirst: async ({ where }: { where: { id: string; customerId?: string } }) =>
        paymentInvoices.find(
          (p) => p.id === where.id && (!where.customerId || p.customerId === where.customerId)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `64000000-0000-4000-8000-00000000000${paymentInvoices.length + 1}`,
          createdAt: new Date(),
          ...data,
        };
        paymentInvoices.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = paymentInvoices.find((p) => p.id === where.id);
        if (!found) throw new Error('Invoice not found');
        Object.assign(found, data);
        return found;
      },
    },
    lead: { count: async () => 10 },
    message: { count: async () => 25 },
    conversation: { count: async () => 5 },
    user: {
      findMany: async () => [
        {
          id: UUID_AGENT_1,
          name: '=AgentOne',
          email: 'agent@acme.com',
          status: 'Active',
          _count: { assignedLeads: 4, assignedConversations: 3, sentMessages: 12 },
        },
      ],
    },
    $transaction: async <T>(arg: (tx: unknown) => Promise<T>) => arg(mockPrisma),
  };

  return { prisma: mockPrisma as unknown as PrismaClient };
}

describe('Batch 2: Campaigns, Audiences, Automations, Appointments, Payments & Reports', () => {
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let agentToken: string;

  beforeEach(() => {
    const store = createMockPrisma();
    app = createApp({
      env: testEnv,
      campaignsService: new CampaignsService(() => store.prisma),
      automationsService: new AutomationsService(() => store.prisma),
      appointmentsService: new AppointmentsService(() => store.prisma),
      paymentsService: new PaymentsService(() => store.prisma),
      reportsService: new ReportsService(() => store.prisma),
    });

    adminToken = signAccessToken(
      {
        sub: UUID_ADMIN_1,
        customerId: UUID_CUST_1,
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        email: 'admin@acme.com',
      },
      testEnv
    );
    agentToken = signAccessToken(
      {
        sub: UUID_AGENT_1,
        customerId: UUID_CUST_1,
        role: ACTIVE_ROLES.AGENT,
        dashboardTier: DASHBOARD_TIERS.AGENT,
        email: 'agent@acme.com',
      },
      testEnv
    );
  });

  it('manages campaigns lifecycle, audience CSV import, and blocks AGENT', async () => {
    const agentDenied = await request(app)
      .get('/api/v1/campaigns')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(agentDenied.status).toBe(403);

    const importRes = await request(app)
      .post('/api/v1/audiences/import-csv')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        groupName: 'Diwali VIPs',
        contacts: [{ name: 'Aarav', phone: '+919800000010' }],
      });
    expect(importRes.status).toBe(201);
    expect(importRes.body.data.importedCount).toBe(1);

    const createCamp = await request(app)
      .post('/api/v1/campaigns')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Diwali Broadcast',
        recipients: [{ name: 'Aarav', phone: '+919800000010' }],
      });
    expect(createCamp.status).toBe(201);
    const campId = createCamp.body.data.id as string;

    const sendRes = await request(app)
      .post(`/api/v1/campaigns/${campId}/send`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(sendRes.status).toBe(200);
    expect(sendRes.body.data.status).toBe('Running');

    const pauseRes = await request(app)
      .post(`/api/v1/campaigns/${campId}/pause`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body.data.status).toBe('Paused');
  });

  it('supports automations, appointments, payment invoices, and formula-safe agent reports', async () => {
    const autoRes = await request(app)
      .post('/api/v1/automations')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Birthday Wish',
        type: 'birthday',
        triggerType: 'SCHEDULE_ANNUAL',
      });
    expect(autoRes.status).toBe(201);

    const testAuto = await request(app)
      .post(`/api/v1/automations/${autoRes.body.data.id}/test`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ recipientPhone: '+919800000011' });
    expect(testAuto.status).toBe(201);
    expect(testAuto.body.data.isTest).toBe(true);

    const apptRes = await request(app)
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        customerName: 'Neha',
        phone: '+919800000012',
        appointmentType: 'Demo Call',
        scheduledDate: '2026-12-10',
        scheduledTime: '11:00',
      });
    expect(apptRes.status).toBe(201);

    const invRes = await request(app)
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        invoiceNumber: 'INV-2026-001',
        clientName: 'Neha',
        phone: '+919800000012',
        totalAmount: 500,
        paidAmount: 200,
        dueDate: '2026-12-20T00:00:00.000Z',
      });
    expect(invRes.status).toBe(201);
    expect(invRes.body.data.status).toBe('Partially_Paid');
    expect(invRes.body.data.outstandingAmount).toBe(300);

    const reportRes = await request(app)
      .get('/api/v1/reports/agents/export')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(reportRes.status).toBe(200);
    expect(reportRes.text).toContain("'=AgentOne");
  });
});
