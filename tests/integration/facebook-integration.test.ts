import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import { createLeadSourcesRouter, createMetaAdsRouter } from '../../src/modules/integrations/integrations.routes';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { createWebhooksRouter } from '../../src/modules/webhooks/webhooks.routes';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';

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
  META_WEBHOOK_VERIFY_TOKEN: 'verify-token-123',
});

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';
const LEAD_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const LEAD_B = 'bbbbbbbb-2222-4222-8222-222222222222';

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

function signMetaWebhook(rawBody: string): string {
  const sig = crypto
    .createHmac('sha256', testEnv.META_APP_SECRET!)
    .update(rawBody, 'utf8')
    .digest('hex');
  return `sha256=${sig}`;
}

function createFacebookMockPrisma() {
  const leadSources: Array<Record<string, any>> = [];
  const metaWorkspaces: Array<Record<string, any>> = [];
  const leads: Array<Record<string, any>> = [
    {
      id: LEAD_B,
      customerId: CUST_B,
      name: 'Foreign Lead',
      phone: '+15550999999',
      email: 'foreign@example.com',
      attributionMeta: { ctwaClid: 'foreign-ctwa' },
      deletedAt: null,
    },
  ];
  const contacts: Array<Record<string, any>> = [];
  const conversations: Array<Record<string, any>> = [];
  const messages: Array<Record<string, any>> = [];
  const receipts: Array<Record<string, any>> = [];
  const webhookEvents: Array<Record<string, any>> = [];

  const prisma: any = {
    channelAccount: {
      findMany: async ({ where }: any) =>
        leads.filter((l) => (!where?.customerId || l.customerId === where.customerId) && l.deletedAt === null),
      findFirst: async ({ where }: any) => {
        if (where?.phoneNumberId === 'phone-num-a' || where?.customerId === CUST_A) {
          return {
            id: 'chan-wa-a',
            customerId: CUST_A,
            channelType: 'WhatsApp',
            phoneNumberId: 'phone-num-a',
            wabaId: 'waba-a-123',
            status: 'connected',
          };
        }
        return null;
      },
    },
    leadSource: {
      findUnique: async ({ where }: any) => {
        const key = where?.customerId_sourceKey;
        return (
          leadSources.find((s) => s.customerId === key.customerId && s.sourceKey === key.sourceKey) ??
          null
        );
      },
      findMany: async ({ where }: any) =>
        leadSources.filter((s) => {
          if (where?.customerId && s.customerId !== where.customerId) return false;
          if (typeof where?.sourceKey === 'string' && s.sourceKey !== where.sourceKey) return false;
          if (where?.sourceKey?.in && !where.sourceKey.in.includes(s.sourceKey)) return false;
          return true;
        }),
      upsert: async ({ where, update, create }: any) => {
        const key = where.customerId_sourceKey;
        const idx = leadSources.findIndex(
          (s) => s.customerId === key.customerId && s.sourceKey === key.sourceKey
        );
        if (idx >= 0) {
          Object.assign(leadSources[idx], update);
          return leadSources[idx];
        }
        const row = { id: crypto.randomUUID(), ...create };
        leadSources.push(row);
        return row;
      },
    },
    metaAdsWorkspace: {
      findUnique: async ({ where }: any) =>
        metaWorkspaces.find((w) => w.customerId === where.customerId) ?? null,
      upsert: async ({ where, update, create }: any) => {
        const idx = metaWorkspaces.findIndex((w) => w.customerId === where.customerId);
        if (idx >= 0) {
          Object.assign(metaWorkspaces[idx], update);
          return metaWorkspaces[idx];
        }
        const row = { id: crypto.randomUUID(), conversionFeedback: true, ...create };
        metaWorkspaces.push(row);
        return row;
      },
    },
    metaWebhookEvent: {
      findUnique: async ({ where }: any) =>
        webhookEvents.find(
          (e) =>
            (where?.id && e.id === where.id) ||
            (where?.idempotencyKey && e.idempotencyKey === where.idempotencyKey)
        ) ?? null,
      create: async ({ data }: any) => {
        const row = { id: crypto.randomUUID(), ...data };
        webhookEvents.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = webhookEvents.find((e) => e.id === where.id);
        if (row) Object.assign(row, data);
        return row;
      },
    },
    inboundEventReceipt: {
      findUnique: async ({ where }: any) => {
        const k = where.customerId_externalEventId;
        return (
          receipts.find(
            (r) => r.customerId === k.customerId && r.externalEventId === k.externalEventId
          ) ?? null
        );
      },
      create: async ({ data }: any) => {
        const row = { id: crypto.randomUUID(), ...data };
        receipts.push(row);
        return row;
      },
    },
    lead: {
      findMany: async ({ where }: any) =>
        leads.filter((l) => (!where?.customerId || l.customerId === where.customerId) && l.deletedAt === null),
      findFirst: async ({ where }: any) => {
        if (where?.id) {
          return (
            leads.find(
              (l) =>
                l.id === where.id &&
                (!where.customerId || l.customerId === where.customerId) &&
                l.deletedAt === null
            ) ?? null
          );
        }
        return (
          leads.find((l) => l.customerId === where?.customerId && l.deletedAt === null) ?? null
        );
      },
      create: async ({ data }: any) => {
        const row = { id: LEAD_A, deletedAt: null, ...data };
        leads.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = leads.find((l) => l.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    contact: {
      findFirst: async ({ where }: any) =>
        contacts.find((c) => c.customerId === where.customerId && c.deletedAt === null) ?? null,
      create: async ({ data }: any) => {
        const row = { id: crypto.randomUUID(), deletedAt: null, ...data };
        contacts.push(row);
        return row;
      },
    },
    conversation: {
      upsert: async ({ where, update, create }: any) => {
        const k = where.customerId_channel_externalContactId;
        const idx = conversations.findIndex(
          (c) =>
            c.customerId === k.customerId &&
            c.channel === k.channel &&
            c.externalContactId === k.externalContactId
        );
        if (idx >= 0) {
          Object.assign(conversations[idx], update);
          return conversations[idx];
        }
        const row = { id: crypto.randomUUID(), leadId: null, aiPaused: false, optedOut: false, ...create };
        conversations.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = conversations.find((c) => c.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    message: {
      findUnique: async ({ where }: any) =>
        messages.find((m) => m.externalMessageId === where.externalMessageId) ?? null,
      create: async ({ data }: any) => {
        const row = { id: crypto.randomUUID(), ...data };
        messages.push(row);
        return row;
      },
    },
    $transaction: async <T>(fn: (tx: typeof prisma) => Promise<T>) => fn(prisma),
  };

  return {
    prisma: prisma as unknown as PrismaClient,
    leadSources,
    metaWorkspaces,
    leads,
    conversations,
    receipts,
    webhookEvents,
  };
}

describe('Facebook Page OAuth, Meta Ads OAuth, Lead Ads Webhook, CTWA Attribution & CAPI', () => {
  it('supports Facebook Page OAuth URL, permission validation, Page connect preserving Ad Account, and read-only Ad Account OAuth', async () => {
    const db = createFacebookMockPrisma();
    let tokenValid = true;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      if (url.includes('/oauth/access_token')) {
        return json({ access_token: 'long-user-tok', expires_in: 5184000 });
      }
      if (url.includes('/me/permissions')) {
        return json({
          data: [
            { permission: 'pages_show_list', status: 'granted' },
            { permission: 'leads_retrieval', status: 'granted' },
            { permission: 'ads_read', status: 'granted' },
          ],
        });
      }
      if (url.includes('/debug_token')) {
        return json({
          data: {
            is_valid: tokenValid,
            expires_at: Math.floor(Date.now() / 1000) + 5184000,
            scopes: ['pages_show_list', 'leads_retrieval'],
          },
        });
      }
      if (url.includes('/me/accounts')) {
        return json({
          data: [
            {
              id: 'page-101',
              name: 'Acme Official Page',
              access_token: 'page-tok-101',
              tasks: ['MANAGE', 'ADVERTISE'],
              instagram_business_account: { id: 'ig-101', username: 'acme_ig' },
            },
          ],
        });
      }
      if (url.includes('/subscribed_apps')) {
        return json({ success: true });
      }
      if (url.includes('/leadgen_forms')) {
        return json({ data: [{ id: 'form-1', name: 'Spring Lead Form', status: 'ACTIVE' }] });
      }
      if (url.includes('/me/adaccounts')) {
        return json({
          data: [
            {
              id: 'act_999',
              account_id: '999',
              name: 'Acme Ad Account',
              currency: 'INR',
              account_status: 1,
            },
          ],
        });
      }
      return json({});
    };

    const integrationsService = new IntegrationsService(() => db.prisma, testEnv, mockFetch);
    const app = express();
    app.use(express.json());
    app.use('/api/v1/lead-sources', createLeadSourcesRouter({ env: testEnv, integrationsService }));
    app.use('/api/v1/meta-ads', createMetaAdsRouter({ env: testEnv, integrationsService }));
    app.use(createErrorHandler(pino({ level: 'silent' }), 'test'));

    const adminToken = makeAdminToken(CUST_A);

    // 1. Facebook Page OAuth URL
    const pageUrlRes = await request(app)
      .get('/api/v1/lead-sources/meta_ads/oauth/url')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(pageUrlRes.status).toBe(200);
    expect(pageUrlRes.body.data.url).toContain('pages_show_list');
    expect(pageUrlRes.body.data.url).toContain('leads_retrieval');

    // 2. Meta Ads OAuth URL uses read-only ads_read scope
    const adsUrlRes = await request(app)
      .get('/api/v1/meta-ads/meta/oauth/url')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adsUrlRes.status).toBe(200);
    expect(adsUrlRes.body.data.url).toContain('ads_read');
    expect(adsUrlRes.body.data.url).not.toContain('ads_management');

    // 3. Invalid/expired token rejected by discoverMetaPages
    tokenValid = false;
    const badDiscover = await request(app)
      .post('/api/v1/lead-sources/meta_ads/oauth-pages')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ code: 'oauth-code-1' });
    expect(badDiscover.status).toBe(401);

    // 4. Valid discover & connect Page -> records WABA association & tokenExpiresAt
    tokenValid = true;
    const discoverRes = await request(app)
      .post('/api/v1/lead-sources/meta_ads/oauth-pages')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ code: 'oauth-code-1' });
    expect(discoverRes.status).toBe(200);
    expect(discoverRes.body.data.missingPermissions).toEqual([]);
    expect(discoverRes.body.data.pages[0].id).toBe('page-101');

    const connectPageRes = await request(app)
      .post('/api/v1/lead-sources/meta_ads/connect-page')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ userAccessToken: 'long-user-tok', pageId: 'page-101' });
    expect(connectPageRes.status).toBe(200);
    expect(db.leadSources[0].metadata.wabaId).toBe('waba-a-123');
    expect(db.leadSources[0].tokenExpiresAt).toBeInstanceOf(Date);

    // 5. Connect Meta Ad Account preserves Page metadata & sets marketingAccessToken
    const connectAdsRes = await request(app)
      .post('/api/v1/meta-ads/connect-meta')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ code: 'ads-oauth-code', pixelId: 'pixel-777' });
    expect(connectAdsRes.status).toBe(200);
    expect(db.leadSources[0].metadata.pageId).toBe('page-101');
    expect(db.leadSources[0].metadata.adAccountId).toBe('act_999');
    expect(db.leadSources[0].metadata.pixelId).toBe('pixel-777');
  });

  it('verifies Lead Ads webhook signatures, captures CTWA referral attribution, and sends deduplicated CAPI events with retry', async () => {
    const db = createFacebookMockPrisma();
    let capiAttempts = 0;
    const capiFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/events')) {
        capiAttempts += 1;
        if (capiAttempts === 1) {
          return new Response(
            JSON.stringify({ error: { message: 'Temporary Meta outage', code: 2 } }),
            { status: 503, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({ events_received: 1, fbtrace_id: 'fbtrace-ok-1' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const webhooksService = new WebhooksService(() => db.prisma, testEnv);
    const leadGenCalls: Array<Record<string, unknown>> = [];
    webhooksService.setMetaLeadGenHandler(async (p) => {
      leadGenCalls.push(p);
    });

    const integrationsService = new IntegrationsService(() => db.prisma, testEnv, capiFetch);

    const app = express();
    app.use(
      express.json({
        verify: (req: any, _res, buf) => {
          req.rawBody = buf;
        },
      })
    );
    app.use('/api/v1/webhooks', createWebhooksRouter({ env: testEnv, webhooksService }));
    app.use('/api/v1/meta-ads', createMetaAdsRouter({ env: testEnv, integrationsService }));
    app.use(createErrorHandler(pino({ level: 'silent' }), 'test'));

    // 1. Rejects invalid Meta webhook signature
    const badSigRes = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('X-Hub-Signature-256', 'sha256=deadbeef')
      .send({ object: 'page', entry: [] });
    expect(badSigRes.status).toBe(401);

    // 2. Valid Lead Ads webhook triggers onMetaLeadGen
    const leadgenBody = JSON.stringify({
      object: 'page',
      entry: [
        {
          id: 'page-101',
          changes: [
            {
              field: 'leadgen',
              value: { leadgen_id: 'lg-555', form_id: 'form-1', ad_id: 'ad-22', page_id: 'page-101' },
            },
          ],
        },
      ],
    });
    const lgRes = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signMetaWebhook(leadgenBody))
      .send(leadgenBody);
    expect(lgRes.status).toBe(200);
    if (leadGenCalls.length === 0 && db.webhookEvents.length > 0) {
      await webhooksService.processPersistedWebhookEvent(db.webhookEvents[db.webhookEvents.length - 1]!.id);
    }
    expect(leadGenCalls).toHaveLength(1);
    expect(leadGenCalls[0]).toMatchObject({ leadgenId: 'lg-555', pageId: 'page-101' });

    // 3. Inbound WhatsApp message with CTWA referral creates Click-to-WhatsApp Lead & links conversation
    const ctwaBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-a-123',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'phone-num-a' },
                contacts: [{ wa_id: '15550123456', profile: { name: 'Rohan AdClick' } }],
                messages: [
                  {
                    id: 'wamid.ctwa.1',
                    from: '15550123456',
                    timestamp: '1735000000',
                    type: 'text',
                    text: { body: 'Hi, saw your ad!' },
                    referral: {
                      source_url: 'https://fb.me/ad123',
                      source_id: 'ad-900',
                      source_type: 'ad',
                      headline: '50% Off Launch',
                      ctwa_clid: 'ctwa-clid-xyz',
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const ctwaRes = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signMetaWebhook(ctwaBody))
      .send(ctwaBody);
    expect(ctwaRes.status).toBe(200);
    if (db.conversations.length === 0 && db.webhookEvents.length > 1) {
      await webhooksService.processPersistedWebhookEvent(db.webhookEvents[db.webhookEvents.length - 1]!.id);
    }

    const ctwaLead = db.leads.find((l) => l.customerId === CUST_A);
    expect(ctwaLead).toBeDefined();
    expect(ctwaLead?.source).toBe('Click-to-WhatsApp');
    expect(ctwaLead?.externalAdId).toBe('ad-900');
    expect(ctwaLead?.attributionMeta?.latestMeta).toMatchObject({
      ctwaClid: 'ctwa-clid-xyz',
      externalAdId: 'ad-900',
    });
    expect(db.conversations[0].leadId).toBe(ctwaLead?.id);

    // 4. Meta CAPI using leadId: retries transient 503, succeeds, and deduplicates repeat calls
    const { encryptSecret } = await import('../../src/common/utils/crypto');
    db.leadSources.push({
      id: 'ls-meta-a',
      customerId: CUST_A,
      sourceKey: 'meta_ads',
      name: 'Meta Ads',
      connected: true,
      enabled: true,
      tokenExpiresAt: new Date(Date.now() + 3600_000),
      credentialsEncrypted: {
        encrypted: encryptSecret(JSON.stringify({ marketingAccessToken: 'capi-tok-1' }), testEnv),
      },
      metadata: { pixelId: 'pixel-777' },
    });

    const adminTokenA = makeAdminToken(CUST_A);

    // Cross-tenant leadId rejected with 404
    const crossCapi = await request(app)
      .post('/api/v1/meta-ads/conversions')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ eventName: 'Lead', eventId: 'evt-cross-1', leadId: LEAD_B });
    expect(crossCapi.status).toBe(404);

    // Valid CAPI send retries transient 503 and succeeds
    const capi1 = await request(app)
      .post('/api/v1/meta-ads/conversions')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ eventName: 'Lead', eventId: 'evt-ctwa-1', leadId: ctwaLead!.id, value: 499, currency: 'INR' });
    expect(capi1.status).toBe(200);
    expect(capi1.body.data).toMatchObject({
      deduplicated: false,
      eventId: 'evt-ctwa-1',
      eventsReceived: 1,
      fbtraceId: 'fbtrace-ok-1',
    });
    expect(capiAttempts).toBe(2);

    // Duplicate CAPI eventId is deduplicated via InboundEventReceipt
    const capiDup = await request(app)
      .post('/api/v1/meta-ads/conversions')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ eventName: 'Lead', eventId: 'evt-ctwa-1', leadId: ctwaLead!.id });
    expect(capiDup.status).toBe(200);
    expect(capiDup.body.data.deduplicated).toBe(true);
    expect(capiAttempts).toBe(2);

    // Expired token fails with 401
    db.leadSources[0].tokenExpiresAt = new Date(Date.now() - 1000);
    const expiredCapi = await request(app)
      .post('/api/v1/meta-ads/conversions')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ eventName: 'Lead', eventId: 'evt-expired-1', leadId: ctwaLead!.id });
    expect(expiredCapi.status).toBe(401);
  });
});
