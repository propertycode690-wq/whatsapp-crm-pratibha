import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';
import { ContactsService } from '../../src/modules/contacts/contacts.service';
import { LeadsService } from '../../src/modules/leads/leads.service';

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TPL_A = '33333333-3333-4333-8333-333333333333';

const actorA = {
  userId: USER_A,
  role: ACTIVE_ROLES.CUSTOMER_ADMIN,
  dashboardTier: DASHBOARD_TIERS.CUSTOMER,
  tenantCustomerId: CUST_A,
};

function createConsentSyncMockPrisma() {
  const leads: Array<Record<string, unknown>> = [
    {
      id: 'lead-linked',
      customerId: CUST_A,
      name: 'vishal',
      phone: '+917477060870',
      phoneNormalized: '+917477060870',
      consentStatus: 'Consent_Pending',
      consentDate: null,
      deletedAt: null,
    },
    {
      id: 'lead-unrelated-same-phone',
      customerId: CUST_A,
      name: 'vishal duplicate',
      phone: '+917477060870',
      phoneNormalized: '+917477060870',
      consentStatus: 'Consent_Pending',
      consentDate: null,
      deletedAt: null,
    },
    {
      id: 'lead-cross-tenant',
      customerId: CUST_B,
      name: 'vishal other tenant',
      phone: '+917477060870',
      phoneNormalized: '+917477060870',
      consentStatus: 'Consent_Pending',
      consentDate: null,
      deletedAt: null,
    },
    {
      id: 'lead-opted-out',
      customerId: CUST_A,
      name: 'opted out lead',
      phone: '+919999900001',
      phoneNormalized: '+919999900001',
      consentStatus: 'Opted_Out',
      consentDate: null,
      deletedAt: null,
    },
  ];

  const contacts: Array<Record<string, unknown>> = [
    {
      id: 'contact-vishal',
      customerId: CUST_A,
      leadId: 'lead-linked',
      assignedTo: null,
      name: 'vishal',
      phone: '+917477060870',
      consentStatus: 'Consent_Pending',
      deletedAt: null,
      orders: [],
    },
    {
      id: 'contact-cross-tenant-link',
      customerId: CUST_A,
      leadId: 'lead-cross-tenant',
      assignedTo: null,
      name: 'cross link',
      phone: '+917477060871',
      consentStatus: 'Consent_Pending',
      deletedAt: null,
      orders: [],
    },
    {
      id: 'contact-for-opted-out-lead',
      customerId: CUST_A,
      leadId: 'lead-opted-out',
      assignedTo: null,
      name: 'opted out contact',
      phone: '+919999900001',
      consentStatus: 'Consent_Pending',
      deletedAt: null,
      orders: [],
    },
  ];

  const templates = [
    {
      id: TPL_A,
      customerId: CUST_A,
      name: 'promo',
      status: 'Approved',
      deletedAt: null,
    },
  ];
  const campaigns: Array<Record<string, unknown>> = [];
  const campaignRecipients: Array<Record<string, unknown>> = [];

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    contact: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        contacts.find(
          (c) =>
            (!where.id || c.id === where.id) &&
            (!where.customerId || c.customerId === where.customerId) &&
            (!where.phone || c.phone === where.phone) &&
            (where.deletedAt === undefined || c.deletedAt === where.deletedAt)
        ) ?? null,
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        contacts.filter(
          (c) =>
            (!where.customerId || c.customerId === where.customerId) &&
            (where.deletedAt === undefined || c.deletedAt === where.deletedAt)
        ),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), deletedAt: null, orders: [], ...data };
        contacts.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const c = contacts.find((x) => x.id === where.id)!;
        Object.assign(c, data);
        return c;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const c of contacts) {
          if (where.leadId && c.leadId !== where.leadId) continue;
          if (where.customerId && c.customerId !== where.customerId) continue;
          if (where.deletedAt !== undefined && c.deletedAt !== where.deletedAt) continue;
          const cs = where.consentStatus as { not?: string } | undefined;
          if (cs?.not && c.consentStatus === cs.not) continue;
          Object.assign(c, data);
          count += 1;
        }
        return { count };
      },
    },
    lead: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        leads.find(
          (l) =>
            (!where.id || l.id === where.id) &&
            (!where.customerId || l.customerId === where.customerId) &&
            (where.deletedAt === undefined || l.deletedAt === where.deletedAt)
        ) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const l = leads.find((x) => x.id === where.id)!;
        Object.assign(l, data);
        return l;
      },
    },
    conversation: {
      findMany: async () => [],
    },
    whatsAppTemplate: {
      findFirst: async ({ where }: { where: { id: string; customerId?: string } }) =>
        templates.find(
          (t) => t.id === where.id && (!where.customerId || t.customerId === where.customerId)
        ) ?? null,
    },
    campaign: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const c = { id: crypto.randomUUID(), ...data };
        campaigns.push(c);
        return c;
      },
    },
    campaignRecipient: {
      createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
        for (const r of data) {
          campaignRecipients.push({ id: crypto.randomUUID(), ...r });
        }
        return { count: data.length };
      },
    },
  };

  return { prisma: prisma as unknown as PrismaClient, contacts, leads, campaigns, campaignRecipients };
}

