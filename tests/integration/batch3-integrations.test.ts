import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { AiAgentService } from '../../src/modules/ai-agent/aiAgent.service';
import { GoogleService } from '../../src/modules/google/google.service';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
});

const UUID_CUST_1 = '11111111-1111-4111-8111-111111111111';
const UUID_ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_AGENT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function createMockPrisma() {
  const aiConfigs: Record<string, Record<string, unknown>> = {};
  const knowledgeItems: Array<Record<string, unknown>> = [];
  const leadSources: Array<Record<string, unknown>> = [];
  const metaAds: Record<string, Record<string, unknown>> = {};
  const externalIntegrations: Array<Record<string, unknown>> = [];
  const syncLogs: Array<Record<string, unknown>> = [];
  const igRules: Array<Record<string, unknown>> = [];
  const googleProfiles: Record<string, Record<string, unknown>> = {};
  const googleSearches: Array<Record<string, unknown>> = [];

  const mockPrisma = {
    aiAgentConfig: {
      findUnique: async ({ where }: { where: { customerId: string } }) =>
        aiConfigs[where.customerId] ?? null,
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { customerId: string };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const record = aiConfigs[where.customerId]
          ? { ...aiConfigs[where.customerId], ...update, updatedAt: new Date() }
          : { id: 'ai-1', updatedAt: new Date(), ...create };
        aiConfigs[where.customerId] = record;
        const { providerCredentialsEncrypted: _enc, ...safe } = record;
        return safe;
      },
    },
    aiKnowledgeItem: {
      findMany: async () => knowledgeItems.filter((k) => k.deletedAt === null),
      findFirst: async ({ where }: { where: { id: string } }) =>
        knowledgeItems.find((k) => k.id === where.id && k.deletedAt === null) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const item = {
          id: `71000000-0000-4000-8000-00000000000${knowledgeItems.length + 1}`,
          createdAt: new Date(),
          deletedAt: null,
          ...data,
        };
        knowledgeItems.push(item);
        return item;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = knowledgeItems.find((k) => k.id === where.id);
        if (!found) throw new Error('Not found');
        Object.assign(found, data);
        return found;
      },
    },
    leadSource: {
      findMany: async () => leadSources,
      upsert: async ({ create }: { create: Record<string, unknown> }) => {
        const created = { id: `ls-${leadSources.length + 1}`, updatedAt: new Date(), ...create };
        leadSources.push(created);
        const { credentialsEncrypted: _enc, ...safe } = created;
        return safe;
      },
    },
    metaAdsWorkspace: {
      findUnique: async ({ where }: { where: { customerId: string } }) =>
        metaAds[where.customerId] ?? null,
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { customerId: string };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const rec = metaAds[where.customerId]
          ? { ...metaAds[where.customerId], ...update }
          : { id: 'ma-1', ...create };
        metaAds[where.customerId] = rec;
        return rec;
      },
    },
    externalIntegration: {
      findMany: async () => externalIntegrations,
      findFirst: async ({ where }: { where: { id: string } }) =>
        externalIntegrations.find((e) => e.id === where.id) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `72000000-0000-4000-8000-00000000000${externalIntegrations.length + 1}`,
          createdAt: new Date(),
          ...data,
        };
        externalIntegrations.push(created);
        const { apiKeyEncrypted: _enc, ...safe } = created;
        return safe;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = externalIntegrations.find((e) => e.id === where.id);
        if (found) Object.assign(found, data);
        return found;
      },
    },
    externalSyncLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const log = { id: `sync-${syncLogs.length + 1}`, createdAt: new Date(), ...data };
        syncLogs.push(log);
        return log;
      },
    },
    instagramCommentRule: {
      findMany: async () => igRules,
      findFirst: async ({ where }: { where: { id: string } }) =>
        igRules.find((r) => r.id === where.id) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const rule = {
          id: `73000000-0000-4000-8000-00000000000${igRules.length + 1}`,
          createdAt: new Date(),
          ...data,
        };
        igRules.push(rule);
        return rule;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
        Object.assign(igRules.find((r) => r.id === where.id)!, data),
      delete: async ({ where }: { where: { id: string } }) => ({ id: where.id }),
    },
    googleBusinessProfile: {
      findUnique: async ({ where }: { where: { customerId: string } }) =>
        googleProfiles[where.customerId] ?? null,
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { customerId: string };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const rec = googleProfiles[where.customerId]
          ? { ...googleProfiles[where.customerId], ...update }
          : { id: 'gb-1', ...create };
        googleProfiles[where.customerId] = rec;
        const { tokensEncrypted: _enc, ...safe } = rec;
        return safe;
      },
    },
    googlePlacesSearch: {
      findMany: async () => googleSearches,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const s = { id: `gp-${googleSearches.length + 1}`, createdAt: new Date(), ...data };
        googleSearches.push(s);
        return s;
      },
    },
    $transaction: async <T>(arg: (tx: unknown) => Promise<T>) => arg(mockPrisma),
  };

  return { prisma: mockPrisma as unknown as PrismaClient, aiConfigs, externalIntegrations };
}

