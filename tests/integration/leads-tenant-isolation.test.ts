import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import { LeadsService } from '../../src/modules/leads/leads.service';
import { realtimeEmitter } from '../../src/realtime/socket';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
});

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';
const SUPER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ADMIN_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const AGENT_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const AGENT_B = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const LEAD_A_ID = '10000000-0000-4000-8000-000000000001';
const LEAD_B_ID = '10000000-0000-4000-8000-000000000002';

function makeToken(
  role: (typeof ACTIVE_ROLES)[keyof typeof ACTIVE_ROLES],
  dashboardTier: (typeof DASHBOARD_TIERS)[keyof typeof DASHBOARD_TIERS],
  sub: string,
  customerId: string | null,
  email: string
): string {
  return signAccessToken(
    {
      sub,
      customerId,
      role,
      dashboardTier,
      email,
      name: email,
    },
    testEnv
  );
}

function createIsolationMockPrisma() {
  const customers = [
    { id: CUST_A, companyName: 'Workspace A', deletedAt: null },
    { id: CUST_B, companyName: 'Workspace B', deletedAt: null },
  ];
  const users = [
    { id: ADMIN_A, customerId: CUST_A, name: 'Admin A', email: 'a@t1.com', deletedAt: null },
    { id: AGENT_A, customerId: CUST_A, name: 'Agent A', email: 'agA@t1.com', deletedAt: null },
    { id: ADMIN_B, customerId: CUST_B, name: 'Admin B', email: 'b@t2.com', deletedAt: null },
    { id: AGENT_B, customerId: CUST_B, name: 'Agent B', email: 'agB@t2.com', deletedAt: null },
  ];
  const leads: Array<Record<string, unknown>> = [
    {
      id: LEAD_A_ID,
      customerId: CUST_A,
      createdByUserId: ADMIN_A,
      assignedTo: null,
      name: 'Alpha Lead',
      phone: '+919111111111',
      phoneNormalized: '+919111111111',
      email: 'alpha@a.com',
      companyName: 'Alpha',
      source: 'Manual',
      stage: 'New',
      consentStatus: 'Opted_In',
      attributionMeta: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    },
    {
      id: LEAD_B_ID,
      customerId: CUST_B,
      createdByUserId: ADMIN_B,
      assignedTo: null,
      name: 'Beta Lead',
      phone: '+919222222222',
      phoneNormalized: '+919222222222',
      email: 'beta@b.com',
      companyName: 'Beta',
      source: 'Meta Ads',
      stage: 'New',
      consentStatus: 'Opted_In',
      attributionMeta: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    },
  ];
  const leadNotes: Array<Record<string, unknown>> = [];
  const contacts: Array<Record<string, unknown>> = [];
  const conversations: Array<Record<string, unknown>> = [];
  const channelAccounts: Array<Record<string, unknown>> = [];

  function matchWhere(row: Record<string, unknown>, where: Record<string, unknown> | undefined): boolean {
    if (!where) return true;
    if ('deletedAt' in where && where.deletedAt === null && row.deletedAt !== null) return false;
    if ('id' in where && row.id !== where.id) return false;
    if ('customerId' in where && row.customerId !== where.customerId) return false;
    if ('phone' in where && row.phone !== where.phone) return false;
    if ('phoneNormalized' in where && row.phoneNormalized !== where.phoneNormalized) return false;
    if ('assignedTo' in where && row.assignedTo !== where.assignedTo) return false;
    if (Array.isArray(where.OR)) {
      if (!where.OR.some((c) => matchWhere(row, c as Record<string, unknown>))) return false;
    }
    if (Array.isArray(where.AND)) {
      if (!where.AND.every((c) => matchWhere(row, c as Record<string, unknown>))) return false;
    }
    return true;
  }

  const prisma = {
    customer: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        customers.find((c) => matchWhere(c, where)) ?? null,
    },
    user: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        users.find((u) => matchWhere(u, where)) ?? null,
    },
    lead: {
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        leads.filter((l) => matchWhere(l, where)),
      count: async ({ where }: { where: Record<string, unknown> }) =>
        leads.filter((l) => matchWhere(l, where)).length,
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        leads.find((l) => matchWhere(l, where)) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), deletedAt: null, ...data };
        leads.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = leads.find((l) => l.id === where.id)!;
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      },
    },
    leadNote: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        leadNotes.push(row);
        return row;
      },
    },
    contact: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        contacts.find((c) => matchWhere(c, where)) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), deletedAt: null, ...data };
        contacts.push(row);
        return row;
      },
    },
    channelAccount: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        channelAccounts.find((c) => matchWhere(c, where)) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: crypto.randomUUID(), ...data };
        channelAccounts.push(row);
        return row;
      },
    },
    conversation: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        conversations.find((c) => matchWhere(c, where)) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data };
        conversations.push(row);
        return row;
      },
    },
  };

  return { prisma: prisma as unknown as PrismaClient, leads };
}

