import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { ConflictError } from '../../src/common/errors/AppError';
import { encryptSecret } from '../../src/common/utils/crypto';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { ChannelsService } from '../../src/modules/channels/channels.service';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import { IngestService } from '../../src/modules/ingest/ingest.service';
import { LeadsService } from '../../src/modules/leads/leads.service';
import { upsertSharedLeadSafe } from '../../src/modules/leads/sharedLead.utils';
import { initQueuesAndWorkers } from '../../src/queues';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
});

const UUID_CUST_1 = '11111111-1111-4111-8111-111111111111';
const UUID_CUST_2 = '22222222-2222-4222-8222-222222222222';
const UUID_SUPER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UUID_ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_ADMIN_2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UUID_AGENT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const UUID_AGENT_OTHER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown> | undefined): boolean {
  if (!where) return true;
  if ('deletedAt' in where && where.deletedAt === null && row.deletedAt !== null) return false;
  if ('id' in where && row.id !== where.id) return false;
  if ('customerId' in where && row.customerId !== where.customerId) return false;
  if ('phone' in where && row.phone !== where.phone) return false;
  if ('phoneNormalized' in where && row.phoneNormalized !== where.phoneNormalized) return false;
  if ('phoneNumberId' in where && row.phoneNumberId !== where.phoneNumberId) return false;
  if ('status' in where && row.status !== where.status) return false;
  if ('sourceKey' in where && row.sourceKey !== where.sourceKey) return false;
  if ('assignedTo' in where && row.assignedTo !== where.assignedTo) return false;
  if (Array.isArray(where.OR)) {
    const ok = where.OR.some((clause) => matchesWhere(row, clause as Record<string, unknown>));
    if (!ok) return false;
  }
  if (Array.isArray(where.AND)) {
    const ok = where.AND.every((clause) => matchesWhere(row, clause as Record<string, unknown>));
    if (!ok) return false;
  }
  return true;
}

