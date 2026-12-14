import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { ChannelsService } from '../../src/modules/channels/channels.service';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';

const UUID_CUST_1 = '11111111-1111-4111-8111-111111111111';
const UUID_CUST_2 = '22222222-2222-4222-8222-222222222222';
const UUID_ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_ADMIN_2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  META_APP_ID: '1714106290727286',
  META_APP_SECRET: 'meta-coexistence-secret-for-tests-1234',
  META_WEBHOOK_VERIFY_TOKEN: 'verify-coexistence-12345',
  META_EMBEDDED_SIGNUP_CONFIG_ID: '1850994089447883',
});

function createCoexistenceMockPrisma() {
  const channelAccounts: Array<Record<string, unknown>> = [];
  const conversations: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [];
  const contacts: Array<Record<string, unknown>> = [];
  const notifications: Array<Record<string, unknown>> = [];
  const auditLogs: Array<Record<string, unknown>> = [];

  const prisma = {
    channelAccount: {
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        channelAccounts.filter(
          (c) =>
            (!where.customerId || c.customerId === where.customerId) &&
            (!where.channelType || c.channelType === where.channelType)
        ),
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        channelAccounts.find((c) => {
          if (where.id && c.id !== where.id) return false;
          if (where.customerId && c.customerId !== where.customerId) return false;
          if (where.channelType && c.channelType !== where.channelType) return false;
          if (where.phoneNumberId && c.phoneNumberId !== where.phoneNumberId) return false;
          if (where.wabaId && c.wabaId !== where.wabaId) return false;
          if (where.status && c.status !== where.status) return false;
          return true;
        }) ?? null,
      create: async ({ data, select }: { data: Record<string, unknown>; select?: Record<string, boolean> }) => {
        const created = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data };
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
    conversation: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        conversations.find(
          (c) =>
            (!where.customerId || c.customerId === where.customerId) &&
            (!where.channel || c.channel === where.channel) &&
            (!where.externalContactId || c.externalContactId === where.externalContactId)
        ) ?? null,
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: {
          customerId_channel_externalContactId: {
            customerId: string;
            channel: string;
            externalContactId: string;
          };
        };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const key = where.customerId_channel_externalContactId;
        const existing = conversations.find(
          (c) =>
            c.customerId === key.customerId &&
            c.channel === key.channel &&
            c.externalContactId === key.externalContactId
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const created = { id: crypto.randomUUID(), unreadCount: 0, optedOut: false, ...create };
        conversations.push(created);
        return created;
      },
    },
    message: {
      findUnique: async ({ where }: { where: { externalMessageId?: string; id?: string } }) =>
        messages.find(
          (m) =>
            (where.externalMessageId && m.externalMessageId === where.externalMessageId) ||
            (where.id && m.id === where.id)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (
          data.externalMessageId &&
          messages.some((m) => m.externalMessageId === data.externalMessageId)
        ) {
          const err = new Error('Unique constraint failed') as Error & { code?: string };
          err.code = 'P2002';
          throw err;
        }
        const created = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        messages.push(created);
        return created;
      },
    },
    contact: {
      findFirst: async ({ where }: { where: { customerId?: string; OR?: Array<{ phone?: string }> } }) =>
        contacts.find((c) => {
          if (where.customerId && c.customerId !== where.customerId) return false;
          if (Array.isArray(where.OR)) {
            return where.OR.some((cond) => cond.phone && c.phone === cond.phone);
          }
          return true;
        }) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), ...data };
        contacts.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = contacts.find((c) => c.id === where.id);
        if (!found) throw new Error('Contact not found');
        Object.assign(found, data);
        return found;
      },
    },
    notification: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), ...data };
        notifications.push(created);
        return created;
      },
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        auditLogs.push(data);
        return data;
      },
    },
    $transaction: async <T>(arg: (tx: unknown) => Promise<T>) => arg(prisma),
  };

  return {
    prisma: prisma as unknown as PrismaClient,
    channelAccounts,
    conversations,
    messages,
    contacts,
    notifications,
    auditLogs,
  };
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

