import type { PrismaClient } from '@prisma/client';
import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { encryptSecret } from '../../src/common/utils/crypto';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import { createMetaAdsRouter } from '../../src/modules/integrations/integrations.routes';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  META_APP_ID: '1234567890',
  META_APP_SECRET: 'meta-app-secret-for-tests-123456',
  META_OAUTH_REDIRECT_URI: 'https://crm.example.com/api/v1/lead-sources/meta-ads/oauth/callback',
});

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';

function makeAdminToken(customerId: string) {
  return signAccessToken(
    {
      sub: '00000000-0000-4000-8000-000000000099',
      email: 'admin@example.com',
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
      customerId,
    },
    testEnv
  );
}

describe('Meta Ads Analytics, Insights Pagination, Retries & Tenant Uniqueness', () => {
  it('syncs paginated Meta campaign insights, handles 429 retry, computes CRM replies/bookings and zero-lead CPL safely', async () => {
    const encryptedCreds = encryptSecret(
      JSON.stringify({
        pageId: 'page_111',
        pageAccessToken: 'page-token-should-not-override-marketing',
        accessToken: 'page-token-should-not-override-marketing',
        marketingAccessToken: 'marketing-token-valid',
      }),
      testEnv
    );

    const leadSources = new Map<string, Record<string, unknown>>([
      [
        `${CUST_A}:meta_ads`,
        {
          id: 'ls-a',
          customerId: CUST_A,
          sourceKey: 'meta_ads',
          name: 'Meta Ads',
          connected: true,
          enabled: true,
          externalAccountId: 'page_111',
          tokenExpiresAt: new Date(Date.now() + 3600_000),
          lastSyncAt: null,
          lastTestStatus: 'Connected',
          credentialsEncrypted: { encrypted: encryptedCreds },
          metadata: { pageId: 'page_111', adAccountId: 'act_999' },
        },
      ],
    ]);
    const workspaces = new Map<string, Record<string, unknown>>([
      [
        CUST_A,
        {
          id: 'ws-a',
          customerId: CUST_A,
          connected: true,
          adAccountId: 'act_999',
          pageName: 'Acme Ad Account',
          dailySpendCap: null,
          conversionFeedback: false,
          campaignsSnapshot: [],
        },
      ],
    ]);

    const leadsData = [
      {
        id: 'lead-1',
        customerId: CUST_A,
        source: 'Meta Ads',
        phone: '+919999000001',
        phoneNormalized: '919999000001',
        externalCampaignId: 'camp_1',
        externalCampaignName: 'Spring Leads',
        createdAt: new Date('2026-02-10T10:00:00.000Z'),
        deletedAt: null,
      },
      {
        id: 'lead-2',
        customerId: CUST_A,
        source: 'Meta Ads',
        phone: '+919999000002',
        phoneNormalized: '919999000002',
        externalCampaignId: 'camp_1',
        externalCampaignName: 'Spring Leads',
        createdAt: new Date('2026-02-12T10:00:00.000Z'),
        deletedAt: null,
      },
      {
        id: 'lead-b-other-tenant',
        customerId: CUST_B,
        source: 'Meta Ads',
        phone: '+919999000099',
        phoneNormalized: '919999000099',
        externalCampaignId: 'camp_1',
        externalCampaignName: 'Other Tenant',
        createdAt: new Date('2026-02-12T10:00:00.000Z'),
        deletedAt: null,
      },
    ];

    const prismaMock = {
      metaAdsWorkspace: {
        findUnique: async ({ where }: { where: { customerId: string } }) =>
          workspaces.get(where.customerId) ?? null,
        findFirst: async () => null,
        upsert: async ({
          where,
          update,
          create,
        }: {
          where: { customerId: string };
          update: Record<string, unknown>;
          create: Record<string, unknown>;
        }) => {
          const existing = workspaces.get(where.customerId);
          const next = existing ? { ...existing, ...update } : { ...create };
          workspaces.set(where.customerId, next);
          return next;
        },
      },
      leadSource: {
        findMany: async ({ where }: { where: { customerId: string } }) =>
          Array.from(leadSources.values()).filter((s) => s.customerId === where.customerId),
        findUnique: async ({
          where,
        }: {
          where: { customerId_sourceKey: { customerId: string; sourceKey: string } };
        }) =>
          leadSources.get(`${where.customerId_sourceKey.customerId}:${where.customerId_sourceKey.sourceKey}`) ??
          null,
        findFirst: async () => null,
        update: async ({
          where,
          data,
        }: {
          where: { customerId_sourceKey: { customerId: string; sourceKey: string } };
          data: Record<string, unknown>;
        }) => {
          const key = `${where.customerId_sourceKey.customerId}:${where.customerId_sourceKey.sourceKey}`;
          const prev = leadSources.get(key) ?? {};
          const next = { ...prev, ...data };
          leadSources.set(key, next);
          return next;
        },
      },
      lead: {
        findMany: async ({
          where,
        }: {
          where: {
            customerId: string;
            externalCampaignId?: string;
            createdAt?: { gte?: Date; lte?: Date };
          };
        }) =>
          leadsData.filter((l) => {
            if (l.customerId !== where.customerId) return false;
            if (where.externalCampaignId && l.externalCampaignId !== where.externalCampaignId) {
              return false;
            }
            if (where.createdAt?.gte && l.createdAt < where.createdAt.gte) return false;
            if (where.createdAt?.lte && l.createdAt > where.createdAt.lte) return false;
            return true;
          }),
      },
      conversation: {
        findMany: async ({ where }: { where: { customerId: string; leadId: { in: string[] } } }) =>
          where.customerId === CUST_A && where.leadId.in.includes('lead-1')
            ? [{ leadId: 'lead-1' }]
            : [],
      },
      appointment: {
        findMany: async ({ where }: { where: { customerId: string; phone: { in: string[] } } }) =>
          where.customerId === CUST_A && where.phone.in.includes('919999000001')
            ? [{ phone: '919999000001' }]
            : [],
      },
    } as unknown as PrismaClient;

    let campaignPageCalls = 0;
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      // Must use marketingAccessToken, not pageAccessToken
      expect(auth).toBe('Bearer marketing-token-valid');

      if (url.includes('/act_999/campaigns')) {
        campaignPageCalls += 1;
        if (campaignPageCalls === 1) {
          // Simulate transient 429 rate limit on first attempt
          return new Response(JSON.stringify({ error: { message: 'Rate limit', code: 4 } }), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'retry-after': '1' },
          });
        }
        if (campaignPageCalls === 2) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 'camp_1',
                  name: 'Spring Leads',
                  status: 'ACTIVE',
                  effective_status: 'ACTIVE',
                  daily_budget: '5000',
                  insights: {
                    data: [
                      {
                        spend: '100.00',
                        impressions: '2000',
                        clicks: '100',
                        actions: [{ action_type: 'lead', value: '4' }],
                        date_start: '2026-02-01',
                        date_stop: '2026-02-28',
                      },
                    ],
                  },
                },
              ],
              paging: { next: 'https://graph.facebook.com/v21.0/act_999/campaigns?after=cursor2' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'camp_zero_leads',
                name: 'Brand Awareness',
                status: 'PAUSED',
                effective_status: 'PAUSED',
                insights: {
                  data: [{ spend: '50.00', impressions: '1000', clicks: '20', actions: [] }],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/act_999/insights')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                campaign_id: 'camp_1',
                campaign_name: 'Spring Leads',
                spend: '40.00',
                impressions: '800',
                clicks: '40',
                actions: [{ action_type: 'onsite_conversion.lead_grouped', value: '2' }],
                date_start: '2026-02-09',
                date_stop: '2026-02-15',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const integrationsService = new IntegrationsService(() => prismaMock, testEnv, fetchMock);
    const app = express();
    app.use(express.json());
    app.use('/api/v1/meta-ads', createMetaAdsRouter({ env: testEnv, integrationsService }));
    app.use(createErrorHandler(pino({ level: 'silent' })));

    const tokenA = makeAdminToken(CUST_A);
    const syncRes = await request(app)
      .post('/api/v1/meta-ads/sync')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ startDate: '2026-02-01', endDate: '2026-02-28' });

    expect(syncRes.status).toBe(200);
    expect(syncRes.body.data.syncErrors).toEqual([]);
    expect(syncRes.body.data.campaigns).toHaveLength(2);
    const zeroCamp = syncRes.body.data.campaigns.find(
      (c: { id: string }) => c.id === 'camp_zero_leads'
    );
    expect(zeroCamp.cpl).toBe(0);

    // Date-range + live insights refresh + campaign filter
    const analyticsRes = await request(app)
      .get('/api/v1/meta-ads/analytics?startDate=2026-02-09&endDate=2026-02-15&campaignId=camp_1&refresh=true')
      .set('Authorization', `Bearer ${tokenA}`);

    expect(analyticsRes.status).toBe(200);
    expect(analyticsRes.body.data.sources).toEqual({
      metaInsights: 'Meta Marketing API',
      crmMetrics: 'CRM Database (PostgreSQL)',
    });
    expect(analyticsRes.body.data.summary).toMatchObject({
      totalSpend: 40,
      totalImpressions: 800,
      totalClicks: 40,
      metaLeads: 2,
      crmLeads: 2,
      totalLeads: 2,
      cpl: 20,
      replies: 1,
      bookings: 1,
      conversionRate: 50,
    });

    // Cross-tenant isolation: Tenant B sees empty analytics
    const tokenB = makeAdminToken(CUST_B);
    const tenantBRes = await request(app)
      .get('/api/v1/meta-ads/analytics')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(tenantBRes.status).toBe(200);
    expect(tenantBRes.body.data.campaigns).toEqual([]);
    expect(tenantBRes.body.data.summary.totalSpend).toBe(0);
    expect(tenantBRes.body.data.summary.replies).toBe(0);
    expect(tenantBRes.body.data.summary.bookings).toBe(0);
  });

  it('does not retry expired Meta token (code 190) and rejects duplicate Ad Account across workspaces', async () => {
    const encryptedCreds = encryptSecret(JSON.stringify({ marketingAccessToken: 'expired-tok' }), testEnv);
    const leadSources = new Map<string, Record<string, unknown>>([
      [
        `${CUST_A}:meta_ads`,
        {
          id: 'ls-a',
          customerId: CUST_A,
          sourceKey: 'meta_ads',
          connected: true,
          externalAccountId: 'act_shared',
          tokenExpiresAt: new Date(Date.now() + 3600_000),
          credentialsEncrypted: { encrypted: encryptedCreds },
          metadata: { adAccountId: 'act_shared' },
        },
      ],
    ]);
    const workspaces = new Map<string, Record<string, unknown>>([
      [
        CUST_A,
        {
          id: 'ws-a',
          customerId: CUST_A,
          connected: true,
          adAccountId: 'act_shared',
          campaignsSnapshot: [],
        },
      ],
    ]);

    const prismaMock = {
      metaAdsWorkspace: {
        findUnique: async ({ where }: { where: { customerId: string } }) =>
          workspaces.get(where.customerId) ?? null,
        findFirst: async ({
          where,
        }: {
          where: { adAccountId: string; connected: boolean; customerId: { not: string } };
        }) => {
          for (const ws of workspaces.values()) {
            if (
              ws.adAccountId === where.adAccountId &&
              ws.connected === where.connected &&
              ws.customerId !== where.customerId.not
            ) {
              return { customerId: ws.customerId };
            }
          }
          return null;
        },
        upsert: async ({
          where,
          update,
          create,
        }: {
          where: { customerId: string };
          update: Record<string, unknown>;
          create: Record<string, unknown>;
        }) => {
          const existing = workspaces.get(where.customerId);
          const next = existing ? { ...existing, ...update } : { ...create };
          workspaces.set(where.customerId, next);
          return next;
        },
      },
      leadSource: {
        findMany: async ({ where }: { where: { customerId: string } }) =>
          Array.from(leadSources.values()).filter((s) => s.customerId === where.customerId),
        findUnique: async () => null,
        update: async ({
          where,
          data,
        }: {
          where: { customerId_sourceKey: { customerId: string; sourceKey: string } };
          data: Record<string, unknown>;
        }) => {
          const key = `${where.customerId_sourceKey.customerId}:${where.customerId_sourceKey.sourceKey}`;
          const next = { ...(leadSources.get(key) ?? {}), ...data };
          leadSources.set(key, next);
          return next;
        },
      },
      lead: { findMany: async () => [] },
    } as unknown as PrismaClient;

    let metaAttempts = 0;
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/me/adaccounts')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'act_shared', account_id: 'shared', name: 'Shared' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      metaAttempts += 1;
      return new Response(
        JSON.stringify({ error: { message: 'Session has expired', code: 190 } }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const integrationsService = new IntegrationsService(() => prismaMock, testEnv, fetchMock);
    const app = express();
    app.use(express.json());
    app.use('/api/v1/meta-ads', createMetaAdsRouter({ env: testEnv, integrationsService }));
    app.use(createErrorHandler(pino({ level: 'silent' })));

    const syncRes = await request(app)
      .post('/api/v1/meta-ads/sync')
      .set('Authorization', `Bearer ${makeAdminToken(CUST_A)}`)
      .send({});

    expect(syncRes.status).toBe(200);
    expect(metaAttempts).toBe(1);
    expect(syncRes.body.data.syncErrors).toHaveLength(1);
    expect(syncRes.body.data.connections.meta.status).toBe('Token Expired');

    // Tenant B trying to connect the same adAccountId must fail with 409 Conflict
    const connectBRes = await request(app)
      .post('/api/v1/meta-ads/connect-meta')
      .set('Authorization', `Bearer ${makeAdminToken(CUST_B)}`)
      .send({ accessToken: 'valid-token-for-tenant-b', adAccountId: 'act_shared' });

    expect(connectBRes.status).toBe(409);
  });
});
