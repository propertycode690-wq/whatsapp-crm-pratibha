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
const RAW_KEY_T2 = 'wcrm_live_tenant2_valid_key_000000000000000000000003';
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
      id: 'key-2',
      customerId: UUID_CUST_2,
      integrationId: null,
      keyPrefix: RAW_KEY_T2.slice(0, 18),
      keyHash: hashApiKey(RAW_KEY_T2),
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
  const appointments: Array<Record<string, unknown>> = [];
  const memberships: Array<Record<string, unknown>> = [];
  const paymentInvoices: Array<Record<string, unknown>> = [];

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    customer: {
      findFirst: async ({ where }: { where: { id: string; deletedAt?: null } }) => ({
        id: where.id,
        status: 'Active',
        deletedAt: null,
      }),
    },
    integrationLicense: {
      findUnique: async ({ where }: { where: { customerId: string } }) => ({
        id: `lic-${where.customerId}`,
        customerId: where.customerId,
        status: 'Active',
        expiresAt: null,
        maxApiKeys: 5,
      }),
    },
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
    appointment: {
      upsert: async ({
        where,
        update,
        create,
      }: {
        where: { customerId_externalAppointmentId: { customerId: string; externalAppointmentId: string } };
        update: Record<string, unknown>;
        create: Record<string, unknown>;
      }) => {
        const existing = appointments.find(
          (a) =>
            a.customerId === where.customerId_externalAppointmentId.customerId &&
            a.externalAppointmentId === where.customerId_externalAppointmentId.externalAppointmentId
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { id: crypto.randomUUID(), createdAt: new Date(), ...create };
        appointments.push(row);
        return row;
      },
    },
    contactMembership: {
      upsert: async ({
        where,
        update,
        create,
      }: {
        where: { customerId_externalId: { customerId: string; externalId: string } };
        update: Record<string, unknown>;
        create: Record<string, unknown>;
      }) => {
        const existing = memberships.find(
          (m) =>
            m.customerId === where.customerId_externalId.customerId &&
            m.externalId === where.customerId_externalId.externalId
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { id: crypto.randomUUID(), createdAt: new Date(), ...create };
        memberships.push(row);
        return row;
      },
    },
    paymentInvoice: {
      findMany: async ({
        where,
      }: {
        where: { customerId: string; OR: Array<{ externalId?: string; invoiceNumber?: string }> };
      }) =>
        paymentInvoices.filter(
          (p) =>
            p.customerId === where.customerId &&
            where.OR.some(
              (cond) =>
                (cond.externalId && p.externalId === cond.externalId) ||
                (cond.invoiceNumber && p.invoiceNumber === cond.invoiceNumber)
            )
        ),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        paymentInvoices.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = paymentInvoices.find((p) => p.id === where.id)!;
        Object.assign(row, data);
        return row;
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
    appointments,
    memberships,
    paymentInvoices,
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
          { name: 'Extra Field', phone: '+919800000002', patientDescription: 'not allowed' },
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

  it('supports unified optional contact fields, nested appointments/memberships/payments, idempotent externalId upserts, and cross-tenant isolation', async () => {
    const fullRes = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T1)
      .send({
        contacts: [
          {
            name: 'Rahul Sharma',
            phone: '+919876543210',
            email: 'rahul@example.com',
            organization: 'ABC Clinic',
            label: 'Patient',
            source: 'Clinic Software',
            externalId: 'PAT-1001',
            dateOfBirth: '1995-05-12',
            description: 'Regular patient',
            preferredLanguage: 'en',
            timezone: 'Asia/Kolkata',
            address: 'Indore, Madhya Pradesh',
            appointments: [
              {
                externalId: 'APT-501',
                bookingId: 'BK-501',
                serviceName: 'Dental Checkup',
                appointmentDate: '2026-12-22',
                appointmentTime: '10:30',
                staffName: 'Dr. Sharma',
                location: 'Branch A',
                status: 'CONFIRMED',
              },
              {
                externalId: 'APT-502',
                serviceName: 'X-Ray',
                appointmentDate: '2026-12-23',
                appointmentTime: '14:00',
                status: 'SCHEDULED',
              },
            ],
            memberships: [
              {
                externalId: 'MEM-101',
                planName: 'Premium',
                startDate: '2026-12-01',
                expiryDate: '2027-12-01',
                status: 'ACTIVE',
              },
              {
                externalId: 'MEM-102',
                planName: 'Dental Addon',
                status: 'PENDING',
              },
            ],
            payments: [
              {
                externalId: 'PAY-201',
                invoiceNo: 'INV-1001',
                amount: 2500,
                currency: 'INR',
                dueDate: '2026-12-25',
                paymentLink: 'https://example.com/pay/1001',
                status: 'PENDING',
              },
              {
                externalId: 'PAY-202',
                amount: 500,
                dueDate: '2026-12-26',
                status: 'PAID',
              },
            ],
          },
        ],
      });

    expect(fullRes.status).toBe(201);
    expect(fullRes.body.data).toMatchObject({
      success: true,
      created: 1,
      updated: 0,
      failed: 0,
      nestedSummary: {
        appointmentsUpserted: 2,
        membershipsUpserted: 2,
        paymentsUpserted: 2,
      },
    });
    expect(mock.appointments).toHaveLength(2);
    expect(mock.memberships).toHaveLength(2);
    expect(mock.paymentInvoices).toHaveLength(2);
    const createdRahul = mock.contacts.find((c) => c.phone === '+919876543210')!;
    expect(createdRahul.consentStatus).toBe('Consent_Pending');
    expect(createdRahul.companyName).toBe('ABC Clinic');
    expect(createdRahul.description).toBe('Regular patient');

    const upsertRes = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T1)
      .send({
        contacts: [
          {
            name: 'Rahul Sharma Updated',
            phone: '+919876543210',
            appointments: [
              {
                externalId: 'APT-501',
                serviceName: 'Dental Checkup Follow-up',
                appointmentDate: '2026-12-24',
                appointmentTime: '11:00',
                status: 'RESCHEDULED',
              },
            ],
            memberships: [],
          },
        ],
      });
    expect(upsertRes.status).toBe(200);
    expect(mock.appointments).toHaveLength(2);
    expect(mock.memberships).toHaveLength(2);
    expect(mock.paymentInvoices).toHaveLength(2);
    expect(mock.appointments.find((a) => a.externalAppointmentId === 'APT-501')?.status).toBe('Rescheduled');
    expect(createdRahul.description).toBe('Regular patient');

    const t2Res = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T2)
      .send({
        contacts: [
          {
            name: 'Tenant 2 Rahul',
            phone: '+919876543210',
            appointments: [
              {
                externalId: 'APT-501',
                serviceName: 'T2 Service',
                appointmentDate: '2026-12-22',
                appointmentTime: '09:00',
                status: 'CONFIRMED',
              },
            ],
            memberships: [{ externalId: 'MEM-101', planName: 'T2 Plan', status: 'ACTIVE' }],
            payments: [{ externalId: 'PAY-201', amount: 100, dueDate: '2026-12-30', status: 'PENDING' }],
          },
        ],
      });
    expect(t2Res.status).toBe(201);
    expect(mock.appointments).toHaveLength(3);
    expect(mock.memberships).toHaveLength(3);
    expect(mock.paymentInvoices).toHaveLength(3);

    const partialRes = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T1)
      .send({
        contacts: [
          {
            name: 'Apt Only',
            phone: '+919800000001',
            appointments: [{ externalId: 'A1', serviceName: 'Consult', appointmentDate: '2026-12-25', appointmentTime: '10:00' }],
          },
          {
            name: 'Mem Only',
            phone: '+919800000002',
            memberships: [{ externalId: 'M1', planName: 'Gold' }],
          },
          {
            name: 'Pay Only',
            phone: '+919800000003',
            payments: [{ externalId: 'P1', amount: 999, dueDate: '2026-12-28' }],
          },
          {
            name: 'Bad Nested',
            phone: '+919800000004',
            appointments: [{ externalId: 'A2', serviceName: 'Bad', appointmentDate: '2026-02-30', appointmentTime: '25:99', status: 'BOGUS' }],
            payments: [{ externalId: 'P2', amount: -50, dueDate: 'bad-date', status: 'INVALID' }],
          },
        ],
      });
    expect(partialRes.status).toBe(200);
    expect(partialRes.body.data).toMatchObject({
      success: true,
      totalReceived: 4,
      created: 3,
      failed: 1,
    });
  });

  it('enforces >64-char externalId invoiceNo rule, handles concurrent appointments, repeated payments, and rejects ambiguous invoice updates', async () => {
    const longExtId = 'PAY_' + 'X'.repeat(80); // 84 chars (>64, <=128)

    // 1. >64-char payment externalId without invoiceNo is rejected; with invoiceNo <=64 it succeeds
    const lenRes = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T1)
      .send({
        contacts: [
          {
            name: 'Missing InvoiceNo',
            phone: '+919800000010',
            payments: [{ externalId: longExtId, amount: 100, dueDate: '2026-12-30' }],
          },
          {
            name: 'Valid Long ExternalId',
            phone: '+919800000011',
            payments: [{ externalId: longExtId, invoiceNo: 'INV-LONG-1', amount: 250, dueDate: '2026-12-30' }],
          },
        ],
      });
    expect(lenRes.status).toBe(200);
    expect(lenRes.body.data).toMatchObject({ created: 1, failed: 1 });
    expect(mock.paymentInvoices.find((p) => p.invoiceNumber === 'INV-LONG-1')?.externalId).toBe(longExtId);

    // 2. Concurrent identical appointment requests produce only 1 appointment per tenant
    const aptPayload = {
      contacts: [
        {
          name: 'Concurrent Apt',
          phone: '+919800000012',
          appointments: [
            {
              externalId: 'APT-CONC-1',
              serviceName: 'Consultation',
              appointmentDate: '2026-12-28',
              appointmentTime: '15:00',
              status: 'CONFIRMED',
            },
          ],
        },
      ],
    };
    await Promise.all([
      request(app).post('/api/v1/external/contacts').set('X-API-Key', RAW_KEY_T1).send(aptPayload),
      request(app).post('/api/v1/external/contacts').set('X-API-Key', RAW_KEY_T1).send(aptPayload),
    ]);
    expect(mock.appointments.filter((a) => a.externalAppointmentId === 'APT-CONC-1')).toHaveLength(1);

    // 3. Repeated payment pushes update existing invoice without duplicates
    await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T1)
      .send({
        contacts: [
          {
            name: 'Valid Long ExternalId',
            phone: '+919800000011',
            payments: [{ externalId: longExtId, invoiceNo: 'INV-LONG-1', amount: 250, dueDate: '2026-12-30', status: 'PAID' }],
          },
        ],
      });
    expect(mock.paymentInvoices.filter((p) => p.externalId === longExtId)).toHaveLength(1);
    expect(mock.paymentInvoices.find((p) => p.externalId === longExtId)?.status).toBe('Paid');

    // 4. Ambiguous payment update where externalId and invoiceNumber belong to different invoices is rejected
    await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T1)
      .send({
        contacts: [
          {
            name: 'Ambiguity Owner',
            phone: '+919800000013',
            payments: [
              { externalId: 'PAY-AMB-1', invoiceNo: 'INV-AMB-1', amount: 100, dueDate: '2026-12-30' },
              { externalId: 'PAY-AMB-2', invoiceNo: 'INV-AMB-2', amount: 200, dueDate: '2026-12-30' },
            ],
          },
        ],
      });

    const ambRes = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T1)
      .send({
        contacts: [
          {
            name: 'Ambiguity Owner',
            phone: '+919800000013',
            payments: [
              { externalId: 'PAY-AMB-1', invoiceNo: 'INV-AMB-2', amount: 999, dueDate: '2026-12-30' },
            ],
          },
        ],
      });
    expect(ambRes.status).toBe(200);
    expect(ambRes.body.data).toMatchObject({ failed: 1 });
    expect(ambRes.body.data.errors[0].error).toContain('Ambiguous payment update');
    // Neither invoice was modified
    expect(mock.paymentInvoices.find((p) => p.externalId === 'PAY-AMB-1')?.totalAmount).toBe(100);
    expect(mock.paymentInvoices.find((p) => p.externalId === 'PAY-AMB-2')?.totalAmount).toBe(200);
  });

  it('isolates external pushes by API key tenant even with matching phone/externalIds or customerId override attempts', async () => {
    // Seed a Workspace B contact, appointment, membership, and payment with identical identifiers
    mock.contacts.push({
      id: 'c-t2-existing',
      customerId: UUID_CUST_2,
      name: 'Workspace B Original',
      phone: '+919877776666',
      externalId: 'EXT-SHARED-1',
      channel: 'WhatsApp',
      consentStatus: 'Consent_Pending',
      deletedAt: null,
    });
    mock.appointments.push({
      id: 'apt-t2-existing',
      customerId: UUID_CUST_2,
      contactId: 'c-t2-existing',
      externalAppointmentId: 'APT-SHARED-1',
      serviceName: 'Workspace B Service',
    });

    // Attempt to override tenant via X-Customer-Id header & query param using Tenant 1's API key
    const res = await request(app)
      .post(`/api/v1/external/contacts?customerId=${UUID_CUST_2}`)
      .set('X-API-Key', RAW_KEY_T1)
      .set('X-Customer-Id', UUID_CUST_2)
      .send({
        contacts: [
          {
            name: 'Workspace A New Contact',
            phone: '+919877776666',
            externalId: 'EXT-SHARED-1',
            appointments: [
              {
                externalId: 'APT-SHARED-1',
                serviceName: 'Workspace A Service',
                appointmentDate: '2026-12-28',
                appointmentTime: '11:00',
              },
            ],
            memberships: [
              {
                externalId: 'MEM-SHARED-1',
                planName: 'Gold',
                status: 'ACTIVE',
              },
            ],
            payments: [
              {
                externalId: 'PAY-SHARED-1',
                invoiceNo: 'INV-SHARED-1',
                amount: 500,
                dueDate: '2026-12-28',
              },
            ],
          },
        ],
      });

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ created: 1, updated: 0, failed: 0 });

    // Workspace B's contact & appointment remain completely untouched
    const t2Contact = mock.contacts.find((c) => c.id === 'c-t2-existing');
    expect(t2Contact?.name).toBe('Workspace B Original');
    expect(mock.appointments.find((a) => a.id === 'apt-t2-existing')?.serviceName).toBe('Workspace B Service');

    // Workspace A received its own independent records
    const t1Contact = mock.contacts.find((c) => c.customerId === UUID_CUST_1 && c.phone === '+919877776666');
    expect(t1Contact?.name).toBe('Workspace A New Contact');
    expect(mock.appointments.filter((a) => a.customerId === UUID_CUST_1 && a.externalAppointmentId === 'APT-SHARED-1')).toHaveLength(1);
    expect(mock.memberships.filter((m) => m.customerId === UUID_CUST_1 && m.externalId === 'MEM-SHARED-1')).toHaveLength(1);
    expect(mock.paymentInvoices.filter((p) => p.customerId === UUID_CUST_1 && p.externalId === 'PAY-SHARED-1')).toHaveLength(1);

    // Passing customerId inside a contact item is rejected by strict DTO validation
    const itemOverrideRes = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', RAW_KEY_T1)
      .send({
        contacts: [
          {
            name: 'Invalid Item',
            phone: '+919877770000',
            customerId: UUID_CUST_2,
          },
        ],
      });
    expect(itemOverrideRes.status).toBe(200);
    expect(itemOverrideRes.body.data).toMatchObject({ created: 0, failed: 1 });
  });
});
