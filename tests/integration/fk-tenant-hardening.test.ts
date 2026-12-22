import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { AppointmentsService } from '../../src/modules/appointments/appointments.service';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { PaymentsService } from '../../src/modules/payments/payments.service';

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
const CONTACT_A = '30000000-0000-4000-8000-000000000001';
const CONTACT_B = '30000000-0000-4000-8000-000000000002';
const TPL_A = '40000000-0000-4000-8000-000000000001';
const TPL_B = '40000000-0000-4000-8000-000000000002';
const AUTO_A = '50000000-0000-4000-8000-000000000001';

function makeToken(
  role: (typeof ACTIVE_ROLES)[keyof typeof ACTIVE_ROLES],
  dashboardTier: (typeof DASHBOARD_TIERS)[keyof typeof DASHBOARD_TIERS],
  sub: string,
  customerId: string | null,
  email: string
): string {
  return signAccessToken(
    { sub, customerId, role, dashboardTier, email, name: email },
    testEnv
  );
}

function createHardeningMockPrisma() {
  const contacts = [
    { id: CONTACT_A, customerId: CUST_A, name: 'Contact A', deletedAt: null },
    { id: CONTACT_B, customerId: CUST_B, name: 'Contact B', deletedAt: null },
  ];
  const whatsAppTemplates = [
    { id: TPL_A, customerId: CUST_A, name: 'tpl_a', status: 'Approved', deletedAt: null },
    { id: TPL_B, customerId: CUST_B, name: 'tpl_b', status: 'Approved', deletedAt: null },
  ];
  const automations: Array<Record<string, unknown>> = [
    {
      id: AUTO_A,
      customerId: CUST_A,
      templateId: TPL_A,
      name: 'Existing Automation A',
      type: 'Appointment_Booked',
      triggerType: 'Event',
      status: 'Active',
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ];
  const appointments: Array<Record<string, unknown>> = [];
  const paymentInvoices: Array<Record<string, unknown>> = [];

  function matchWhere(row: Record<string, unknown>, where: Record<string, unknown> | undefined): boolean {
    if (!where) return true;
    if ('deletedAt' in where && where.deletedAt === null && row.deletedAt !== null) return false;
    if ('id' in where && row.id !== where.id) return false;
    if ('customerId' in where && row.customerId !== where.customerId) return false;
    if ('invoiceNumber' in where && row.invoiceNumber !== where.invoiceNumber) return false;
    return true;
  }

  const prisma = {
    contact: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        contacts.find((c) => matchWhere(c, where)) ?? null,
    },
    whatsAppTemplate: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        whatsAppTemplates.find((t) => matchWhere(t, where)) ?? null,
    },
    appointment: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), status: 'Scheduled', createdAt: new Date(), ...data };
        appointments.push(created);
        return created;
      },
    },
    paymentInvoice: {
      findUnique: async ({
        where,
      }: {
        where: { customerId_invoiceNumber?: { customerId: string; invoiceNumber: string } };
      }) => {
        const key = where.customerId_invoiceNumber;
        if (!key) return null;
        return (
          paymentInvoices.find(
            (p) => p.customerId === key.customerId && p.invoiceNumber === key.invoiceNumber
          ) ?? null
        );
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        paymentInvoices.push(created);
        return created;
      },
    },
    automation: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        automations.find((a) => matchWhere(a, where)) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), deletedAt: null, createdAt: new Date(), ...data };
        automations.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = automations.find((a) => a.id === where.id)!;
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      },
    },
  };

  return { prisma: prisma as unknown as PrismaClient, appointments, paymentInvoices, automations };
}

