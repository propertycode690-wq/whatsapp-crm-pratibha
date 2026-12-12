import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { ContactsService } from '../../src/modules/contacts/contacts.service';
import { LeadsService } from '../../src/modules/leads/leads.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});

const UUID_CUST_1 = '11111111-1111-4111-8111-111111111111';
const UUID_CUST_2 = '22222222-2222-4222-8222-222222222222';
const UUID_ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_AGENT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const UUID_AGENT_OTHER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const UUID_LEAD_1 = '10000000-0000-4000-8000-000000000001';
const UUID_LEAD_2 = '10000000-0000-4000-8000-000000000002';
const UUID_LEAD_TENANT2 = '20000000-0000-4000-8000-000000000001';
const UUID_CONTACT_1 = '30000000-0000-4000-8000-000000000001';

function createMockPrisma() {
  const users = [
    { id: UUID_ADMIN_1, customerId: UUID_CUST_1, name: 'Admin 1', email: 'admin@t1.com', deletedAt: null },
    { id: UUID_AGENT_1, customerId: UUID_CUST_1, name: 'Agent 1', email: 'agent@t1.com', deletedAt: null },
  ];

  const leads: Array<Record<string, unknown>> = [
    {
      id: UUID_LEAD_1,
      customerId: UUID_CUST_1,
      assignedTo: UUID_AGENT_1,
      name: '=HYPERLINK("http://evil")',
      phone: '+919876543210',
      email: 'lead1@acme.com',
      companyName: 'Acme',
      source: 'WhatsApp',
      stage: 'New',
      consentStatus: 'Opted_In',
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    },
    {
      id: UUID_LEAD_2,
      customerId: UUID_CUST_1,
      assignedTo: UUID_AGENT_OTHER,
      name: 'Other Agent Lead',
      phone: '+919876543211',
      email: null,
      companyName: null,
      source: 'Manual',
      stage: 'Qualified',
      consentStatus: 'Consent_Pending',
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    },
    {
      id: UUID_LEAD_TENANT2,
      customerId: UUID_CUST_2,
      assignedTo: null,
      name: 'Tenant 2 Lead',
      phone: '+919876543299',
      email: 't2@beta.com',
      companyName: 'Beta',
      source: 'Manual',
      stage: 'New',
      consentStatus: 'Consent_Pending',
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    },
  ];

  const contacts: Array<Record<string, unknown>> = [
    {
      id: UUID_CONTACT_1,
      customerId: UUID_CUST_1,
      leadId: UUID_LEAD_1,
      assignedTo: UUID_AGENT_1,
      name: '+SUM(1,2)',
      phone: '+919876543210',
      email: 'c1@acme.com',
      companyName: 'Acme',
      channel: 'WhatsApp',
      label: 'VIP',
      consentStatus: 'Opted_In',
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    },
  ];

  const leadNotes: Array<Record<string, unknown>> = [];
  const auditLogs: Array<Record<string, unknown>> = [];

  const filterLeads = (where: Record<string, unknown>) =>
    leads.filter((l) => {
      if (l.deletedAt !== null) return false;
      if (where.id && l.id !== where.id) return false;
      if (where.customerId && l.customerId !== where.customerId) return false;
      if (where.phone && l.phone !== where.phone) return false;
      if (where.phoneNormalized && (l.phoneNormalized ?? l.phone) !== where.phoneNormalized) {
        return false;
      }
      if (Array.isArray(where.AND)) {
        const orRule = (where.AND[0] as { OR: Array<{ assignedTo?: string | null; customerId?: string | null }> }).OR;
        const allowed = orRule.some(
          (r) =>
            l.assignedTo === r.assignedTo &&
            (r.customerId === undefined || l.customerId === r.customerId)
        );
        if (!allowed) return false;
      }
      if (Array.isArray(where.OR)) {
        const allowed = (where.OR as Array<{ assignedTo?: string | null; customerId?: string | null }>).some(
          (r) =>
            l.assignedTo === r.assignedTo &&
            (r.customerId === undefined || l.customerId === r.customerId)
        );
        if (!allowed) return false;
      }
      return true;
    });

  const mockPrisma = {
    user: {
      findFirst: async ({ where }: { where: { id: string; customerId?: string; deletedAt: null } }) =>
        users.find((u) => u.id === where.id && (!where.customerId || u.customerId === where.customerId)) ?? null,
    },
    lead: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => filterLeads(where),
      count: async ({ where }: { where: Record<string, unknown> }) => filterLeads(where).length,
      findFirst: async ({ where }: { where: Record<string, unknown> }) => filterLeads(where)[0] ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `40000000-0000-4000-8000-00000000000${leads.length + 1}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
          ...data,
        };
        leads.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = leads.find((l) => l.id === where.id);
        if (!found) throw new Error('Lead not found');
        Object.assign(found, data, { updatedAt: new Date() });
        return found;
      },
    },
    leadNote: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const note = { id: `note-${leadNotes.length + 1}`, createdAt: new Date(), ...data };
        leadNotes.push(note);
        return note;
      },
      updateMany: async () => ({ count: 0 }),
    },
    contact: {
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        contacts.filter(
          (c) => c.deletedAt === null && (!where.customerId || c.customerId === where.customerId)
        ),
      count: async ({ where }: { where: Record<string, unknown> }) =>
        contacts.filter(
          (c) => c.deletedAt === null && (!where.customerId || c.customerId === where.customerId)
        ).length,
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        contacts.find(
          (c) =>
            c.deletedAt === null &&
            (!where.id || c.id === where.id) &&
            (!where.customerId || c.customerId === where.customerId) &&
            (!where.phone || c.phone === where.phone)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `50000000-0000-4000-8000-00000000000${contacts.length + 1}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
          ...data,
        };
        contacts.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = contacts.find((c) => c.id === where.id);
        if (!found) throw new Error('Contact not found');
        Object.assign(found, data, { updatedAt: new Date() });
        return found;
      },
      updateMany: async () => ({ count: 0 }),
    },
    conversation: {
      updateMany: async () => ({ count: 0 }),
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        auditLogs.push(data);
        return data;
      },
    },
    $transaction: async <T>(arg: (tx: unknown) => Promise<T>) => arg(mockPrisma),
  };

  return { prisma: mockPrisma as unknown as PrismaClient, leads, contacts, leadNotes, auditLogs };
}