function createPhase1MockPrisma() {
  const users = [
    { id: UUID_SUPER, customerId: null, name: 'Super Admin', email: 'super@crm.com', deletedAt: null },
    { id: UUID_ADMIN_1, customerId: UUID_CUST_1, name: 'Admin A', email: 'adminA@t1.com', deletedAt: null },
    { id: UUID_ADMIN_2, customerId: UUID_CUST_2, name: 'Admin B', email: 'adminB@t2.com', deletedAt: null },
    { id: UUID_AGENT_1, customerId: UUID_CUST_1, name: 'Agent 1', email: 'agent1@t1.com', deletedAt: null },
  ];

  const leads: Array<Record<string, unknown>> = [
    {
      id: '10000000-0000-4000-8000-000000000001',
      customerId: UUID_CUST_1,
      createdByUserId: UUID_ADMIN_1,
      assignedTo: null,
      name: 'Admin A Unassigned',
      phone: '+919876543210',
      phoneNormalized: '+919876543210',
      email: 'a@example.com',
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
      id: '10000000-0000-4000-8000-000000000002',
      customerId: UUID_CUST_2,
      createdByUserId: UUID_ADMIN_2,
      assignedTo: null,
      name: 'Admin B Unassigned',
      phone: '+919876543211',
      phoneNormalized: '+919876543211',
      email: 'b@example.com',
      companyName: 'Beta',
      source: 'Meta Ads',
      stage: 'New',
      consentStatus: 'Opted_In',
      attributionMeta: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    },
    {
      id: '10000000-0000-4000-8000-000000000003',
      customerId: null,
      createdByUserId: UUID_SUPER,
      assignedTo: null,
      name: 'Super Admin Global Lead',
      phone: '+919876543212',
      phoneNormalized: '+919876543212',
      email: 's@example.com',
      companyName: 'Global',
      source: 'Website',
      stage: 'New',
      consentStatus: 'Opted_In',
      attributionMeta: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    },
    {
      id: '10000000-0000-4000-8000-000000000004',
      customerId: UUID_CUST_1,
      createdByUserId: UUID_ADMIN_1,
      assignedTo: UUID_AGENT_OTHER,
      name: 'Other Agent Lead',
      phone: '+919876543213',
      phoneNormalized: '+919876543213',
      email: null,
      companyName: null,
      source: 'Manual',
      stage: 'Qualified',
      consentStatus: 'Consent_Pending',
      attributionMeta: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    },
  ];

  const channels: Array<Record<string, unknown>> = [
    {
      id: 'ch-1',
      customerId: UUID_CUST_1,
      channelType: 'whatsapp',
      phoneNumberId: '109876543210987',
      status: 'connected',
      deletedAt: null,
    },
  ];

  const contacts: Array<Record<string, unknown>> = [];
  const conversations: Array<Record<string, unknown>> = [];
  const leadSources: Array<Record<string, unknown>> = [];
  const receipts = new Set<string>();
  const externalSyncLogs: Array<Record<string, unknown>> = [];

  const enrichLead = (row: Record<string, unknown>) => ({
    ...row,
    createdByUser: users.find((u) => u.id === row.createdByUserId)
      ? { id: row.createdByUserId, name: users.find((u) => u.id === row.createdByUserId)!.name, email: users.find((u) => u.id === row.createdByUserId)!.email }
      : null,
    assignedToUser: users.find((u) => u.id === row.assignedTo)
      ? { id: row.assignedTo, name: users.find((u) => u.id === row.assignedTo)!.name, email: users.find((u) => u.id === row.assignedTo)!.email }
      : null,
  });

  const prisma = {
    user: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        users.find((u) => matchesWhere(u, where)) ?? null,
    },
    customer: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        if (where.id === UUID_CUST_1 || where.id === UUID_CUST_2) {
          return { id: where.id, companyName: 'Workspace', deletedAt: null };
        }
        return null;
      },
    },
    lead: {
      findMany: async ({ where, skip = 0, take = 50 }: { where?: Record<string, unknown>; skip?: number; take?: number }) =>
        leads
          .filter((r) => matchesWhere(r, where))
          .slice(skip, skip + take)
          .map(enrichLead),
      count: async ({ where }: { where?: Record<string, unknown> }) =>
        leads.filter((r) => matchesWhere(r, where)).length,
      findFirst: async ({ where }: { where?: Record<string, unknown> }) => {
        const found = leads.find((r) => matchesWhere(r, where));
        return found ? enrichLead(found) : null;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: crypto.randomUUID(),
          customerId: data.customerId ?? null,
          createdByUserId: data.createdByUserId ?? null,
          assignedTo: data.assignedTo ?? null,
          leadSourceId: data.leadSourceId ?? null,
          name: data.name ?? 'Lead',
          phone: data.phone,
          phoneNormalized: data.phoneNormalized ?? null,
          email: data.email ?? null,
          companyName: data.companyName ?? null,
          source: data.source ?? 'Manual',
          stage: data.stage ?? 'New',
          consentStatus: data.consentStatus ?? 'Consent_Pending',
          notes: data.notes ?? null,
          country: data.country ?? null,
          nextFollowupAt: data.nextFollowupAt ?? null,
          externalLeadId: data.externalLeadId ?? null,
          externalCampaignId: data.externalCampaignId ?? null,
          externalCampaignName: data.externalCampaignName ?? null,
          externalAdId: data.externalAdId ?? null,
          externalFormId: data.externalFormId ?? null,
          attributionMeta: data.attributionMeta ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
        };
        leads.push(created);
        return enrichLead(created);
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = leads.findIndex((l) => l.id === where.id);
        if (idx === -1) throw new Error('Not found');
        leads[idx] = { ...leads[idx], ...data, updatedAt: new Date() };
        return enrichLead(leads[idx]);
      },
    },
    leadSource: {
      findFirst: async ({ where }: { where?: Record<string, unknown> }) =>
        leadSources.find((ls) => matchesWhere(ls, where)) ?? null,
      findUnique: async ({ where }: { where: { customerId_sourceKey?: { customerId: string; sourceKey: string } } }) => {
        if (where.customerId_sourceKey) {
          return (
            leadSources.find(
              (ls) =>
                ls.customerId === where.customerId_sourceKey!.customerId &&
                ls.sourceKey === where.customerId_sourceKey!.sourceKey
            ) ?? null
          );
        }
        return null;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = leadSources.findIndex((ls) => ls.id === where.id);
        if (idx === -1) throw new Error('Not found');
        leadSources[idx] = { ...leadSources[idx], ...data };
        return leadSources[idx];
      },
      upsert: async ({ where, update, create }: { where: { customerId_sourceKey?: { customerId: string; sourceKey: string } }; update: Record<string, unknown>; create: Record<string, unknown> }) => {
        const existing = where.customerId_sourceKey
          ? leadSources.find(
              (ls) =>
                ls.customerId === where.customerId_sourceKey!.customerId &&
                ls.sourceKey === where.customerId_sourceKey!.sourceKey
            )
          : undefined;
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const created = { id: crypto.randomUUID(), ...create };
        leadSources.push(created);
        return created;
      },
    },
    channelAccount: {
      findFirst: async ({ where }: { where?: Record<string, unknown> }) =>
        channels.find((c) => matchesWhere(c, where)) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const ch = { id: crypto.randomUUID(), ...data, deletedAt: null };
        channels.push(ch);
        return ch;
      },
    },
    conversation: {
      findFirst: async ({ where }: { where?: Record<string, unknown> }) =>
        conversations.find((c) => {
          if (where?.customerId && c.customerId !== where.customerId) return false;
          if (where?.channel && c.channel !== where.channel) return false;
          if (where?.externalContactId && c.externalContactId !== where.externalContactId) return false;
          if (Array.isArray(where?.OR)) {
            return (where.OR as Array<Record<string, unknown>>).some(
              (clause) =>
                (clause.externalContactId && c.externalContactId === clause.externalContactId) ||
                (clause.leadId && c.leadId === clause.leadId)
            );
          }
          return true;
        }) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const conv = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        conversations.push(conv);
        return conv;
      },
    },
    inboundEventReceipt: {
      findUnique: async ({ where }: { where: { customerId_externalEventId?: { customerId: string; externalEventId: string } } }) => {
        const key = where.customerId_externalEventId
          ? `${where.customerId_externalEventId.customerId}:${where.customerId_externalEventId.externalEventId}`
          : '';
        return receipts.has(key) ? { id: 'r-1', responseSummary: {} } : null;
      },
      create: async ({ data }: { data: { customerId: string; externalEventId: string } }) => {
        const key = `${data.customerId}:${data.externalEventId}`;
        if (receipts.has(key)) {
          const err = new Error('Unique constraint failed') as Error & { code: string };
          err.code = 'P2002';
          throw err;
        }
        receipts.add(key);
        return data;
      },
    },
    externalSyncLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const log = { id: crypto.randomUUID(), ...data, createdAt: new Date() };
        externalSyncLogs.push(log);
        return log;
      },
    },
    contact: {
      findFirst: async ({ where }: { where?: Record<string, unknown> }) =>
        contacts.find((c) => {
          if (where?.customerId && c.customerId !== where.customerId) return false;
          if (where?.deletedAt === null && c.deletedAt !== null) return false;
          if (Array.isArray(where?.OR)) {
            return (where.OR as Array<Record<string, unknown>>).some(
              (clause) =>
                (clause.phone && c.phone === clause.phone) ||
                (clause.leadId && c.leadId === clause.leadId)
            );
          }
          return true;
        }) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: crypto.randomUUID(),
          ...data,
          deletedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        contacts.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = contacts.findIndex((c) => c.id === where.id);
        if (idx === -1) throw new Error('Contact not found');
        contacts[idx] = { ...contacts[idx], ...data, updatedAt: new Date() };
        return contacts[idx];
      },
    },
    activityLog: {
      create: async () => ({ id: crypto.randomUUID() }),
    },
    auditLog: {
      create: async () => ({ id: crypto.randomUUID() }),
    },
    $transaction: async <T>(arg: (tx: unknown) => Promise<T>) => arg(prisma),
  };

  return { prisma: prisma as unknown as PrismaClient, leads, contacts, conversations, leadSources, externalSyncLogs };
}

