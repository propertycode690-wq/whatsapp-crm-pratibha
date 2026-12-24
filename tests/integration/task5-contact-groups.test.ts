import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  ACTIVE_ROLES,
  DASHBOARD_TIERS,
  type ActiveRole,
  type DashboardTier,
} from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import { createCampaignsRouter } from '../../src/modules/campaigns/campaigns.routes';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';
import { createContactsRouter } from '../../src/modules/contacts/contacts.routes';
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
const RAHUL_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const PRIYA_ID = 'aaaaaaaa-0000-4000-8000-000000000002';
const OPTED_OUT_ID = 'aaaaaaaa-0000-4000-8000-000000000003';
const PENDING_ID = 'aaaaaaaa-0000-4000-8000-000000000004';
const FOREIGN_ID = 'bbbbbbbb-0000-4000-8000-000000000001';

function makeToken(role: ActiveRole, dashboardTier: DashboardTier, customerId: string | null) {
  return signAccessToken(
    {
      sub: '00000000-0000-4000-8000-000000000099',
      email: 'user@example.com',
      role,
      dashboardTier,
      customerId,
    },
    testEnv
  );
}

function createTask5MockPrisma() {
  const contacts = [
    {
      id: RAHUL_ID,
      customerId: CUST_A,
      name: 'Rahul',
      phone: '+919876500001',
      email: 'rahul@example.com',
      companyName: 'Acme',
      channel: 'WhatsApp',
      label: 'VIP',
      consentStatus: 'Opted_In',
      deletedAt: null,
    },
    {
      id: PRIYA_ID,
      customerId: CUST_A,
      name: 'Priya',
      phone: '+919876500002',
      email: 'priya@example.com',
      companyName: 'Acme',
      channel: 'WhatsApp',
      label: null,
      consentStatus: 'Opted_In',
      deletedAt: null,
    },
    {
      id: OPTED_OUT_ID,
      customerId: CUST_A,
      name: 'Opted Out User',
      phone: '+919876500003',
      email: null,
      companyName: null,
      channel: 'WhatsApp',
      label: null,
      consentStatus: 'Opted_Out',
      deletedAt: null,
    },
    {
      id: PENDING_ID,
      customerId: CUST_A,
      name: 'Pending User',
      phone: '+919876500004',
      email: null,
      companyName: null,
      channel: 'WhatsApp',
      label: null,
      consentStatus: 'Consent_Pending',
      deletedAt: null,
    },
    {
      id: FOREIGN_ID,
      customerId: CUST_B,
      name: 'Foreign Contact',
      phone: '+919876599999',
      email: null,
      companyName: null,
      channel: 'WhatsApp',
      label: null,
      consentStatus: 'Opted_In',
      deletedAt: null,
    },
  ];

  const groups: Array<{
    id: string;
    customerId: string;
    name: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
  }> = [];

  const members: Array<{
    id: string;
    customerId: string;
    groupId: string;
    contactId: string;
    createdAt: Date;
  }> = [];

  const campaigns: Array<Record<string, unknown>> = [];
  const campaignRecipients: Array<Record<string, unknown>> = [];

  const prisma = {
    contact: {
      findMany: async (args?: {
        where?: {
          id?: { in?: string[] };
          customerId?: string;
          consentStatus?: string;
          deletedAt?: null;
        };
      }) =>
        contacts.filter((c) => {
          if (args?.where?.customerId && c.customerId !== args.where.customerId) return false;
          if (args?.where?.consentStatus && c.consentStatus !== args.where.consentStatus) return false;
          if (args?.where?.id?.in && !args.where.id.in.includes(c.id)) return false;
          if (args?.where?.deletedAt === null && c.deletedAt !== null) return false;
          return true;
        }),
    },
    conversation: {
      findMany: async () => [],
    },
    contactGroup: {
      findMany: async (args?: { where?: { id?: { in?: string[] }; customerId?: string } }) =>
        groups
          .filter(
            (g) =>
              (!args?.where?.customerId || g.customerId === args.where.customerId) &&
              (!args?.where?.id?.in || args.where.id.in.includes(g.id))
          )
          .map((g) => ({
            ...g,
            _count: { members: members.filter((m) => m.groupId === g.id).length },
          })),
      count: async (args?: { where?: { customerId?: string } }) =>
        groups.filter((g) => !args?.where?.customerId || g.customerId === args.where.customerId).length,
      findFirst: async (args?: {
        where?: { id?: string | { not?: string }; customerId?: string; name?: string };
      }) => {
        const found = groups.find((g) => {
          if (args?.where?.customerId && g.customerId !== args.where.customerId) return false;
          if (args?.where?.name && g.name !== args.where.name) return false;
          if (typeof args?.where?.id === 'string' && g.id !== args.where.id) return false;
          if (
            args?.where?.id &&
            typeof args.where.id === 'object' &&
            args.where.id.not &&
            g.id === args.where.id.not
          ) {
            return false;
          }
          return true;
        });
        if (!found) return null;
        return {
          ...found,
          members: members
            .filter((m) => m.groupId === found.id)
            .map((m) => ({
              ...m,
              contact: contacts.find((c) => c.id === m.contactId)!,
            })),
        };
      },
      create: async (args: { data: { customerId: string; name: string; description?: string | null } }) => {
        const created = {
          id: crypto.randomUUID(),
          customerId: args.data.customerId,
          name: args.data.name,
          description: args.data.description ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        groups.push(created);
        return created;
      },
      update: async (args: {
        where: { id: string };
        data: { name?: string; description?: string | null };
      }) => {
        const target = groups.find((g) => g.id === args.where.id)!;
        if (args.data.name !== undefined) target.name = args.data.name;
        if (args.data.description !== undefined) target.description = args.data.description;
        target.updatedAt = new Date();
        return {
          ...target,
          _count: { members: members.filter((m) => m.groupId === target.id).length },
        };
      },
      delete: async (args: { where: { id: string } }) => {
        const idx = groups.findIndex((g) => g.id === args.where.id);
        if (idx >= 0) groups.splice(idx, 1);
        for (let i = members.length - 1; i >= 0; i -= 1) {
          if (members[i].groupId === args.where.id) members.splice(i, 1);
        }
      },
    },
    contactGroupMember: {
      createMany: async (args: {
        data: Array<{ customerId: string; groupId: string; contactId: string }>;
        skipDuplicates?: boolean;
      }) => {
        let count = 0;
        for (const row of args.data) {
          const exists = members.some(
            (m) => m.groupId === row.groupId && m.contactId === row.contactId
          );
          if (exists && args.skipDuplicates) continue;
          members.push({
            id: crypto.randomUUID(),
            customerId: row.customerId,
            groupId: row.groupId,
            contactId: row.contactId,
            createdAt: new Date(),
          });
          count += 1;
        }
        return { count };
      },
      count: async (args?: { where?: { groupId?: string } }) =>
        members.filter((m) => !args?.where?.groupId || m.groupId === args.where.groupId).length,
      deleteMany: async (args?: {
        where?: { groupId?: string; contactId?: string; customerId?: string };
      }) => {
        let count = 0;
        for (let i = members.length - 1; i >= 0; i -= 1) {
          const m = members[i];
          if (
            (!args?.where?.groupId || m.groupId === args.where.groupId) &&
            (!args?.where?.contactId || m.contactId === args.where.contactId) &&
            (!args?.where?.customerId || m.customerId === args.where.customerId)
          ) {
            members.splice(i, 1);
            count += 1;
          }
        }
        return { count };
      },
      findMany: async (args?: {
        where?: { customerId?: string; groupId?: { in?: string[] } };
      }) =>
        members
          .filter(
            (m) =>
              (!args?.where?.customerId || m.customerId === args.where.customerId) &&
              (!args?.where?.groupId?.in || args.where.groupId.in.includes(m.groupId))
          )
          .map((m) => ({
            ...m,
            contact: contacts.find((c) => c.id === m.contactId)!,
          })),
    },
    whatsAppTemplate: {
      findFirst: async () => null,
    },
    messagePricing: {
      findUnique: async () => ({ unitPrice: 0.045 }),
    },
    customer: {
      findUnique: async () => ({ walletBalance: 100 }),
    },
    campaign: {
      create: async (args: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), ...args.data };
        campaigns.push(created);
        return created;
      },
    },
    campaignRecipient: {
      createMany: async (args: { data: Array<Record<string, unknown>> }) => {
        campaignRecipients.push(...args.data);
        return { count: args.data.length };
      },
    },
    $transaction: async <T>(fn: (tx: typeof prisma) => Promise<T>) => fn(prisma),
  };

  return {
    prisma: prisma as unknown as PrismaClient,
    campaigns,
    campaignRecipients,
    contacts,
    groups,
  };
}