describe('Leads & Contacts Modules Integration', () => {
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let agentToken: string;
  let mockStore: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    mockStore = createMockPrisma();
    app = createApp({
      env: testEnv,
      leadsService: new LeadsService(() => mockStore.prisma),
      contactsService: new ContactsService(() => mockStore.prisma),
    });

    adminToken = signAccessToken(
      {
        sub: UUID_ADMIN_1,
        customerId: UUID_CUST_1,
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        email: 'admin@t1.com',
      },
      testEnv
    );
    agentToken = signAccessToken(
      {
        sub: UUID_AGENT_1,
        customerId: UUID_CUST_1,
        role: ACTIVE_ROLES.AGENT,
        dashboardTier: DASHBOARD_TIERS.AGENT,
        email: 'agent@t1.com',
      },
      testEnv
    );
  });

  it('shares leads pool across admins while scoping AGENTs to assigned + own-tenant unassigned', async () => {
    const adminList = await request(app)
      .get('/api/v1/leads')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminList.status).toBe(200);
    expect(adminList.body.data).toHaveLength(3);

    const agentList = await request(app)
      .get('/api/v1/leads')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(agentList.status).toBe(200);
    expect(agentList.body.data).toHaveLength(1);
    expect(agentList.body.data[0].id).toBe(UUID_LEAD_1);

    // Agent cannot update unassigned lead belonging to another tenant
    const agentCrossUpdate = await request(app)
      .patch(`/api/v1/leads/${UUID_LEAD_TENANT2}`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ stage: 'Qualified' });
    expect(agentCrossUpdate.status).toBe(404);

    // Customer Admin CAN update shared lead across tenants
    const adminSharedUpdate = await request(app)
      .patch(`/api/v1/leads/${UUID_LEAD_TENANT2}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stage: 'Qualified' });
    expect(adminSharedUpdate.status).toBe(200);
  });

  it('supports lead create, assign, note, merge, and blocks AGENT export', async () => {
    const createRes = await request(app)
      .post('/api/v1/leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'New Prospect', phone: '+919800000001', source: 'Website' });
    expect(createRes.status).toBe(201);

    const dupRes = await request(app)
      .post('/api/v1/leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Dup Prospect', phone: '+919800000001', source: 'Website' });
    expect(dupRes.status).toBe(409);

    const noteRes = await request(app)
      .post(`/api/v1/leads/${UUID_LEAD_1}/notes`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ content: 'Called customer, interested in Pro plan' });
    expect(noteRes.status).toBe(201);

    const assignRes = await request(app)
      .patch(`/api/v1/leads/${UUID_LEAD_2}/assign`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ assignedTo: UUID_AGENT_1 });
    expect(assignRes.status).toBe(200);

    const mergeRes = await request(app)
      .post(`/api/v1/leads/${UUID_LEAD_1}/merge`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ sourceLeadId: UUID_LEAD_2 });
    expect(mergeRes.status).toBe(200);
    expect(mockStore.auditLogs).toHaveLength(1);

    const agentExport = await request(app)
      .get('/api/v1/leads/export')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(agentExport.status).toBe(403);

    const adminExport = await request(app)
      .get('/api/v1/leads/export')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminExport.status).toBe(200);
    expect(adminExport.text).toContain("'=HYPERLINK");
  });

  it('supports contacts CRUD and formula-safe CSV export (Admin only)', async () => {
    const listRes = await request(app)
      .get('/api/v1/contacts')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data).toHaveLength(1);

    const createRes = await request(app)
      .post('/api/v1/contacts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Riya Sharma', phone: '+919811112222', label: 'Lead' });
    expect(createRes.status).toBe(201);

    const agentExport = await request(app)
      .get('/api/v1/contacts/export')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(agentExport.status).toBe(403);

    const adminExport = await request(app)
      .get('/api/v1/contacts/export')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminExport.status).toBe(200);
    expect(adminExport.text).toContain("'+SUM(1,2)");
  });
});
