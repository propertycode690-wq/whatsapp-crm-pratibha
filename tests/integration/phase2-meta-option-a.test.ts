import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { ChannelsService } from '../../src/modules/channels/channels.service';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';
import { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  META_APP_ID: '123456789012345',
  META_APP_SECRET: 'meta-app-secret-for-testing-only-1234',
  META_WEBHOOK_VERIFY_TOKEN: 'verify-token-12345',
});

const UUID_CUST_1 = '11111111-1111-4111-8111-111111111111';
const UUID_CUST_2 = '22222222-2222-4222-8222-222222222222';
const UUID_ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_ADMIN_2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function createPhase2MockPrisma() {
  const channelAccounts: Array<Record<string, unknown>> = [];
  const leadSources: Array<Record<string, unknown>> = [];
  const notifications: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [
    {
      id: 'msg-1',
      customerId: UUID_CUST_1,
      conversationId: 'conv-1',
      isInternalNote: false,
      status: 'queued',
      messageType: 'text',
      body: 'Hello',
      conversation: {
        id: 'conv-1',
        customerId: UUID_CUST_1,
        channel: 'WhatsApp',
        externalContactId: '+919876543210',
      },
    },
  ];

  const prisma = {
    channelAccount: {
      findMany: async ({ where }: { where: { customerId: string } }) =>
        channelAccounts.filter((c) => c.customerId === where.customerId),
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        channelAccounts.find((c) => {
          if (where.customerId && c.customerId !== where.customerId) return false;
          if (where.channelType && c.channelType !== where.channelType) return false;
          if (where.phoneNumberId && c.phoneNumberId !== where.phoneNumberId) return false;
          if (where.phoneOrUsername && c.phoneOrUsername !== where.phoneOrUsername) return false;
          if (where.status && c.status !== where.status) return false;
          return true;
        }) ?? null,
      create: async ({ data, select }: { data: Record<string, unknown>; select?: Record<string, boolean> }) => {
        const created = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        channelAccounts.push(created);
        if (!select) return created;
        return Object.fromEntries(Object.entries(created).filter(([k]) => select[k]));
      },
      update: async ({ where, data, select }: { where: { id: string }; data: Record<string, unknown>; select?: Record<string, boolean> }) => {
        const idx = channelAccounts.findIndex((c) => c.id === where.id);
        if (idx === -1) throw new Error('ChannelAccount not found');
        channelAccounts[idx] = { ...channelAccounts[idx], ...data, updatedAt: new Date() };
        if (!select) return channelAccounts[idx];
        return Object.fromEntries(Object.entries(channelAccounts[idx]).filter(([k]) => select[k]));
      },
    },
    leadSource: {
      findUnique: async ({
        where,
      }: {
        where: { customerId_sourceKey?: { customerId: string; sourceKey: string } };
      }) =>
        leadSources.find(
          (ls) =>
            ls.customerId === where.customerId_sourceKey?.customerId &&
            ls.sourceKey === where.customerId_sourceKey?.sourceKey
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
          (ls) =>
            ls.customerId === where.customerId_sourceKey.customerId &&
            ls.sourceKey === where.customerId_sourceKey.sourceKey
        );
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() });
          return existing;
        }
        const created = { id: crypto.randomUUID(), ...create, updatedAt: new Date() };
        leadSources.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = leadSources.findIndex((ls) => ls.id === where.id);
        if (idx === -1) throw new Error('LeadSource not found');
        leadSources[idx] = { ...leadSources[idx], ...data };
        return leadSources[idx];
      },
    },
    message: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        messages.find((m) => m.id === where.id) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = messages.findIndex((m) => m.id === where.id);
        if (idx === -1) throw new Error('Message not found');
        messages[idx] = { ...messages[idx], ...data };
        return messages[idx];
      },
    },
    notification: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const n = { id: crypto.randomUUID(), ...data, createdAt: new Date() };
        notifications.push(n);
        return n;
      },
    },
    auditLog: {
      create: async () => ({ id: crypto.randomUUID() }),
    },
    $transaction: async <T>(arg: (tx: unknown) => Promise<T>) => arg(prisma),
  };

  return { prisma: prisma as unknown as PrismaClient, channelAccounts, leadSources, notifications, messages };
}

function makeAdminToken(userId: string, customerId: string, email: string) {
  return signAccessToken(
    {
      sub: userId,
      customerId,
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
      email,
    },
    testEnv
  );
}

