import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { parseEnv } from '../../src/config/env';
import { resetInMemoryRateLimiters } from '../../src/middleware/rateLimit';
import { ExternalContactsService } from '../../src/modules/external-contacts/externalContacts.service';
import { hashApiKey } from '../../src/modules/ingest/ingest.service';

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
const UUID_INTEGRATION_1 = '33333333-3333-4333-8333-333333333333';
const UUID_AGENT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const UUID_LEAD_1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const RAW_KEY_T1 = 'wcrm_live_tenant1_valid_key_000000000000000000000001';
const RAW_KEY_REVOKED = 'wcrm_live_tenant1_revoked_key_0000000000000000000002';

function createMockPrisma() {
  const apiKeys = [
    {
      id: 'key-1',
      customerId: UUID_CUST_1,
      integrationId: UUID_INTEGRATION_1,
      keyPrefix: RAW_KEY_T1.slice(0, 18),
      keyHash: hashApiKey(RAW_KEY_T1),
      lastUsedAt: null as Date | null,
      revokedAt: null as Date | null,
    },
    {
      id: 'key-revoked',
      customerId: UUID_CUST_1,
      integrationId: null,
      keyPrefix: RAW_KEY_REVOKED.slice(0, 18),
      keyHash: hashApiKey(RAW_KEY_REVOKED),
      lastUsedAt: null as Date | null,
      revokedAt: new Date('2026-01-01T00:00:00Z'),
    },
  ];

  const contacts: Array<Record<string, unknown>> = [
    {
      id: 'cnt-existing-t1',
      customerId: UUID_CUST_1,
      leadId: UUID_LEAD_1,
      assignedTo: UUID_AGENT_1,
      name: 'Old Name T1',
      phone: '+919812345678',
      email: 'existing@t1.com',
      companyName: 'Existing Co',
      channel: 'WhatsApp',
      source: 'Manual',
      label: 'VIP',
      consentStatus: 'Opted_In',
      deletedAt: null,
    },
    {
      id: 'cnt-existing-t2',
      customerId: UUID_CUST_2,
      leadId: null,
      assignedTo: null,
      name: 'Tenant 2 Contact',
      phone: '+919812345678',
      email: 't2@example.com',
      companyName: null,
      channel: 'WhatsApp',
      source: 'Manual',
      label: null,
      consentStatus: 'Opted_In',
      deletedAt: null,
    },
  ];

  const syncLogs: Array<Record<string, unknown>> = [];
  const leads: Array<Record<string, unknown>> = [];

  const prisma = {
    workspaceApiKey: {
      findUnique: async ({ where }: { where: { keyHash: string } }) =>
        apiKeys.find((k) => k.keyHash === where.keyHash) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: { lastUsedAt: Date } }) => {
        const key = apiKeys.find((k) => k.id === where.id);
        if (key) key.lastUsedAt = data.lastUsedAt;
        return key;
      },
    },
    contact: {
      findFirst: async ({
        where,
      }: {
        where: { customerId?: string; phone?: string; deletedAt?: null };
      }) =>
        contacts.find(
          (c) =>
            c.customerId === where.customerId &&
            c.phone === where.phone &&
            c.deletedAt === null
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: crypto.randomUUID(),
          leadId: null,
          assignedTo: null,
          email: null,
          companyName: null,
          label: null,
          deletedAt: null,
          ...data,
        };
        contacts.push(created);
        return created;
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const target = contacts.find((c) => c.id === where.id);
        if (!target) throw new Error('Contact not found');
        Object.assign(target, data);
        return target;
      },
    },
    externalSyncLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const log = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        syncLogs.push(log);
        return log;
      },
    },
    lead: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        leads.push(data);
        return data;
      },
    },
  };

  return {
    prisma: prisma as unknown as PrismaClient,
    contacts,
    syncLogs,
    leads,
  };
}