describe('Contact <-> Lead Consent Status Synchronization', () => {
  it('updates Contact to Opted_In, syncs linked Lead, and allows campaign eligibility', async () => {
    const mock = createConsentSyncMockPrisma();
    const contactsService = new ContactsService(() => mock.prisma);
    const campaignsService = new CampaignsService(() => mock.prisma);

    const updated = await contactsService.update(
      'contact-vishal',
      { consentStatus: 'Opted_In' },
      actorA
    );
    expect(updated.consentStatus).toBe('Opted_In');

    const linkedLead = mock.leads.find((l) => l.id === 'lead-linked')!;
    expect(linkedLead.consentStatus).toBe('Opted_In');
    expect(linkedLead.consentDate).toBeInstanceOf(Date);

    // Unrelated lead with same phone is NOT modified
    const unrelatedLead = mock.leads.find((l) => l.id === 'lead-unrelated-same-phone')!;
    expect(unrelatedLead.consentStatus).toBe('Consent_Pending');

    // Campaign eligibility now accepts Vishal
    const camp = await campaignsService.create(
      {
        name: 'Vishal Eligible Test',
        templateId: TPL_A,
        channel: 'WhatsApp',
        type: 'Bulk',
        audienceSource: 'MANUAL',
        recipients: [{ name: 'vishal', phone: '+917477060870' }],
      },
      actorA
    );
    expect(camp.totalRecipients).toBe(1);
  });

  it('saving Consent_Pending keeps Consent_Pending and never turns into Opted_In', async () => {
    const mock = createConsentSyncMockPrisma();
    const contactsService = new ContactsService(() => mock.prisma);

    await contactsService.update('contact-vishal', { consentStatus: 'Consent_Pending' }, actorA);

    expect(mock.contacts.find((c) => c.id === 'contact-vishal')?.consentStatus).toBe('Consent_Pending');
    expect(mock.leads.find((l) => l.id === 'lead-linked')?.consentStatus).toBe('Consent_Pending');
  });

  it('never overwrites Opted_Out on linked Lead or Contact when updating to Opted_In', async () => {
    const mock = createConsentSyncMockPrisma();
    const contactsService = new ContactsService(() => mock.prisma);
    const leadsService = new LeadsService(() => mock.prisma);

    // Linked lead is Opted_Out -> Contact update to Opted_In must NOT overwrite Lead
    await contactsService.update('contact-for-opted-out-lead', { consentStatus: 'Opted_In' }, actorA);
    expect(mock.leads.find((l) => l.id === 'lead-opted-out')?.consentStatus).toBe('Opted_Out');

    // Now mark Contact as Opted_Out, then try updating Lead to Opted_In -> Contact stays Opted_Out
    await contactsService.update('contact-vishal', { consentStatus: 'Opted_Out' }, actorA);
    expect(mock.leads.find((l) => l.id === 'lead-linked')?.consentStatus).toBe('Opted_Out');

    await leadsService.update('lead-linked', { consentStatus: 'Opted_In' }, actorA);
    expect(mock.contacts.find((c) => c.id === 'contact-vishal')?.consentStatus).toBe('Opted_Out');
  });

  it('never synchronizes consent across different customerId workspaces', async () => {
    const mock = createConsentSyncMockPrisma();
    const contactsService = new ContactsService(() => mock.prisma);

    await contactsService.update('contact-cross-tenant-link', { consentStatus: 'Opted_In' }, actorA);

    expect(mock.contacts.find((c) => c.id === 'contact-cross-tenant-link')?.consentStatus).toBe('Opted_In');
    expect(mock.leads.find((l) => l.id === 'lead-cross-tenant')?.consentStatus).toBe('Consent_Pending');
  });

  it('normalizes E.164 phone numbers, rejects invalid phones, and blocks cross-tenant leadId on create', async () => {
    const mock = createConsentSyncMockPrisma();
    const contactsService = new ContactsService(() => mock.prisma);

    await expect(
      contactsService.create(
        {
          name: 'Bad Phone',
          phone: 'invalid-123',
          channel: 'WhatsApp',
          consentStatus: 'Consent_Pending',
        },
        actorA
      )
    ).rejects.toMatchObject({ statusCode: 400 });

    await expect(
      contactsService.create(
        {
          name: 'Cross Tenant Lead',
          phone: '+91 98765 11111',
          channel: 'WhatsApp',
          consentStatus: 'Consent_Pending',
          leadId: 'lead-cross-tenant',
        },
        actorA
      )
    ).rejects.toMatchObject({ statusCode: 400 });

    const created = await contactsService.create(
      {
        name: 'Valid Normalized',
        phone: '+91 98765-22222',
        channel: 'WhatsApp',
        consentStatus: 'Opted_In',
        leadId: 'lead-linked',
      },
      actorA
    );
    expect(created.phone).toBe('+919876522222');
    expect(created.leadId).toBe('lead-linked');
  });

  it('excludes Consent_Pending and Opted_Out contacts in CONTACTS_FILTER campaign creation', async () => {
    const mock = createConsentSyncMockPrisma();
    const contactsService = new ContactsService(() => mock.prisma);
    const campaignsService = new CampaignsService(() => mock.prisma);

    await contactsService.create(
      { name: 'Opted In One', phone: '+919800000001', channel: 'WhatsApp', consentStatus: 'Opted_In' },
      actorA
    );
    await contactsService.create(
      { name: 'Pending One', phone: '+919800000002', channel: 'WhatsApp', consentStatus: 'Consent_Pending' },
      actorA
    );
    await contactsService.create(
      { name: 'Opted Out One', phone: '+919800000003', channel: 'WhatsApp', consentStatus: 'Opted_Out' },
      actorA
    );

    const camp = await campaignsService.create(
      {
        name: 'Strict OptIn Segment',
        templateId: TPL_A,
        channel: 'WhatsApp',
        type: 'Bulk',
        audienceSource: 'CONTACTS_FILTER',
        segment: { source: 'CONTACTS_FILTER' },
      },
      actorA
    );
    expect(camp.totalRecipients).toBe(1);
    expect(mock.campaignRecipients.map((r) => r.phone)).toEqual(['+919800000001']);
  });
});