describe('Strict Multi-Tenant Leads Isolation', () => {
  let db: ReturnType<typeof createIsolationMockPrisma>;
  let app: ReturnType<typeof createApp>;

  const adminAToken = makeToken(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, ADMIN_A, CUST_A, 'a@t1.com');
  const adminBToken = makeToken(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, ADMIN_B, CUST_B, 'b@t2.com');
  const superToken = makeToken(ACTIVE_ROLES.SUPER_ADMIN, DASHBOARD_TIERS.SUPER_ADMIN, SUPER_ID, null, 'super@crm.com');

  beforeEach(() => {
    db = createIsolationMockPrisma();
    app = createApp({
      env: testEnv,
      leadsService: new LeadsService(() => db.prisma),
      conversationsService: new ConversationsService(() => db.prisma, testEnv),
    });
  });

  it('prevents Admin A from listing, exporting, updating, claiming, assigning, or deleting Admin B leads', async () => {
    // 1. Admin A cannot list Admin B's leads
    const listA = await request(app).get('/api/v1/leads').set('Authorization', `Bearer ${adminAToken}`);
    expect(listA.status).toBe(200);
    expect((listA.body.data as Array<{ id: string }>).map((l) => l.id)).toEqual([LEAD_A_ID]);

    // Passing ?customerId=CUST_B is blocked by enforceTenantScope (403)
    const crossList = await request(app)
      .get(`/api/v1/leads?customerId=${CUST_B}`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(crossList.status).toBe(403);

    // 2 & 3. Admin A cannot update/delete/claim/assign Admin B's lead by ID (404)
    expect(
      (await request(app).patch(`/api/v1/leads/${LEAD_B_ID}`).set('Authorization', `Bearer ${adminAToken}`).send({ name: 'Hack' })).status
    ).toBe(404);
    expect(
      (await request(app).delete(`/api/v1/leads/${LEAD_B_ID}`).set('Authorization', `Bearer ${adminAToken}`)).status
    ).toBe(404);
    expect(
      (await request(app).post(`/api/v1/leads/${LEAD_B_ID}/claim`).set('Authorization', `Bearer ${adminAToken}`)).status
    ).toBe(404);
    expect(
      (await request(app).patch(`/api/v1/leads/${LEAD_B_ID}/assign`).set('Authorization', `Bearer ${adminAToken}`).send({ assignedTo: AGENT_A })).status
    ).toBe(404);

    // 4. Admin A CSV export contains only Workspace A leads
    const exportA = await request(app).get('/api/v1/leads/export').set('Authorization', `Bearer ${adminAToken}`);
    expect(exportA.status).toBe(200);
    expect(exportA.text).toContain('Alpha Lead');
    expect(exportA.text).not.toContain('Beta Lead');
  });

  it('keeps same phone number independent across workspaces and prevents bulk import cross-tenant overwrite', async () => {
    const emitTenantSpy = vi.spyOn(realtimeEmitter, 'emitToTenant');

    // 5 & 6. Admin A imports same phone number as Admin B's lead (+919222222222)
    const importRes = await request(app)
      .post('/api/v1/leads/import')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        source: 'CSV Import',
        duplicateStrategy: 'update',
        leads: [{ name: 'Workspace A Copy', phone: '+919222222222' }],
      });

    expect(importRes.status).toBe(201);
    expect(importRes.body.data.imported).toBe(1);
    expect(importRes.body.data.updated).toBe(0);

    // Admin B's lead remains untouched
    const leadB = db.leads.find((l) => l.id === LEAD_B_ID);
    expect(leadB?.name).toBe('Beta Lead');
    expect(leadB?.customerId).toBe(CUST_B);

    // Same phone number now exists independently in both workspaces
    const withPhone = db.leads.filter((l) => l.phoneNormalized === '+919222222222');
    expect(withPhone).toHaveLength(2);
    expect(new Set(withPhone.map((l) => l.customerId))).toEqual(new Set([CUST_A, CUST_B]));

    // 8. Socket.IO bulk import event emitted only to CUST_A
    expect(emitTenantSpy).toHaveBeenCalledWith(CUST_A, 'lead:bulk_imported', { imported: 1 });
    emitTenantSpy.mockRestore();
  });

  it('rejects cross-tenant user assignment and emits lead:created only to owning tenant', async () => {
    const emitTenantSpy = vi.spyOn(realtimeEmitter, 'emitToTenant');

    // 7. Admin A cannot assign Lead A to Agent B (belongs to Workspace B)
    const crossAssign = await request(app)
      .patch(`/api/v1/leads/${LEAD_A_ID}/assign`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ assignedTo: AGENT_B });
    expect(crossAssign.status).toBe(400);

    // 11. Same-workspace workflow: Admin A assigns Lead A to Agent A and creates new lead
    const validAssign = await request(app)
      .patch(`/api/v1/leads/${LEAD_A_ID}/assign`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ assignedTo: AGENT_A });
    expect(validAssign.status).toBe(200);
    expect(validAssign.body.data.assignedTo).toBe(AGENT_A);

    const createRes = await request(app)
      .post('/api/v1/leads')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ name: 'New Tenant A Lead', phone: '+919888888888', source: 'Manual' });
    expect(createRes.status).toBe(201);
    expect(emitTenantSpy).toHaveBeenCalledWith(
      CUST_A,
      'lead:created',
      expect.objectContaining({ customerId: CUST_A, name: 'New Tenant A Lead' })
    );
    emitTenantSpy.mockRestore();
  });

  it('rejects creating a conversation with another workspace leadId and preserves SUPER_ADMIN platform access', async () => {
    // 9. Admin A cannot create a conversation referencing Admin B's leadId
    const crossConv = await request(app)
      .post('/api/v1/conversations')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        channel: 'WhatsApp',
        externalContactId: '+919222222222',
        leadId: LEAD_B_ID,
      });
    expect(crossConv.status).toBe(404);

    // Same-workspace conversation creation succeeds
    const validConv = await request(app)
      .post('/api/v1/conversations')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        channel: 'WhatsApp',
        externalContactId: '+919111111111',
        leadId: LEAD_A_ID,
      });
    expect(validConv.status).toBe(201);

    // 10. SUPER_ADMIN retains authorized platform-wide and scoped access
    const superAll = await request(app).get('/api/v1/leads').set('Authorization', `Bearer ${superToken}`);
    expect(superAll.status).toBe(200);
    expect(superAll.body.meta.total).toBe(2);

    const superScopedB = await request(app)
      .get(`/api/v1/leads?customerId=${CUST_B}`)
      .set('Authorization', `Bearer ${superToken}`);
    expect(superScopedB.status).toBe(200);
    expect((superScopedB.body.data as Array<{ id: string }>).map((l) => l.id)).toEqual([LEAD_B_ID]);
  });
});
