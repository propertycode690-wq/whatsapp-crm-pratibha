import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { resetInMemoryRateLimiters } from '../../src/middleware/rateLimit';
import { ContactsService } from '../../src/modules/contacts/contacts.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';
const SUPER_ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const ADMIN_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AGENT_A_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function createContactsRbacMockPrisma() {
  const contacts: Array<Record<string, unknown>> = [
    {
      id: '11111111-2222-4333-8444-555555555551',
      customerId: CUST_A,
      leadId: null,
      assignedTo: AGENT_A_ID,
      name: 'Tenant A Contact',
      phone: '+919876500001',
      email: null,
      companyName: null,
      channel: 'WhatsApp',
      source: 'Manual',
      label: null,
      consentStatus: 'Opted_In',
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      orders: [],
    },
    {
      id: '11111111-2222-4333-8444-555555555552',
      customerId: CUST_B,
      leadId: null,
      assignedTo: null,
      name: 'Tenant B Contact',
      phone: '+919876500002',
      email: null,
      companyName: null,
      channel: 'WhatsApp',
      source: 'Manual',
      label: null,
      consentStatus: 'Opted_In',
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      orders: [],
    },
  ];

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    contact: {
      findMany: async ({ where }: { where: { customerId?: string } }) =>
        contacts.filter((c) => !where.customerId || c.customerId === where.customerId),
      count: async ({ where }: { where: { customerId?: string } }) =>
        contacts.filter((c) => !where.customerId || c.customerId === where.customerId).length,
      findFirst: async ({ where }: { where: { id?: string; customerId?: string; phone?: string } }) =>
        contacts.find(
          (c) =>
            (!where.id || c.id === where.id) &&
            (!where.customerId || c.customerId === where.customerId) &&
            (!where.phone || c.phone === where.phone)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: crypto.randomUUID(),
          deletedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          orders: [],
          ...data,
        };
        contacts.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = contacts.find((c) => c.id === where.id)!;
        Object.assign(found, data);
        return found;
      },
    },
  };

  return { prisma: prisma as unknown as PrismaClient, contacts };
}

describe('Contacts RBAC & Tenant Isolation', () => {
  beforeEach(() => {
    resetInMemoryRateLimiters();
  });

  it('blocks AGENT from POST /contacts and PATCH /contacts/:id with HTTP 403 while allowing GET', async () => {
    const mock = createContactsRbacMockPrisma();
    const app = createApp({
      env: testEnv,
      contactsService: new ContactsService(() => mock.prisma),
    });

    const agentToken = signAccessToken(
      {
        sub: AGENT_A_ID,
        customerId: CUST_A,
        role: ACTIVE_ROLES.AGENT,
        dashboardTier: DASHBOARD_TIERS.AGENT,
        email: 'agent-a@test.local',
      },
      testEnv
    );

    const listRes = await request(app)
      .get('/api/v1/contacts')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data).toHaveLength(1);

    const createRes = await request(app)
      .post('/api/v1/contacts')
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ name: 'Agent Created', phone: '+919876500099' });
    expect(createRes.status).toBe(403);

    const updateRes = await request(app)
      .patch('/api/v1/contacts/11111111-2222-4333-8444-555555555551')
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ name: 'Edited By Agent' });
    expect(updateRes.status).toBe(403);
  });

  it('allows CUSTOMER_ADMIN and SUPER_ADMIN to create/edit contacts and enforces tenant isolation', async () => {
    const mock = createContactsRbacMockPrisma();
    const app = createApp({
      env: testEnv,
      contactsService: new ContactsService(() => mock.prisma),
    });

    const adminToken = signAccessToken(
      {
        sub: ADMIN_A_ID,
        customerId: CUST_A,
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        email: 'admin-a@test.local',
      },
      testEnv
    );
    const superToken = signAccessToken(
      {
        sub: SUPER_ADMIN_ID,
        customerId: null,
        role: ACTIVE_ROLES.SUPER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.SUPER_ADMIN,
        email: 'super@test.local',
      },
      testEnv
    );

    const adminCreate = await request(app)
      .post('/api/v1/contacts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Admin Created', phone: '+919876500088' });
    expect(adminCreate.status).toBe(201);

    const adminUpdate = await request(app)
      .patch(`/api/v1/contacts/${adminCreate.body.data.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Admin Updated' });
    expect(adminUpdate.status).toBe(200);

    // Cross-tenant isolation: Admin A cannot update Tenant B's contact
    const crossTenantPatch = await request(app)
      .patch('/api/v1/contacts/11111111-2222-4333-8444-555555555552')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Cross Tenant Attack' });
    expect(crossTenantPatch.status).toBe(404);

    // Super Admin can create/edit scoped to a workspace
    const superCreate = await request(app)
      .post('/api/v1/contacts')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ customerId: CUST_B, name: 'Super Created', phone: '+919876500077' });
    expect(superCreate.status).toBe(201);
  });
});