function makeToken(role: string, dashboardTier: string, userId: string, customerId: string | null, email: string) {
  return signAccessToken(
    {
      sub: userId,
      customerId,
      role,
      dashboardTier,
      email,
    },
    testEnv
  );
}

describe('Phase 1 Shared Leads, Deduplication, Ingest & Isolation', () => {
  let mockDb: ReturnType<typeof createPhase1MockPrisma>;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    mockDb = createPhase1MockPrisma();
    app = createApp({
      env: testEnv,
      leadsService: new LeadsService(() => mockDb.prisma),
      conversationsService: new ConversationsService(() => mockDb.prisma),
      ingestService: new IngestService(() => mockDb.prisma, testEnv),
      checkDatabaseReady: async () => true,
      checkRedisReady: async () => true,
    });
  });

  it('allows SUPER_ADMIN platform visibility while isolating CUSTOMER_ADMINs to their own workspace leads', async () => {
    const superToken = makeToken(ACTIVE_ROLES.SUPER_ADMIN, DASHBOARD_TIERS.SUPER_ADMIN, UUID_SUPER, null, 'super@crm.com');
    const admin1Token = makeToken(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, UUID_ADMIN_1, UUID_CUST_1, 'adminA@t1.com');
    const admin2Token = makeToken(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, UUID_ADMIN_2, UUID_CUST_2, 'adminB@t2.com');

    const [superRes, admin1Res, admin2Res] = await Promise.all([
      request(app).get('/api/v1/leads?page=1&limit=10').set('Authorization', `Bearer ${superToken}`),
      request(app).get('/api/v1/leads?page=1&limit=10').set('Authorization', `Bearer ${admin1Token}`),
      request(app).get('/api/v1/leads?page=1&limit=10').set('Authorization', `Bearer ${admin2Token}`),
    ]);

    expect(superRes.status).toBe(200);
    expect(admin1Res.status).toBe(200);
    expect(admin2Res.status).toBe(200);
    expect(superRes.body.meta.total).toBe(4);
    expect((admin1Res.body.data as Array<{ customerId: string }>).every((l) => l.customerId === UUID_CUST_1)).toBe(true);
    expect((admin2Res.body.data as Array<{ customerId: string }>).every((l) => l.customerId === UUID_CUST_2)).toBe(true);
  });

  it('restricts AGENT visibility to own assigned + own-tenant unassigned leads only and supports claim', async () => {
    const agentToken = makeToken(ACTIVE_ROLES.AGENT, DASHBOARD_TIERS.AGENT, UUID_AGENT_1, UUID_CUST_1, 'agent1@t1.com');

    const listRes = await request(app)
      .get('/api/v1/leads')
      .set('Authorization', `Bearer ${agentToken}`);

    expect(listRes.status).toBe(200);
    const visibleIds = (listRes.body.data as Array<{ id: string }>).map((l) => l.id);
    // Sees own-tenant unassigned lead (...0001), NOT Admin B (...0002), NOT Global (...0003), NOT Other Agent (...0004)
    expect(visibleIds).toEqual(['10000000-0000-4000-8000-000000000001']);

    // Agent can claim own-tenant unassigned lead
    const claimRes = await request(app)
      .post('/api/v1/leads/10000000-0000-4000-8000-000000000001/claim')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(claimRes.status).toBe(200);
    expect(claimRes.body.data.assignedTo).toBe(UUID_AGENT_1);

    // Agent cannot claim another tenant's unassigned lead (scoped findFirst returns 404)
    const crossClaim = await request(app)
      .post('/api/v1/leads/10000000-0000-4000-8000-000000000002/claim')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(crossClaim.status).toBe(404);
  });

  it('imports CSV/Excel rows via POST /leads/import scoped to tenant without touching other workspaces', async () => {
    const admin1Token = makeToken(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, UUID_ADMIN_1, UUID_CUST_1, 'adminA@t1.com');

    const res = await request(app)
      .post('/api/v1/leads/import')
      .set('Authorization', `Bearer ${admin1Token}`)
      .send({
        source: 'Excel Import',
        duplicateStrategy: 'merge',
        leads: [
          { name: 'Admin A Same Phone As B', phone: '+91 98765-43211' },
          { name: 'Brand New Lead', phone: '+919999888877', companyName: 'NewCo' },
        ],
      });

    expect(res.status).toBe(201);
    expect(res.body.data.imported).toBe(2);
    expect(res.body.data.merged).toBe(0);

    const existingB = mockDb.leads.find((l) => l.id === '10000000-0000-4000-8000-000000000002');
    expect(existingB?.customerId).toBe(UUID_CUST_2);
    expect(existingB?.source).toBe('Meta Ads');
    expect(existingB?.createdByUserId).toBe(UUID_ADMIN_2);
    expect(existingB?.attributionMeta).toBeNull();
  });

  it('recovers from PostgreSQL P2002 race conditions in upsertSharedLeadSafe', async () => {
    let attempts = 0;
    const racePrisma = {
      lead: {
        findFirst: async () => (attempts === 0 ? null : mockDb.leads[0]),
        create: async () => {
          attempts += 1;
          const err = new Error('Unique violation') as Error & { code: string };
          err.code = 'P2002';
          throw err;
        },
        update: mockDb.prisma.lead.update,
      },
    } as unknown as PrismaClient;

    const result = await upsertSharedLeadSafe(racePrisma, {
      name: 'Concurrent Lead',
      phone: '+919876543210',
      source: 'Google Ads',
      duplicateStrategy: 'merge_preserve',
    });

    expect(result.action).toBe('merged');
    expect(result.lead.id).toBe(mockDb.leads[0].id);
  });

  it('accepts public website leads at POST /ingest/public-lead and ignores honeypot spam', async () => {
    const publicRes = await request(app)
      .post('/api/v1/ingest/public-lead')
      .send({
        name: 'Website Visitor',
        phone: '+919111222333',
        email: 'visitor@web.com',
        source: 'Website',
      });

    expect(publicRes.status).toBe(201);
    expect(publicRes.body.data.accepted).toBe(true);
    expect(mockDb.leads.some((l) => l.phoneNormalized === '+919111222333')).toBe(true);

    const botRes = await request(app)
      .post('/api/v1/ingest/public-lead')
      .send({
        name: 'Spam Bot',
        phone: '+919000000000',
        websiteHoneypot: 'http://spam.example.com',
      });
    expect(botRes.status).toBe(201);
    expect(botRes.body.data.leadCreated).toBe(false);
    expect(mockDb.leads.some((l) => l.phone === '+919000000000')).toBe(false);
  });

  it('enforces Google Ads enabled flag, timing-safe google_key, and lead_id receipt deduplication', async () => {
    mockDb.leadSources.push({
      id: 'ls-gads-1',
      customerId: UUID_CUST_1,
      sourceKey: 'google_ads',
      enabled: true,
      connected: true,
      credentialsEncrypted: { encrypted: encryptSecret(JSON.stringify({ webhookKey: 'secret-gads-key' }), testEnv) },
      fieldMapping: { campaignName: 'Spring Promo' },
      leadsCaptured: 0,
    });

    const ingestService = new IngestService(() => mockDb.prisma, testEnv);

    // Wrong key -> 401
    await expect(
      ingestService.ingestGoogleAdsWebhook(UUID_CUST_1, {
        lead_id: 'gads-lead-1',
        google_key: 'wrong-key',
        user_column_data: [
          { column_id: 'FULL_NAME', string_value: 'GAds User' },
          { column_id: 'PHONE_NUMBER', string_value: '+919777666555' },
        ],
      })
    ).rejects.toThrow(/Invalid Google Ads webhook key/);

    // Valid key -> accepted
    const first = await ingestService.ingestGoogleAdsWebhook(UUID_CUST_1, {
      lead_id: 'gads-lead-1',
      campaign_id: 'cmp-1',
      form_id: 'frm-1',
      google_key: 'secret-gads-key',
      user_column_data: [
        { column_id: 'FULL_NAME', string_value: 'GAds User' },
        { column_id: 'PHONE_NUMBER', string_value: '+919777666555' },
      ],
    });
    expect(first.leadCreated).toBe(true);
    expect(first.source).toBe('Google Ads');

    // Duplicate lead_id -> deduplicated without creating second lead
    const dup = await ingestService.ingestGoogleAdsWebhook(UUID_CUST_1, {
      lead_id: 'gads-lead-1',
      google_key: 'secret-gads-key',
      user_column_data: [
        { column_id: 'FULL_NAME', string_value: 'GAds User' },
        { column_id: 'PHONE_NUMBER', string_value: '+919777666555' },
      ],
    });
    expect((dup as { duplicate?: boolean }).duplicate).toBe(true);
  });

  it('rejects connecting a WhatsApp phoneNumberId already connected on another workspace', async () => {
    const channelsService = new ChannelsService(() => mockDb.prisma, testEnv);
    await expect(
      channelsService.connectWhatsApp(UUID_CUST_2, {
        businessName: 'Duplicate WABA',
        phone: '+919888777666',
        wabaId: 'waba-2',
        phoneNumberId: '109876543210987',
        accessToken: 'EAAG-test-token',
      })
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('fails fast in production when Redis is unavailable during initQueuesAndWorkers', async () => {
    const prodEnv = parseEnv({
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      API_PREFIX: '/api/v1',
      CORS_ORIGINS: 'https://crm.example.com',
      JWT_ACCESS_SECRET: 'prod-access-secret-with-at-least-32-characters',
      JWT_REFRESH_SECRET: 'prod-refresh-secret-with-at-least-32-characters',
      CREDENTIALS_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    });

    await expect(initQueuesAndWorkers(prodEnv, mockDb.prisma)).rejects.toThrow(
      /REDIS_URL is required in production/
    );
  });

  it('rejects cross-tenant leadId, drops cross-tenant assignedTo, requires Super Admin workspace, and auto-creates tenant-owned Contact on chat handoff', async () => {
    const admin2Token = makeToken(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, UUID_ADMIN_2, UUID_CUST_2, 'adminB@t2.com');
    const superToken = makeToken(ACTIVE_ROLES.SUPER_ADMIN, DASHBOARD_TIERS.SUPER_ADMIN, UUID_SUPER, null, 'super@crm.com');

    // 1a. Customer Admin B cannot open a conversation using Tenant 1's leadId (404)
    const crossTenantLeadRes = await request(app)
      .post('/api/v1/conversations')
      .set('Authorization', `Bearer ${admin2Token}`)
      .send({
        leadId: '10000000-0000-4000-8000-000000000001',
        channel: 'WhatsApp',
        externalContactId: '+919876543210',
      });
    expect(crossTenantLeadRes.status).toBe(404);

    // 1b. Customer Admin B opens own Tenant 2 lead while passing Tenant 1 Agent as assignedTo
    const handoffRes = await request(app)
      .post('/api/v1/conversations')
      .set('Authorization', `Bearer ${admin2Token}`)
      .send({
        leadId: '10000000-0000-4000-8000-000000000002',
        channel: 'WhatsApp',
        externalContactId: '+919876543211',
        assignedTo: UUID_AGENT_1, // belongs to UUID_CUST_1, NOT UUID_CUST_2
      });

    expect(handoffRes.status).toBe(201);
    expect(handoffRes.body.data.customerId).toBe(UUID_CUST_2);
    expect(handoffRes.body.data.assignedTo).toBeNull();
    const tenant2Contacts = mockDb.contacts.filter((c) => c.customerId === UUID_CUST_2);
    expect(tenant2Contacts).toHaveLength(1);
    expect(tenant2Contacts[0].consentStatus).toBe('Consent_Pending');

    // Re-opening does not create duplicate Contact or Conversation in Tenant 2
    const repeatRes = await request(app)
      .post('/api/v1/conversations')
      .set('Authorization', `Bearer ${admin2Token}`)
      .send({
        leadId: '10000000-0000-4000-8000-000000000002',
        channel: 'WhatsApp',
        externalContactId: '+919876543211',
      });
    expect(repeatRes.status).toBe(200);
    expect(mockDb.contacts.filter((c) => c.customerId === UUID_CUST_2)).toHaveLength(1);
    expect(mockDb.conversations.filter((c) => c.customerId === UUID_CUST_2)).toHaveLength(1);

    // 2. Super Admin without customerId on a customerId=null Shared Lead must be rejected (400)
    const missingWorkspaceRes = await request(app)
      .post('/api/v1/conversations')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        leadId: '10000000-0000-4000-8000-000000000003',
        channel: 'WhatsApp',
        externalContactId: '+919876543212',
      });
    expect(missingWorkspaceRes.status).toBe(400);

    // 3. Super Admin with explicit customerId=UUID_CUST_2 succeeds and isolates Contact/Conversation to UUID_CUST_2
    const validSuperRes = await request(app)
      .post('/api/v1/conversations')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        customerId: UUID_CUST_2,
        leadId: '10000000-0000-4000-8000-000000000003',
        channel: 'WhatsApp',
        externalContactId: '+919876543212',
      });
    expect(validSuperRes.status).toBe(201);
    expect(validSuperRes.body.data.customerId).toBe(UUID_CUST_2);
    expect(mockDb.contacts.filter((c) => c.customerId === UUID_CUST_2 && c.phone === '+919876543212')).toHaveLength(1);

    // Original Shared Lead attribution & source remain untouched
    const originalLead = mockDb.leads.find((l) => l.id === '10000000-0000-4000-8000-000000000001');
    expect(originalLead?.source).toBe('Manual');
    expect(originalLead?.createdByUserId).toBe(UUID_ADMIN_1);
  });
});

