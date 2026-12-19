import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { decryptSecret, encryptSecret } from '../../src/common/utils/crypto';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  META_APP_ID: 'meta-app-123',
  META_APP_SECRET: 'meta-app-secret-for-tests-123456',
  META_OAUTH_REDIRECT_URI: 'http://localhost:4000/api/v1/lead-sources/meta-ads/oauth/callback',
  GOOGLE_CLIENT_ID: 'google-client-123',
  GOOGLE_CLIENT_SECRET: 'google-secret-123',
  GOOGLE_ADS_REDIRECT_URI: 'http://localhost:4000/api/v1/lead-sources/google-ads/oauth/callback',
  GOOGLE_ADS_DEVELOPER_TOKEN: 'dev-token-123',
});

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';
const ADMIN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const AGENT_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function createMockPrisma() {
  const leadSources: Array<Record<string, unknown>> = [];
  const metaAdsWorkspaces: Array<Record<string, unknown>> = [];
  const leads: Array<Record<string, unknown>> = [];
  const conversations: Array<Record<string, unknown>> = [];
  const appointments: Array<Record<string, unknown>> = [];

  const mockPrisma = {
    leadSource: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        const keys = (where.sourceKey as { in?: string[] } | undefined)?.in;
        return leadSources.filter((s) => {
          if (where.customerId && s.customerId !== where.customerId) return false;
          if (keys && !keys.includes(String(s.sourceKey))) return false;
          return true;
        });
      },
      findUnique: async ({
        where,
      }: {
        where: { customerId_sourceKey: { customerId: string; sourceKey: string } };
      }) =>
        leadSources.find(
          (s) =>
            s.customerId === where.customerId_sourceKey.customerId &&
            s.sourceKey === where.customerId_sourceKey.sourceKey
        ) ?? null,
      upsert: async ({
        where,
        update,
        create,
      }: {
        where: { customerId_sourceKey: { customerId: string; sourceKey: string } };
        update: Record<string, unknown>;
        create: Record<string, unknown>;
      }) => {
        const existing = leadSources.find(
          (s) =>
            s.customerId === where.customerId_sourceKey.customerId &&
            s.sourceKey === where.customerId_sourceKey.sourceKey
        );
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() });
          return existing;
        }
        const created = { id: `ls-${leadSources.length + 1}`, ...create, updatedAt: new Date() };
        leadSources.push(created);
        return created;
      },
      update: async ({
        where,
        data,
      }: {
        where: { customerId_sourceKey: { customerId: string; sourceKey: string } };
        data: Record<string, unknown>;
      }) => {
        const existing = leadSources.find(
          (s) =>
            s.customerId === where.customerId_sourceKey.customerId &&
            s.sourceKey === where.customerId_sourceKey.sourceKey
        );
        if (!existing) throw new Error('LeadSource not found');
        Object.assign(existing, data, { updatedAt: new Date() });
        return existing;
      },
    },
    metaAdsWorkspace: {
      findUnique: async ({ where }: { where: { customerId: string } }) =>
        metaAdsWorkspaces.find((w) => w.customerId === where.customerId) ?? null,
      upsert: async ({
        where,
        update,
        create,
      }: {
        where: { customerId: string };
        update: Record<string, unknown>;
        create: Record<string, unknown>;
      }) => {
        const existing = metaAdsWorkspaces.find((w) => w.customerId === where.customerId);
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() });
          return existing;
        }
        const created = {
          id: `ma-${metaAdsWorkspaces.length + 1}`,
          adAccountId: null,
          pageName: null,
          dailySpendCap: null,
          conversionFeedback: false,
          campaignsSnapshot: null,
          ...create,
          updatedAt: new Date(),
        };
        metaAdsWorkspaces.push(created);
        return created;
      },
      update: async ({
        where,
        data,
      }: {
        where: { customerId: string };
        data: Record<string, unknown>;
      }) => {
        const existing = metaAdsWorkspaces.find((w) => w.customerId === where.customerId);
        if (!existing) throw new Error('MetaAdsWorkspace not found');
        Object.assign(existing, data, { updatedAt: new Date() });
        return existing;
      },
    },
    lead: {
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        leads.filter((l) => l.customerId === where.customerId && l.deletedAt === null),
    },
    conversation: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        const leadIds = (where.leadId as { in?: string[] } | undefined)?.in ?? [];
        return conversations.filter(
          (c) =>
            c.customerId === where.customerId &&
            leadIds.includes(String(c.leadId)) &&
            c.lastInboundAt !== null
        );
      },
    },
    appointment: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        const phones = (where.phone as { in?: string[] } | undefined)?.in ?? [];
        return appointments.filter(
          (a) =>
            a.customerId === where.customerId &&
            phones.includes(String(a.phone)) &&
            a.status !== 'Cancelled'
        );
      },
    },
  };

  return {
    prisma: mockPrisma as unknown as PrismaClient,
    state: { leadSources, metaAdsWorkspaces, leads, conversations, appointments },
  };
}