describe('WhatsApp Business App Coexistence — Complete End-to-End Integration', () => {
  let db: ReturnType<typeof createCoexistenceMockPrisma>;

  beforeEach(() => {
    db = createCoexistenceMockPrisma();
  });

  it('issues signed OAuth state, validates CSRF/app_id, completes Coexistence onboarding, and unsubscribes on disconnect', async () => {
    let unsubscribeCalled = false;
    const fetchMock: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'EAAG_coex_token', expires_in: 5184000 }), {
          status: 200,
        });
      }
      if (url.includes('/debug_token')) {
        return new Response(
          JSON.stringify({
            data: {
              app_id: '1714106290727286',
              type: 'USER',
              is_valid: true,
              user_id: 'meta-user-coex',
              scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
              granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['waba-coex-1'] }],
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/waba-coex-1/phone_numbers')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'pn-coex-1',
                display_phone_number: '+91 98765 43210',
                verified_name: 'Dorfi Coexistence Biz',
                quality_rating: 'GREEN',
                messaging_limit_tier: 'TIER_1K',
                is_on_biz_app: true,
                platform_type: 'CLOUD_API_COEXISTENCE',
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/waba-coex-1?fields=id,name,owner_business_info')) {
        return new Response(
          JSON.stringify({
            id: 'waba-coex-1',
            name: 'Dorfi WABA',
            owner_business_info: { id: 'biz-portfolio-999', name: 'Dorfi Corp' },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/waba-coex-1/subscribed_apps')) {
        if (init?.method === 'DELETE') {
          unsubscribeCalled = true;
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    }) as typeof fetch;

    const metaClient = new MetaGraphClient(testEnv, fetchMock);
    const channelsService = new ChannelsService(() => db.prisma, testEnv, metaClient);
    const app = createApp({ env: testEnv, channelsService });

    const token1 = makeAdminToken(UUID_ADMIN_1, UUID_CUST_1, 'admin1@dorfi.com');
    const token2 = makeAdminToken(UUID_ADMIN_2, UUID_CUST_2, 'admin2@other.com');

    // 1. Get OAuth session & signed state
    const sessionRes = await request(app)
      .get('/api/v1/channels/whatsapp/embedded-signup/session')
      .set('Authorization', `Bearer ${token1}`);
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body.data.ready).toBe(true);
    expect(sessionRes.body.data.appId).toBe('1714106290727286');
    expect(sessionRes.body.data.configId).toBe('1850994089447883');
    const signedState = sessionRes.body.data.state as string;
    expect(signedState).toContain('.');

    // 2. Tampered state rejected with 400
    const tamperedRes = await request(app)
      .post('/api/v1/channels/whatsapp/embedded-signup')
      .set('Authorization', `Bearer ${token1}`)
      .send({ code: 'valid_code_123456', state: `${signedState}tampered` });
    expect(tamperedRes.status).toBe(400);

    // 3. Cross-tenant state replay rejected with 400
    const crossTenantRes = await request(app)
      .post('/api/v1/channels/whatsapp/embedded-signup')
      .set('Authorization', `Bearer ${token2}`)
      .send({ code: 'valid_code_123456', state: signedState });
    expect(crossTenantRes.status).toBe(400);

    // 4. Valid Coexistence Embedded Signup succeeds
    const signupRes = await request(app)
      .post('/api/v1/channels/whatsapp/embedded-signup')
      .set('Authorization', `Bearer ${token1}`)
      .send({
        code: 'valid_code_123456',
        state: signedState,
        onboardingEvent: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
      });
    expect(signupRes.status).toBe(201);
    expect(signupRes.body.data.onboardingMode).toBe('COEXISTENCE');
    expect(signupRes.body.data.isOnBizApp).toBe(true);
    expect(signupRes.body.data.coexistenceStatus).toBe('active');
    expect(signupRes.body.data.businessPortfolioId).toBe('biz-portfolio-999');

    // 5. Status endpoint returns Coexistence account
    const statusRes = await request(app)
      .get('/api/v1/channels/whatsapp/status')
      .set('Authorization', `Bearer ${token1}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.connectedCount).toBe(1);
    expect(statusRes.body.data.accounts[0].onboardingMode).toBe('COEXISTENCE');

    // 6. Disconnect calls DELETE /{wabaId}/subscribed_apps
    const discRes = await request(app)
      .post('/api/v1/channels/whatsapp/disconnect')
      .set('Authorization', `Bearer ${token1}`)
      .send({});
    expect(discRes.status).toBe(200);
    expect(unsubscribeCalled).toBe(true);
    expect(discRes.body.data.status).toBe('disconnected');
  });

  it('processes smb_message_echoes, smb_app_state_sync, history, and account_update webhooks accurately', async () => {
    db.channelAccounts.push({
      id: 'chan-coex-1',
      customerId: UUID_CUST_1,
      channelType: 'WhatsApp',
      status: 'connected',
      onboardingMode: 'COEXISTENCE',
      isOnBizApp: true,
      phoneNumberId: 'pn-coex-1',
      wabaId: 'waba-coex-1',
      phoneOrUsername: '+919876543210',
      accessTokenEncrypted: encryptSecret('EAAG_coex_token', testEnv),
    });

    const webhooksService = new WebhooksService(() => db.prisma, testEnv);
    const aiSpy = vi.fn(async () => {});
    webhooksService.setInboundMessageHandler(aiSpy);

    // 1. smb_message_echoes -> stores outbound message with WHATSAPP_BUSINESS_APP origin & NEVER triggers AI
    const echoRes = await webhooksService.processMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-coex-1',
          changes: [
            {
              field: 'smb_message_echoes',
              value: {
                metadata: { phone_number_id: 'pn-coex-1' },
                message_echoes: [
                  {
                    id: 'wamid.echo.001',
                    from: '919876543210',
                    to: '919900112233',
                    timestamp: '1765690000',
                    type: 'text',
                    text: { body: 'Sent directly from my phone Business App!' },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(echoRes.processedEchoes).toBe(1);
    expect(aiSpy).not.toHaveBeenCalled();
    expect(db.messages).toHaveLength(1);
    expect(db.messages[0].origin).toBe('WHATSAPP_BUSINESS_APP');
    expect(db.messages[0].senderType).toBe('Agent');
    expect(db.conversations[0].unreadCount).toBe(0);

    // 2. smb_app_state_sync -> syncs Business App contacts
    const contactSyncRes = await webhooksService.processMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-coex-1',
          changes: [
            {
              field: 'smb_app_state_sync',
              value: {
                metadata: { phone_number_id: 'pn-coex-1' },
                state_sync: [
                  {
                    type: 'contact',
                    action: 'add',
                    contact: { full_name: 'Riya Sharma', phone_number: '+91 99001 12233' },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(contactSyncRes.processedContactsSynced).toBe(1);
    expect(db.contacts).toHaveLength(1);
    expect(db.contacts[0].name).toBe('Riya Sharma');
    expect(db.channelAccounts[0].contactsSyncStatus).toBe('synced');

    // 3. history -> ingests older historical message WITHOUT regressing newer Conversation.lastMessageAt
    const newerConvTime = db.conversations[0].lastMessageAt as Date;
    const historyRes = await webhooksService.processMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-coex-1',
          changes: [
            {
              field: 'history',
              value: {
                metadata: { phone_number_id: 'pn-coex-1', display_phone_number: '919876543210' },
                history: [
                  {
                    metadata: { phase: 0, chunk_order: 1, progress: 100 },
                    threads: [
                      {
                        id: '919900112233',
                        messages: [
                          {
                            id: 'wamid.hist.001',
                            from: '919900112233',
                            timestamp: '1765600000',
                            type: 'text',
                            text: { body: 'Older historical customer message' },
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(historyRes.processedHistoryMessages).toBe(1);
    expect(db.messages[1].origin).toBe('HISTORY_SYNC');
    expect(db.conversations[0].lastMessageAt).toEqual(newerConvTime);
    expect(db.channelAccounts[0].historySyncStatus).toBe('synced');

    // 4. account_update SMB_APP_UNLINKED -> disconnects channel & creates notification
    await webhooksService.processMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-coex-1',
          changes: [
            {
              field: 'account_update',
              value: {
                event: 'SMB_APP_UNLINKED',
              },
            },
          ],
        },
      ],
    });
    expect(db.channelAccounts[0].status).toBe('disconnected');
    expect(db.channelAccounts[0].coexistenceStatus).toBe('disconnected');
    expect(db.notifications).toHaveLength(1);
  });

  it('downloads tenant-scoped WhatsApp media via GET /api/v1/conversations/media/:mediaId', async () => {
    db.channelAccounts.push({
      id: 'chan-media-1',
      customerId: UUID_CUST_1,
      channelType: 'WhatsApp',
      status: 'connected',
      phoneNumberId: 'pn-media-1',
      accessTokenEncrypted: encryptSecret('EAAG_media_token', testEnv),
    });

    const fetchMock: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/media-12345')) {
        return new Response(
          JSON.stringify({ id: 'media-12345', url: 'https://lookaside.fbsbx.com/wa-media/12345', mime_type: 'image/png' }),
          { status: 200 }
        );
      }
      if (url.includes('lookaside.fbsbx.com')) {
        return new Response(Buffer.from('PNG_BINARY_BYTES'), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const metaClient = new MetaGraphClient(testEnv, fetchMock);
    const conversationsService = new ConversationsService(() => db.prisma, testEnv, metaClient);
    const app = createApp({ env: testEnv, conversationsService });
    const token1 = makeAdminToken(UUID_ADMIN_1, UUID_CUST_1, 'admin1@dorfi.com');

    const res = await request(app)
      .get('/api/v1/conversations/media/media-12345')
      .set('Authorization', `Bearer ${token1}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('image/png');
    expect(Buffer.from(res.body).toString('utf8')).toBe('PNG_BINARY_BYTES');
  });

  it('uploads tenant-scoped WhatsApp media via POST /api/v1/conversations/media and rejects disallowed MIME types', async () => {
    db.channelAccounts.push({
      id: 'chan-media-up-1',
      customerId: UUID_CUST_1,
      channelType: 'WhatsApp',
      status: 'connected',
      phoneNumberId: 'pn-media-up-1',
      accessTokenEncrypted: encryptSecret('EAAG_media_up_token', testEnv),
    });

    const fetchMock: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/pn-media-up-1/media')) {
        return new Response(JSON.stringify({ id: 'meta-uploaded-987' }), { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const metaClient = new MetaGraphClient(testEnv, fetchMock);
    const conversationsService = new ConversationsService(() => db.prisma, testEnv, metaClient);
    const app = createApp({ env: testEnv, conversationsService });
    const token1 = makeAdminToken(UUID_ADMIN_1, UUID_CUST_1, 'admin1@dorfi.com');

    const badMimeRes = await request(app)
      .post('/api/v1/conversations/media')
      .set('Authorization', `Bearer ${token1}`)
      .send({
        fileName: 'evil.exe',
        mimeType: 'application/x-msdownload',
        dataBase64: Buffer.from('MZ').toString('base64'),
      });
    expect(badMimeRes.status).toBe(400);

    const okRes = await request(app)
      .post('/api/v1/conversations/media')
      .set('Authorization', `Bearer ${token1}`)
      .send({
        fileName: 'brochure.pdf',
        mimeType: 'application/pdf',
        dataBase64: Buffer.from('%PDF-1.4 sample').toString('base64'),
      });
    expect(okRes.status).toBe(201);
    expect(okRes.body.data.mediaId).toBe('meta-uploaded-987');
    expect(okRes.body.data.mediaUrl).toBe('/api/v1/conversations/media/meta-uploaded-987');
  });
});