describe('Batch 3: AI Agent, Integrations, Google & Instagram', () => {
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let agentToken: string;
  let mockStore: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    mockStore = createMockPrisma();
    app = createApp({
      env: testEnv,
      aiAgentService: new AiAgentService(() => mockStore.prisma, testEnv),
      integrationsService: new IntegrationsService(() => mockStore.prisma, testEnv),
      googleService: new GoogleService(() => mockStore.prisma, testEnv),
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

  it('encrypts AI provider keys, manages knowledge base, and blocks AGENT', async () => {
    const agentDenied = await request(app)
      .get('/api/v1/ai-agent')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(agentDenied.status).toBe(403);

    const putRes = await request(app)
      .put('/api/v1/ai-agent')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        agentEnabled: true,
        selectedProvider: 'gemini',
        providerApiKey: 'AIzaSyDummyKeyForTest123456',
      });
    expect(putRes.status).toBe(200);
    expect(putRes.body.data.providerCredentialsEncrypted).toBeUndefined();

    const kbRes = await request(app)
      .post('/api/v1/ai-agent/knowledge')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ type: 'faq', title: 'Pricing FAQ', content: 'Plans start at $49/mo.' });
    expect(kbRes.status).toBe(201);
  });

  it('encrypts external keys & manages lead-sources, meta-ads, instagram, and google places', async () => {
    const lsRes = await request(app)
      .put('/api/v1/lead-sources/india_mart')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'IndiaMART', connected: true, enabled: true, credentials: { apiKey: 'secret-im' } });
    expect(lsRes.status).toBe(200);
    expect(lsRes.body.data.credentialsEncrypted).toBeUndefined();

    const extRes = await request(app)
      .post('/api/v1/external-integrations')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        softwareName: 'Zoho CRM',
        category: 'CRM',
        apiEndpoint: 'https://api.zoho.com/crm/v2',
        authType: 'Bearer',
        apiKey: 'zoho-secret-key-12345',
      });
    expect(extRes.status).toBe(201);
    expect(extRes.body.data.apiKeyEncrypted).toBeUndefined();

    const syncRes = await request(app)
      .post(`/api/v1/external-integrations/${extRes.body.data.id}/sync`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(syncRes.status).toBe(201);

    const igRes = await request(app)
      .post('/api/v1/instagram/comment-rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ keyword: 'PRICE', privateReply: 'Sent pricing to your DM!' });
    expect(igRes.status).toBe(201);

    // A DM rule keeps its trigger when toggled, and stays off when another field changes
    const dmRes = await request(app)
      .post('/api/v1/instagram/comment-rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ keyword: 'DEMO', privateReply: 'Here is the demo.', publicReply: null, trigger: 'dm' });
    expect(dmRes.status).toBe(201);
    const patchRule = (body: Record<string, unknown>) =>
      request(app)
        .patch(`/api/v1/instagram/comment-rules/${dmRes.body.data.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send(body);
    const offRes = await patchRule({ enabled: false });
    expect(offRes.body.data).toMatchObject({ enabled: false, trigger: 'dm' });
    const bothRes = await patchRule({ trigger: 'both' });
    expect(bothRes.body.data).toMatchObject({ enabled: false, trigger: 'both' });

    const gpRes = await request(app)
      .post('/api/v1/google-places/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ keyword: 'Dental Clinics', location: 'Mumbai' });
    expect(gpRes.status).toBe(201);
    expect(gpRes.body.data.configured).toBe(false);
  });
});