function makeToken(userId: string, customerId: string, role: string, dashboardTier: string) {
  return signAccessToken(
    {
      sub: userId,
      customerId,
      role: role as never,
      dashboardTier: dashboardTier as never,
      email: `${userId}@test.local`,
    },
    testEnv
  );
}

describe('F4 Meta Ads & Google Ads Integration', () => {
  let mockDb: ReturnType<typeof createMockPrisma>;
  let fetchCalls: Array<{ url: string; method: string; body?: string }> = [];
  let slowMetaSync = false;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method || 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : undefined;
    fetchCalls.push({ url, method, body });

    if (url.includes('/oauth/access_token')) {
      return new Response(
        JSON.stringify({ access_token: 'meta-long-lived-token', expires_in: 5184000 }),
        { status: 200 }
      );
    }
    if (url.includes('/me/adaccounts')) {
      return new Response(
        JSON.stringify({
          data: [
            { id: 'act_998877', account_id: '998877', name: 'Acme Meta Ads', currency: 'USD', account_status: 1 },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.includes('/act_998877/campaigns')) {
      if (slowMetaSync) {
        await new Promise((r) => setTimeout(r, 80));
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'meta-camp-1',
              name: 'Meta Lead Gen Q4',
              status: 'ACTIVE',
              objective: 'OUTCOME_LEADS',
              daily_budget: '5000',
              insights: {
                data: [
                  {
                    impressions: '12000',
                    clicks: '360',
                    spend: '120.50',
                    actions: [{ action_type: 'lead', value: '24' }],
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.includes('/meta-camp-1') && method === 'POST') {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url.includes('oauth2.googleapis.com/token')) {
      if (body?.includes('grant_type=refresh_token')) {
        return new Response(
          JSON.stringify({ access_token: 'google-refreshed-token', expires_in: 3600 }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          access_token: 'google-access-token',
          refresh_token: 'google-refresh-token',
          expires_in: 3600,
        }),
        { status: 200 }
      );
    }
    if (url.includes('customers:listAccessibleCustomers')) {
      return new Response(
        JSON.stringify({ resourceNames: ['customers/4819021823'] }),
        { status: 200 }
      );
    }
    if (url.includes('/googleAds:search')) {
      return new Response(
        JSON.stringify({
          results: [
            {
              campaign: {
                id: 'gads-camp-1',
                name: 'Google Search Dental',
                status: 'ENABLED',
              },
              campaignBudget: {
                resourceName: 'customers/4819021823/campaignBudgets/9001',
                amountMicros: '40000000',
              },
              metrics: {
                impressions: '8000',
                clicks: '240',
                costMicros: '95000000',
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.includes('/campaigns:mutate')) {
      return new Response(JSON.stringify({ results: [{ resourceName: 'customers/4819021823/campaigns/gads-camp-1' }] }), { status: 200 });
    }
    if (url.includes('/campaignBudgets:mutate')) {
      return new Response(
        JSON.stringify({ results: [{ resourceName: 'customers/4819021823/campaignBudgets/9001' }] }),
        { status: 200 }
      );
    }
    if (url.includes('/events') && method === 'POST') {
      return new Response(JSON.stringify({ events_received: 1, fbtrace_id: 'fbtrace-123' }), { status: 200 });
    }

    return new Response(JSON.stringify({ error: { message: `Unhandled mock URL: ${url}` } }), { status: 404 });
  };

  function buildApp() {
    const integrationsService = new IntegrationsService(() => mockDb.prisma, testEnv, mockFetch);
    return createApp({ env: testEnv, integrationsService });
  }

  beforeEach(() => {
    mockDb = createMockPrisma();
    fetchCalls = [];
    slowMetaSync = false;
  });

  it('connects Meta Ads, encrypts token, syncs campaigns + insights, and updates status/budget', async () => {
    const app = buildApp();
    const token = makeToken(ADMIN_A, CUST_A, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);

    const connectRes = await request(app)
      .post('/api/v1/meta-ads/connect-meta')
      .set('Authorization', `Bearer ${token}`)
      .send({ accessToken: 'short-user-token-123456' });

    expect(connectRes.status).toBe(200);
    expect(connectRes.body.data.connected).toBe(true);
    expect(connectRes.body.data.adAccountId).toBe('act_998877');

    // Verify encrypted token stored in LeadSource and never returned
    const storedMeta = mockDb.state.leadSources.find((s) => s.sourceKey === 'meta_ads');
    expect(storedMeta).toBeTruthy();
    const cipher = (storedMeta?.credentialsEncrypted as { encrypted: string }).encrypted;
    expect(JSON.parse(decryptSecret(cipher, testEnv)).accessToken).toBe('meta-long-lived-token');
    expect(JSON.stringify(connectRes.body)).not.toContain('meta-long-lived-token');

    // Sync campaigns
    const syncRes = await request(app)
      .post('/api/v1/meta-ads/sync')
      .set('Authorization', `Bearer ${token}`);

    expect(syncRes.status).toBe(200);
    expect(syncRes.body.data.campaigns).toHaveLength(1);
    expect(syncRes.body.data.campaigns[0]).toMatchObject({
      id: 'meta-camp-1',
      platform: 'meta',
      status: 'ACTIVE',
      dailyBudget: 50,
      spend: 120.5,
      impressions: 12000,
      clicks: 360,
    });

    // Update campaign status & budget
    const patchRes = await request(app)
      .patch('/api/v1/meta-ads/campaigns/meta-camp-1')
      .set('Authorization', `Bearer ${token}`)
      .send({ platform: 'meta', status: 'PAUSED', dailyBudget: 75 });

    expect(patchRes.status).toBe(200);
    expect(patchRes.body.data.campaigns[0].status).toBe('PAUSED');
    expect(patchRes.body.data.campaigns[0].dailyBudget).toBe(75);
  });

  it('handles Google Ads OAuth URL, callback, automatic token refresh, and campaign sync', async () => {
    const app = buildApp();
    const token = makeToken(ADMIN_A, CUST_A, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);

    const urlRes = await request(app)
      .get('/api/v1/meta-ads/google/oauth/url')
      .set('Authorization', `Bearer ${token}`);

    expect(urlRes.status).toBe(200);
    const oauthUrl = new URL(urlRes.body.data.url);
    expect(oauthUrl.searchParams.get('scope')).toContain('adwords');
    const state = oauthUrl.searchParams.get('state')!;
    expect(state).toBeTruthy();

    const cbRes = await request(app)
      .get(`/api/v1/lead-sources/google-ads/oauth/callback?code=auth-code-123&state=${encodeURIComponent(state)}`)
      .set('Accept', 'application/json');

    expect(cbRes.status).toBe(200);
    expect(cbRes.body.data.connections.google.connected).toBe(true);
    expect(cbRes.body.data.connections.google.customerAccountId).toBe('4819021823');

    // Force Google token expiry to verify refresh-token flow during sync
    const googleSource = mockDb.state.leadSources.find((s) => s.sourceKey === 'google_ads')!;
    googleSource.tokenExpiresAt = new Date(Date.now() - 60_000);

    const syncRes = await request(app)
      .post('/api/v1/meta-ads/sync')
      .set('Authorization', `Bearer ${token}`);

    expect(syncRes.status).toBe(200);
    expect(fetchCalls.some((c) => c.body?.includes('grant_type=refresh_token'))).toBe(true);
    expect(syncRes.body.data.campaigns).toHaveLength(1);
    expect(syncRes.body.data.campaigns[0]).toMatchObject({
      id: 'gads-camp-1',
      platform: 'google',
      status: 'ACTIVE',
      dailyBudget: 40,
      spend: 95,
      impressions: 8000,
      clicks: 240,
      budgetResourceName: 'customers/4819021823/campaignBudgets/9001',
    });

    // Update Google Ads campaign status + CampaignBudget amount
    const gadsPatchRes = await request(app)
      .patch('/api/v1/meta-ads/campaigns/gads-camp-1')
      .set('Authorization', `Bearer ${token}`)
      .send({ platform: 'google', status: 'PAUSED', dailyBudget: 65 });
    expect(gadsPatchRes.status).toBe(200);
    expect(gadsPatchRes.body.data.campaigns[0].status).toBe('PAUSED');
    expect(gadsPatchRes.body.data.campaigns[0].dailyBudget).toBe(65);
    const budgetCall = fetchCalls.find((c) => c.url.includes('/campaignBudgets:mutate'));
    expect(budgetCall).toBeTruthy();
    expect(budgetCall?.body).toContain('65000000');
  });

  it('supports Meta OAuth state validation and Meta Conversions API (CAPI) with deduplication', async () => {
    const app = buildApp();
    const token = makeToken(ADMIN_A, CUST_A, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);

    const metaUrlRes = await request(app)
      .get('/api/v1/meta-ads/meta/oauth/url')
      .set('Authorization', `Bearer ${token}`);
    expect(metaUrlRes.status).toBe(200);
    const metaOAuthUrl = new URL(metaUrlRes.body.data.url);
    const metaState = metaOAuthUrl.searchParams.get('state')!;
    expect(metaState).toBeTruthy();

    const metaCbRes = await request(app)
      .get(`/api/v1/lead-sources/meta-ads/oauth/callback?code=meta-code-123&state=${encodeURIComponent(metaState)}`)
      .set('Accept', 'application/json');
    expect(metaCbRes.status).toBe(200);
    expect(metaCbRes.body.data.connections.meta.connected).toBe(true);

    // Enable conversionFeedback on workspace before sending CAPI event
    const enableCapiRes = await request(app)
      .put('/api/v1/meta-ads')
      .set('Authorization', `Bearer ${token}`)
      .send({ conversionFeedback: true });
    expect(enableCapiRes.status).toBe(200);

    // Send CAPI conversion event
    const capiRes1 = await request(app)
      .post('/api/v1/meta-ads/conversions')
      .set('Authorization', `Bearer ${token}`)
      .send({
        eventName: 'Schedule',
        eventId: 'evt-booking-101',
        pixelId: 'pixel-998877',
        phone: '+919876543210',
        value: 150,
        currency: 'USD',
      });
    expect(capiRes1.status).toBe(200);
    expect(capiRes1.body.data.deduplicated).toBe(false);
    expect(capiRes1.body.data.eventsReceived).toBe(1);
    const capiCall = fetchCalls.find((c) => c.url.includes('/pixel-998877/events'));
    expect(capiCall).toBeTruthy();
    expect(capiCall?.body).not.toContain('+919876543210');

    // Duplicate eventId is deduplicated without calling Meta again
    const capiRes2 = await request(app)
      .post('/api/v1/meta-ads/conversions')
      .set('Authorization', `Bearer ${token}`)
      .send({
        eventName: 'Schedule',
        eventId: 'evt-booking-101',
        pixelId: 'pixel-998877',
        phone: '+919876543210',
      });
    expect(capiRes2.status).toBe(200);
    expect(capiRes2.body.data.deduplicated).toBe(true);
    expect(fetchCalls.filter((c) => c.url.includes('/pixel-998877/events'))).toHaveLength(1);
  });

  it('computes real CRM attribution from Lead, Conversation, and Appointment records', async () => {
    const app = buildApp();
    const token = makeToken(ADMIN_A, CUST_A, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);

    mockDb.state.leads.push(
      {
        id: 'lead-1',
        customerId: CUST_A,
        deletedAt: null,
        source: 'Meta Ads',
        phone: '+919876543210',
        phoneNormalized: '+919876543210',
        externalCampaignId: 'meta-camp-1',
        externalCampaignName: 'Meta Lead Gen Q4',
      },
      {
        id: 'lead-2',
        customerId: CUST_A,
        deletedAt: null,
        source: 'Google Ads',
        phone: '+919876543211',
        phoneNormalized: '+919876543211',
        externalCampaignId: 'gads-camp-1',
        externalCampaignName: 'Google Search Dental',
      }
    );
    mockDb.state.conversations.push({
      id: 'conv-1',
      customerId: CUST_A,
      leadId: 'lead-1',
      lastInboundAt: new Date(),
    });
    mockDb.state.appointments.push({
      id: 'apt-1',
      customerId: CUST_A,
      phone: '+919876543210',
      status: 'Scheduled',
    });

    const res = await request(app)
      .get('/api/v1/meta-ads')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.attribution).toEqual({
      totalLeads: 2,
      repliedLeads: 1,
      bookedAppointments: 1,
      conversionRate: 50,
      byCampaign: {
        'meta-camp-1': { leadsCount: 1, repliedCount: 1, bookedCount: 1 },
        'gads-camp-1': { leadsCount: 1, repliedCount: 0, bookedCount: 0 },
      },
    });
  });

  it('handles expired Meta token safely, blocks concurrent duplicate syncs, and enforces RBAC & tenant isolation', async () => {
    const app = buildApp();
    const adminAToken = makeToken(ADMIN_A, CUST_A, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);
    const adminBToken = makeToken(ADMIN_B, CUST_B, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);
    const agentAToken = makeToken(AGENT_A, CUST_A, ACTIVE_ROLES.AGENT, DASHBOARD_TIERS.AGENT);

    // RBAC: Agent cannot access Meta Ads management
    const agentRes = await request(app)
      .get('/api/v1/meta-ads')
      .set('Authorization', `Bearer ${agentAToken}`);
    expect(agentRes.status).toBe(403);

    // Expired Meta token yields structured syncErrors without crashing
    mockDb.state.leadSources.push({
      id: 'ls-expired',
      customerId: CUST_A,
      sourceKey: 'meta_ads',
      name: 'Meta Ads',
      connected: true,
      enabled: true,
      externalAccountId: 'act_998877',
      tokenExpiresAt: new Date(Date.now() - 10_000),
      credentialsEncrypted: { encrypted: encryptSecret(JSON.stringify({ accessToken: 'old' }), testEnv) },
    });

    const expiredSync = await request(app)
      .post('/api/v1/meta-ads/sync')
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(expiredSync.status).toBe(200);
    expect(expiredSync.body.data.syncErrors[0].platform).toBe('meta');
    expect(expiredSync.body.data.syncErrors[0].message).toContain('expired');

    // Tenant B cannot see Tenant A's connections
    const tenantBRes = await request(app)
      .get('/api/v1/meta-ads')
      .set('Authorization', `Bearer ${adminBToken}`);
    expect(tenantBRes.status).toBe(200);
    expect(tenantBRes.body.data.connected).toBe(false);

    // Duplicate-sync lock rejects concurrent sync for same tenant
    mockDb.state.leadSources[0].tokenExpiresAt = new Date(Date.now() + 3600_000);
    slowMetaSync = true;
    const [firstSync, secondSync] = await Promise.all([
      request(app).post('/api/v1/meta-ads/sync').set('Authorization', `Bearer ${adminAToken}`),
      request(app).post('/api/v1/meta-ads/sync').set('Authorization', `Bearer ${adminAToken}`),
    ]);
    const statuses = [firstSync.status, secondSync.status].sort();
    expect(statuses).toEqual([200, 409]);
  });
});