describe('POST /api/v1/external/contacts', () => {
  let mock: ReturnType<typeof createMockPrisma>;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    resetInMemoryRateLimiters();
    mock = createMockPrisma();
    app = createApp({
      env: testEnv,
      externalContactsService: new ExternalContactsService(() => mock.prisma),
    });
  });

  it('rejects missing, invalid, and revoked API keys with 401', async () => {
    const missing = await request(app)
      .post('/api/v1/external/contacts')
      .send({ contacts: [{ name: 'Test', phone: '+919876543210' }] });
    expect(missing.status).toBe(401);

    const invalid = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', 'wcrm_live_invalid')
      .send({ contacts: [{ name: 'Test', phone: '+919876543210' }] });
    expect(invalid.status).toBe(401);

    const revoked = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_REVOKED)
      .send({ contacts: [{ name: 'Test', phone: '+919876543210' }] });
    expect(revoked.status).toBe(401);
  });

  it('creates new contacts with Consent_Pending, updates existing contact names, and preserves unrelated fields', async () => {
    const res = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T1)
      .send({
        contacts: [
          { name: 'Rahul Sharma', phone: '+91 98765-43210' },
          { name: 'Amit Verma', phone: '919812345678' },
        ],
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject({
      success: true,
      totalReceived: 2,
      created: 1,
      updated: 1,
      failed: 0,
      errors: [],
    });

    const createdContact = mock.contacts.find((c) => c.phone === '+919876543210');
    expect(createdContact).toBeDefined();
    expect(createdContact).toMatchObject({
      customerId: UUID_CUST_1,
      name: 'Rahul Sharma',
      phone: '+919876543210',
      consentStatus: 'Consent_Pending',
      source: 'External Software API',
    });

    // Existing contact in Tenant 1 updated name only; preserved consentStatus, assignedTo, leadId, email, label
    const updatedT1 = mock.contacts.find((c) => c.id === 'cnt-existing-t1');
    expect(updatedT1).toMatchObject({
      name: 'Amit Verma',
      consentStatus: 'Opted_In',
      assignedTo: UUID_AGENT_1,
      leadId: UUID_LEAD_1,
      email: 'existing@t1.com',
      label: 'VIP',
    });

    // Tenant 2 contact with same phone untouched
    const t2Contact = mock.contacts.find((c) => c.id === 'cnt-existing-t2');
    expect(t2Contact?.name).toBe('Tenant 2 Contact');

    // No Leads created
    expect(mock.leads).toHaveLength(0);

    // ExternalSyncLog recorded
    expect(mock.syncLogs).toHaveLength(1);
    expect(mock.syncLogs[0]).toMatchObject({
      customerId: UUID_CUST_1,
      integrationId: UUID_INTEGRATION_1,
      action: 'external_contacts_push',
      recordsProcessed: 2,
      successRecords: 2,
      failedRecords: 0,
      status: 'Synced',
    });
  });

  it('prevents duplicate contacts within the same batch and supports partial success', async () => {
    const res = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T1)
      .send({
        contacts: [
          { name: 'First Name', phone: '+919800000001' },
          { name: 'Updated In Batch', phone: '+919800000001' },
          { name: 'Extra Field', phone: '+919800000002', email: 'notallowed@example.com' },
          { name: 'Bad Phone', phone: '123' },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      success: true,
      totalReceived: 4,
      created: 1,
      updated: 1,
      failed: 2,
    });
    expect(res.body.data.errors).toHaveLength(2);
    expect(res.body.data.errors[0].index).toBe(2);
    expect(res.body.data.errors[1].index).toBe(3);

    const dupMatches = mock.contacts.filter((c) => c.phone === '+919800000001');
    expect(dupMatches).toHaveLength(1);
    expect(dupMatches[0].name).toBe('Updated In Batch');
  });

  it('rejects > 500 contacts or extra top-level fields such as customerId', async () => {
    const tooMany = Array.from({ length: 501 }, (_, i) => ({
      name: `User ${i}`,
      phone: `+91980000${String(i).padStart(4, '0')}`,
    }));

    const resOverLimit = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T1)
      .send({ contacts: tooMany });
    expect(resOverLimit.status).toBe(400);

    const resExtraEnvelope = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T1)
      .send({
        customerId: UUID_CUST_2,
        contacts: [{ name: 'Test', phone: '+919876543210' }],
      });
    expect(resExtraEnvelope.status).toBe(400);
  });

  it('accepts maximum batch size of 500 contacts and handles invalid name in partial success', async () => {
    const batch500 = Array.from({ length: 500 }, (_, i) => ({
      name: i === 0 ? '   ' : `Batch User ${i}`,
      phone: `+91981000${String(i).padStart(4, '0')}`,
    }));

    const res = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T1)
      .send({ contacts: batch500 });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      success: true,
      totalReceived: 500,
      created: 499,
      updated: 0,
      failed: 1,
    });
    expect(res.body.data.errors).toHaveLength(1);
    expect(res.body.data.errors[0].index).toBe(0);
  });

  it('enforces per-tenant rate limiting (429 after 60 requests per minute)', async () => {
    for (let i = 0; i < 60; i += 1) {
      const okRes = await request(app)
        .post('/api/v1/external/contacts')
        .set('X-API-Key', RAW_KEY_T1)
        .send({ contacts: [{ name: 'Rate Test', phone: '+919812345678' }] });
      expect(okRes.status).toBe(200);
    }

    const limitedRes = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T1)
      .send({ contacts: [{ name: 'Rate Test', phone: '+919812345678' }] });

    expect(limitedRes.status).toBe(429);
    expect(limitedRes.body.error?.code).toBe('RATE_LIMIT_EXCEEDED');
  });
});