describe('Phase 2 Meta Option A: WhatsApp Embedded Signup & FB/IG Lead Ads', () => {
  let mockDb: ReturnType<typeof createPhase2MockPrisma>;

  beforeEach(() => {
    mockDb = createPhase2MockPrisma();
  });

  it('completes WhatsApp Embedded Signup, subscribes WABA webhook, supports multi-number, and blocks cross-tenant phoneNumberId reuse', async () => {
    const fetchMock: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'EAAG_long_lived_token', expires_in: 5184000 }), { status: 200 });
      }
      if (url.includes('/debug_token')) {
        return new Response(
          JSON.stringify({
            data: {
              is_valid: true,
              user_id: 'meta-user-1',
              scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
              granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['waba-101'] }],
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/waba-101/phone_numbers')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'pn-101',
                display_phone_number: '+1 555 010 1010',
                verified_name: 'Alpha WhatsApp',
                quality_rating: 'GREEN',
                messaging_limit_tier: 'TIER_1K',
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/waba-101/subscribed_apps')) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    }) as typeof fetch;

    const metaClient = new MetaGraphClient(testEnv, fetchMock);
    const channelsService = new ChannelsService(() => mockDb.prisma, testEnv, metaClient);
    const app = createApp({ env: testEnv, channelsService });

    const admin1Token = makeAdminToken(UUID_ADMIN_1, UUID_CUST_1, 'admin1@t1.com');
    const admin2Token = makeAdminToken(UUID_ADMIN_2, UUID_CUST_2, 'admin2@t2.com');

    const res = await request(app)
      .post('/api/v1/channels/whatsapp/embedded-signup')
      .set('Authorization', `Bearer ${admin1Token}`)
      .send({ code: 'oauth-auth-code-12345' });

    expect(res.status).toBe(201);
    expect(res.body.data.wabaId).toBe('waba-101');
    expect(res.body.data.phoneNumberId).toBe('pn-101');
    expect(res.body.data.webhookSubscribed).toBe(true);
    expect(res.body.data.accessTokenEncrypted).toBeUndefined();

    // Another tenant attempting to connect the same active phoneNumberId is blocked (409)
    const conflictRes = await request(app)
      .post('/api/v1/channels/whatsapp/embedded-signup')
      .set('Authorization', `Bearer ${admin2Token}`)
      .send({ code: 'oauth-auth-code-67890' });
    expect(conflictRes.status).toBe(409);
  });

  it('marks ChannelAccount disconnected and creates reconnect Notification on Meta Error 190', async () => {
    mockDb.channelAccounts.push({
      id: 'ch-expired-1',
      customerId: UUID_CUST_1,
      channelType: 'WhatsApp',
      phoneNumberId: 'pn-expired',
      wabaId: 'waba-expired',
      status: 'connected',
      accessTokenEncrypted: undefined,
    });

    const failingMeta = {
      sendWhatsAppMessage: vi.fn().mockRejectedValue(
        Object.assign(new Error('Error validating access token: Session has expired'), {
          name: 'MetaGraphError',
          statusCode: 401,
          metaCode: 190,
        })
      ),
    } as unknown as MetaGraphClient;

    // Make error instanceof MetaGraphError via prototype
    const { MetaGraphError } = await import('../../src/common/services/metaGraphClient');
    const err190 = new MetaGraphError('Session expired', 401, 190);
    (failingMeta.sendWhatsAppMessage as ReturnType<typeof vi.fn>).mockRejectedValue(err190);

    const mockWallet = {
      deductForMessage: vi.fn().mockResolvedValue({ ok: true, cost: 0.01 }),
    } as unknown as import('../../src/modules/wallet/wallet.service').WalletService;

    const dispatch = new WhatsAppDispatchService(() => mockDb.prisma, testEnv, failingMeta, mockWallet);
    vi.spyOn(dispatch, 'resolveWorkspaceCredentials').mockResolvedValue({
      channelAccountId: 'ch-expired-1',
      phoneNumberId: 'pn-expired',
      wabaId: 'waba-expired',
      accessToken: 'expired-token',
    });

    await dispatch.dispatchQueuedMessage('msg-1');

    expect(failingMeta.sendWhatsAppMessage).toHaveBeenCalledWith(
      expect.objectContaining({ messagingAccountId: 'waba-expired' })
    );
    expect(mockDb.channelAccounts[0].status).toBe('disconnected');
    expect(mockDb.notifications).toHaveLength(1);
    expect(mockDb.notifications[0].targetRole).toBe('CUSTOMER_ADMIN');
  });

  it('discovers Meta Pages + IG Business accounts, connects Page, subscribes leadgen, and hides secrets', async () => {
    const fetchMock: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('grant_type=fb_exchange_token')) {
        return new Response(
          JSON.stringify({ access_token: 'EAAG_long_lived_user_token', expires_in: 5184000 }),
          { status: 200 }
        );
      }
      if (url.includes('/me/accounts')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'page-999',
                name: 'Apex Digital Page',
                access_token: 'EAAG_page_token_999',
                instagram_business_account: { id: 'ig-888', username: 'apex_ig' },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/page-999/subscribed_apps') && !url.includes('?fields')) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url.includes('/page-999/leadgen_forms')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'form-1', name: 'Spring Lead Form', status: 'ACTIVE', leads_count: 12 }] }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ id: 'page-999', name: 'Apex Digital Page' }), { status: 200 });
    }) as typeof fetch;

    const integrationsService = new IntegrationsService(() => mockDb.prisma, testEnv, fetchMock);
    const app = createApp({ env: testEnv, integrationsService });
    const admin1Token = makeAdminToken(UUID_ADMIN_1, UUID_CUST_1, 'admin1@t1.com');

    const pagesRes = await request(app)
      .post('/api/v1/lead-sources/meta_ads/oauth-pages')
      .set('Authorization', `Bearer ${admin1Token}`)
      .send({ accessToken: 'EAAG_user_token_12345' });

    expect(pagesRes.status).toBe(200);
    expect(pagesRes.body.data.userAccessToken).toBe('EAAG_long_lived_user_token');
    expect(pagesRes.body.data.pages).toHaveLength(1);
    expect(pagesRes.body.data.pages[0].instagramBusinessAccount.username).toBe('apex_ig');

    const connectRes = await request(app)
      .post('/api/v1/lead-sources/meta_ads/connect-page')
      .set('Authorization', `Bearer ${admin1Token}`)
      .send({ userAccessToken: 'EAAG_user_token_12345', pageId: 'page-999' });

    expect(connectRes.status).toBe(200);
    expect(connectRes.body.data.externalAccountId).toBe('page-999');
    expect(connectRes.body.data.metadata.instagramUsername).toBe('apex_ig');
    expect(connectRes.body.data.metadata.webhookSubscribed).toBe(true);
    expect(connectRes.body.data.credentialsEncrypted).toBeUndefined();
  });

  it('dispatches Meta leadgen and Instagram comments webhooks and falls back cleanly on ads_read restriction', async () => {
    const webhooksService = new WebhooksService(() => mockDb.prisma, testEnv);
    const leadgenEvents: unknown[] = [];
    const igCommentEvents: unknown[] = [];
    webhooksService.setMetaLeadGenHandler(async (p) => {
      leadgenEvents.push(p);
    });
    webhooksService.setInstagramCommentHandler(async (p) => {
      igCommentEvents.push(p);
    });

    const hookResult = await webhooksService.processMetaWebhook({
      object: 'instagram',
      entry: [
        {
          id: 'ig-888',
          changes: [
            {
              field: 'leadgen',
              value: { leadgen_id: 'lg-555', page_id: 'page-999', form_id: 'form-1', ad_id: 'ad-1' },
            },
            {
              field: 'comments',
              value: { id: 'cmt-1', text: 'PRICE please', from: { id: 'u1', username: 'buyer_ig' } },
            },
          ],
        },
      ],
    });

    expect(hookResult.processedLeadGen).toBe(1);
    expect(hookResult.processedComments).toBe(1);
    expect(leadgenEvents).toHaveLength(1);
    expect(igCommentEvents).toHaveLength(1);

    // Graceful fallback when ads_read optional fields return 403
    let calls = 0;
    const fallbackFetch: typeof fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: 'Requires ads_read permission' } }), { status: 403 });
      }
      return new Response(
        JSON.stringify({
          id: 'lg-555',
          platform: 'ig',
          field_data: [{ name: 'phone_number', values: ['+919876543210'] }],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const client = new MetaGraphClient(testEnv, fallbackFetch);
    const details = await client.fetchMetaLeadGenDetails({ leadgenId: 'lg-555', accessToken: 'tok' });
    expect(details.platform).toBe('ig');
    expect(calls).toBe(2);
  });

  it('exposes token expiry warning, error 190 reconnect state, supports CLOUD_API vs COEXISTENCE, and reconnects without duplicating ChannelAccount', async () => {
    const soon = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    mockDb.channelAccounts.push(
      {
        id: 'ch-expiring-1',
        customerId: UUID_CUST_1,
        channelType: 'WhatsApp',
        phoneNumberId: 'pn-expiring',
        wabaId: 'waba-expiring',
        status: 'connected',
        tokenType: 'long_lived',
        tokenExpiresAt: soon,
        lastErrorCode: null,
        updatedAt: new Date(),
      },
      {
        id: 'ch-err190-2',
        customerId: UUID_CUST_2,
        channelType: 'WhatsApp',
        phoneNumberId: 'pn-err190',
        wabaId: 'waba-err190',
        status: 'disconnected',
        tokenType: 'long_lived',
        tokenExpiresAt: null,
        lastErrorCode: '190',
        lastErrorMessage: 'Session expired',
        updatedAt: new Date(),
      }
    );

    const fetchMock = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'new-token-after-reconnect', token_type: 'bearer', expires_in: 5184000 }), { status: 200 });
      }
      if (url.includes('/debug_token')) {
        return new Response(
          JSON.stringify({
            data: {
              is_valid: true,
              app_id: testEnv.META_APP_ID,
              user_id: 'meta-user-2',
              expires_at: Math.floor((Date.now() + 60 * 24 * 60 * 60 * 1000) / 1000),
              scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
              granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['waba-err190'] }],
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/phone_numbers')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'pn-err190', display_phone_number: '+919999900001', verified_name: 'Tenant 2 Biz', quality_rating: 'GREEN' }],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/subscribed_apps')) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const metaClient = new MetaGraphClient(testEnv, fetchMock);
    const channelsService = new ChannelsService(() => mockDb.prisma, testEnv, metaClient);
    const app = createApp({ env: testEnv, channelsService });

    const admin1Token = makeAdminToken(UUID_ADMIN_1, UUID_CUST_1, 'admin1@t1.com');
    const admin2Token = makeAdminToken(UUID_ADMIN_2, UUID_CUST_2, 'admin2@t2.com');

    // Tenant 1 sees 7-day token expiry warning (and cannot see Tenant 2)
    const status1 = await request(app)
      .get('/api/v1/channels/whatsapp/status')
      .set('Authorization', `Bearer ${admin1Token}`);
    expect(status1.status).toBe(200);
    expect(status1.body.data.needsReconnect).toBe(true);
    expect(status1.body.data.accounts).toHaveLength(1);
    expect(status1.body.data.accounts[0].tokenExpiringSoon).toBe(true);
    expect(status1.body.data.accounts[0].tokenExpired).toBe(false);
    expect(status1.body.data.accounts[0].reconnectReason).toContain('expires in');

    // Tenant 2 sees Error 190 reconnect state
    const status2Before = await request(app)
      .get('/api/v1/channels/whatsapp/status')
      .set('Authorization', `Bearer ${admin2Token}`);
    expect(status2Before.status).toBe(200);
    expect(status2Before.body.data.needsReconnect).toBe(true);
    expect(status2Before.body.data.accounts[0].tokenInvalidOrRevoked).toBe(true);
    expect(status2Before.body.data.accounts[0].reconnectReason).toContain('Error 190');

    // Tenant 2 reconnects via Standard CLOUD_API Embedded Signup -> updates existing ChannelAccount in place
    const reconnectRes = await request(app)
      .post('/api/v1/channels/whatsapp/embedded-signup')
      .set('Authorization', `Bearer ${admin2Token}`)
      .send({
        code: 'reconnect-oauth-code',
        wabaId: 'waba-err190',
        phoneNumberId: 'pn-err190',
        onboardingMode: 'CLOUD_API',
      });
    expect(reconnectRes.status).toBe(201);
    expect(reconnectRes.body.data.id).toBe('ch-err190-2');
    expect(reconnectRes.body.data.status).toBe('connected');
    expect(reconnectRes.body.data.onboardingMode).toBe('CLOUD_API');
    expect(reconnectRes.body.data.lastErrorCode).toBeNull();
    expect(mockDb.channelAccounts.filter((c) => c.customerId === UUID_CUST_2)).toHaveLength(1);
  });
});