describe('Final Tenant Data-Integrity Hardening (FK Ownership)', () => {
  let db: ReturnType<typeof createHardeningMockPrisma>;
  let app: ReturnType<typeof createApp>;

  const adminAToken = makeToken(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, ADMIN_A, CUST_A, 'a@t1.com');
  const superToken = makeToken(ACTIVE_ROLES.SUPER_ADMIN, DASHBOARD_TIERS.SUPER_ADMIN, SUPER_ID, null, 'super@crm.com');

  beforeEach(() => {
    db = createHardeningMockPrisma();
    app = createApp({
      env: testEnv,
      appointmentsService: new AppointmentsService(() => db.prisma),
      paymentsService: new PaymentsService(() => db.prisma),
      automationsService: new AutomationsService(() => db.prisma),
    });
  });

  it('rejects cross-workspace contactId on appointments while allowing same-workspace, null/omitted, and SUPER_ADMIN', async () => {
    const crossRes = await request(app)
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        contactId: CONTACT_B,
        customerName: 'Cross Contact',
        phone: '+919876543210',
        appointmentType: 'Consultation',
        scheduledDate: '2026-12-25',
        scheduledTime: '10:00',
      });
    expect(crossRes.status).toBe(400);

    const sameRes = await request(app)
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        contactId: CONTACT_A,
        customerName: 'Valid Contact',
        phone: '+919876543210',
        appointmentType: 'Consultation',
        scheduledDate: '2026-12-25',
        scheduledTime: '10:00',
      });
    expect(sameRes.status).toBe(201);

    const nullRes = await request(app)
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        contactId: null,
        customerName: 'No Contact',
        phone: '+919876543211',
        appointmentType: 'Consultation',
        scheduledDate: '2026-12-25',
        scheduledTime: '11:00',
      });
    expect(nullRes.status).toBe(201);

    const superValid = await request(app)
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        customerId: CUST_B,
        contactId: CONTACT_B,
        customerName: 'Super Admin B',
        phone: '+919876543212',
        appointmentType: 'Consultation',
        scheduledDate: '2026-12-25',
        scheduledTime: '12:00',
      });
    expect(superValid.status).toBe(201);

    const superCross = await request(app)
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        customerId: CUST_B,
        contactId: CONTACT_A,
        customerName: 'Super Admin Cross',
        phone: '+919876543213',
        appointmentType: 'Consultation',
        scheduledDate: '2026-12-25',
        scheduledTime: '13:00',
      });
    expect(superCross.status).toBe(400);
  });

  it('rejects cross-workspace contactId on payment invoices while allowing same-workspace, omitted, and SUPER_ADMIN', async () => {
    const crossRes = await request(app)
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        contactId: CONTACT_B,
        invoiceNumber: 'INV-CROSS-1',
        clientName: 'Cross Client',
        phone: '+919876543210',
        totalAmount: 1000,
        dueDate: '2026-12-30',
      });
    expect(crossRes.status).toBe(400);

    const sameRes = await request(app)
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        contactId: CONTACT_A,
        invoiceNumber: 'INV-VALID-1',
        clientName: 'Valid Client',
        phone: '+919876543210',
        totalAmount: 1000,
        dueDate: '2026-12-30',
      });
    expect(sameRes.status).toBe(201);

    const omittedRes = await request(app)
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        invoiceNumber: 'INV-OMIT-1',
        clientName: 'Omitted Contact',
        phone: '+919876543211',
        totalAmount: 500,
        dueDate: '2026-12-30',
      });
    expect(omittedRes.status).toBe(201);

    const superValid = await request(app)
      .post('/api/v1/payments')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        customerId: CUST_B,
        contactId: CONTACT_B,
        invoiceNumber: 'INV-SUPER-B',
        clientName: 'Super Client B',
        phone: '+919876543212',
        totalAmount: 750,
        dueDate: '2026-12-30',
      });
    expect(superValid.status).toBe(201);
  });

  it('rejects cross-workspace templateId on automation create and update while allowing same-workspace and SUPER_ADMIN', async () => {
    const crossCreate = await request(app)
      .post('/api/v1/automations')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Cross Template Auto',
        type: 'Appointment_Booked',
        triggerType: 'EVENT_RELATIVE',
        templateId: TPL_B,
      });
    expect(crossCreate.status).toBe(400);
    expect(crossCreate.body.error?.message).toContain('WhatsApp template not found in this workspace');

    const crossUpdate = await request(app)
      .patch(`/api/v1/automations/${AUTO_A}`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ templateId: TPL_B });
    expect(crossUpdate.status).toBe(400);
    expect(crossUpdate.body.error?.message).toContain('WhatsApp template not found in this workspace');

    const sameCreate = await request(app)
      .post('/api/v1/automations')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Valid Template Auto',
        type: 'Appointment_Booked',
        triggerType: 'EVENT_RELATIVE',
        templateId: TPL_A,
      });
    expect(sameCreate.status).toBe(201);

    const superCreateB = await request(app)
      .post('/api/v1/automations')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        customerId: CUST_B,
        name: 'Super Template Auto B',
        type: 'Appointment_Booked',
        triggerType: 'EVENT_RELATIVE',
        templateId: TPL_B,
      });
    expect(superCreateB.status).toBe(201);
  });
});