describe('Task 5: Contact Groups & Group-Based Campaign Recipient Resolution', () => {
  it('supports Contact Group CRUD, multi-group membership, tenant isolation, and Agent RBAC', async () => {
    const state = createTask5MockPrisma();
    const contactsService = new ContactsService(() => state.prisma);
    const app = express();
    app.use(express.json());
    app.use('/api/v1/contacts', createContactsRouter({ env: testEnv, contactsService }));
    app.use(createErrorHandler(pino({ level: 'silent' }), 'test'));

    const adminAToken = makeToken(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, CUST_A);
    const adminBToken = makeToken(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, CUST_B);
    const agentAToken = makeToken(ACTIVE_ROLES.AGENT, DASHBOARD_TIERS.AGENT, CUST_A);

    // 1. Create two groups in Workspace A
    const g1 = await request(app)
      .post('/api/v1/contacts/groups')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ name: 'VIP Customers', description: 'High value' });
    expect(g1.status).toBe(201);
    const vipId = g1.body.data.id;

    const g2 = await request(app)
      .post('/api/v1/contacts/groups')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ name: 'Indore Customers' });
    expect(g2.status).toBe(201);
    const indoreId = g2.body.data.id;

    // 2. Edit/rename group
    const renamed = await request(app)
      .patch(`/api/v1/contacts/groups/${vipId}`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ name: 'VIP Gold' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.name).toBe('VIP Gold');

    // 3. Add Rahul to BOTH groups + Priya/OptedOut/Pending to VIP Gold
    const add1 = await request(app)
      .post(`/api/v1/contacts/groups/${vipId}/members`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ contactIds: [RAHUL_ID, PRIYA_ID, OPTED_OUT_ID, PENDING_ID] });
    expect(add1.status).toBe(200);
    expect(add1.body.data.memberCount).toBe(4);

    const add2 = await request(app)
      .post(`/api/v1/contacts/groups/${indoreId}/members`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ contactIds: [RAHUL_ID] });
    expect(add2.status).toBe(200);
    expect(add2.body.data.memberCount).toBe(1);

    // 4. Cannot add foreign workspace contact to Workspace A group
    const foreignAdd = await request(app)
      .post(`/api/v1/contacts/groups/${vipId}/members`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ contactIds: [FOREIGN_ID] });
    expect(foreignAdd.status).toBe(400);

    // 5. Cross-workspace Admin B cannot view/modify Workspace A's group
    const crossGet = await request(app)
      .get(`/api/v1/contacts/groups/${vipId}`)
      .set('Authorization', `Bearer ${adminBToken}`);
    expect(crossGet.status).toBe(404);

    // 6. Unauthorized Agent cannot create, edit, delete, or modify group members
    const agentCreate = await request(app)
      .post('/api/v1/contacts/groups')
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ name: 'Agent Group' });
    expect(agentCreate.status).toBe(403);

    const agentAdd = await request(app)
      .post(`/api/v1/contacts/groups/${vipId}/members`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ contactIds: [PRIYA_ID] });
    expect(agentAdd.status).toBe(403);

    // 7. Remove a contact from group & delete a temporary group (contacts remain intact)
    const rmRes = await request(app)
      .delete(`/api/v1/contacts/groups/${vipId}/members/${PRIYA_ID}`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(rmRes.status).toBe(200);
    expect(rmRes.body.data.memberCount).toBe(3);

    const tempGroup = await request(app)
      .post('/api/v1/contacts/groups')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ name: 'Temp Group' });
    const delRes = await request(app)
      .delete(`/api/v1/contacts/groups/${tempGroup.body.data.id}`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(delRes.status).toBe(200);
    expect(state.contacts.length).toBe(5);
  });

  it('deduplicates multi-group campaign recipients, excludes ineligible contacts, and preserves All/Individual/Telegram flows', async () => {
    const state = createTask5MockPrisma();
    const contactsService = new ContactsService(() => state.prisma);
    const campaignsService = new CampaignsService(() => state.prisma);
    const app = express();
    app.use(express.json());
    app.use('/api/v1/contacts', createContactsRouter({ env: testEnv, contactsService }));
    app.use('/api/v1/campaigns', createCampaignsRouter({ env: testEnv, campaignsService }));
    app.use(createErrorHandler(pino({ level: 'silent' }), 'test'));

    const adminAToken = makeToken(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, CUST_A);
    const adminBToken = makeToken(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, CUST_B);

    const g1 = await request(app)
      .post('/api/v1/contacts/groups')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ name: 'VIP' });
    const g2 = await request(app)
      .post('/api/v1/contacts/groups')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ name: 'Indore' });
    const gB = await request(app)
      .post('/api/v1/contacts/groups')
      .set('Authorization', `Bearer ${adminBToken}`)
      .send({ name: 'Tenant B Group' });

    const g1Id = g1.body.data.id;
    const g2Id = g2.body.data.id;
    const gBId = gB.body.data.id;

    // Rahul is in BOTH g1 and g2; OptedOut & Pending are in g1; Priya is in g2
    await request(app)
      .post(`/api/v1/contacts/groups/${g1Id}/members`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ contactIds: [RAHUL_ID, OPTED_OUT_ID, PENDING_ID] });
    await request(app)
      .post(`/api/v1/contacts/groups/${g2Id}/members`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ contactIds: [RAHUL_ID, PRIYA_ID] });

    // Estimate cost across both groups -> Rahul deduplicated, OptedOut+Pending excluded
    const estRes = await request(app)
      .post('/api/v1/campaigns/estimate')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ channel: 'WhatsApp', groupIds: [g1Id, g2Id] });
    expect(estRes.status).toBe(200);
    expect(estRes.body.data.optedInCount).toBe(2); // Rahul + Priya
    expect(estRes.body.data.duplicatesRemoved).toBe(1); // Rahul in both groups
    expect(estRes.body.data.suppressedCount).toBe(2); // OptedOut + Pending

    // Create WhatsApp campaign targeting multiple groups -> only 2 CampaignRecipient rows (1 for Rahul, 1 for Priya)
    const campRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        channel: 'WhatsApp',
        name: 'Multi-Group Promo',
        type: 'Bulk',
        audienceSource: 'CONTACT_GROUPS',
        groupIds: [g1Id, g2Id],
      });
    expect(campRes.status).toBe(201);
    expect(campRes.body.data.totalRecipients).toBe(2);
    expect(state.campaignRecipients).toHaveLength(2);

    // Foreign workspace group cannot be targeted
    const crossCampRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        channel: 'WhatsApp',
        name: 'Cross-Tenant Attempt',
        type: 'Bulk',
        audienceSource: 'CONTACT_GROUPS',
        groupIds: [gBId],
      });
    expect(crossCampRes.status).toBe(400);

    // Telegram multi-group campaign also deduplicates & excludes ineligible contacts
    const tgCampRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        channel: 'Telegram',
        name: 'Telegram Group Broadcast',
        description: 'Hello from Telegram group campaign!',
        type: 'Bulk',
        audienceSource: 'GROUPS',
        telegramAudienceMode: 'GROUPS',
        groupIds: [g1Id, g2Id],
      });
    expect(tgCampRes.status).toBe(201);
    expect(tgCampRes.body.data.totalRecipients).toBe(2);

    // All Contacts (segment) still works
    const segRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        channel: 'WhatsApp',
        name: 'All Contacts Segment',
        type: 'Bulk',
        audienceSource: 'CONTACTS_FILTER',
        segment: { source: 'CONTACTS_FILTER' },
      });
    expect(segRes.status).toBe(201);
    expect(segRes.body.data.totalRecipients).toBe(2);

    // Individual selection still works
    const indRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        channel: 'WhatsApp',
        name: 'Individual Outreach',
        type: 'Manual',
        audienceSource: 'MANUAL',
        recipients: [{ name: 'Rahul', phone: '+919876500001' }],
      });
    expect(indRes.status).toBe(201);
    expect(indRes.body.data.totalRecipients).toBe(1);
  });
});
