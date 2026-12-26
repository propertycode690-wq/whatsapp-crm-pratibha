import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { deriveTelegramWebhookSecret } from '../../src/common/utils/telegramWebhook';
import { parseEnv } from '../../src/config/env';
import { ChannelsService } from '../../src/modules/channels/channels.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  APP_PUBLIC_URL: 'https://api.example.com',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  TELEGRAM_WEBHOOK_SECRET: 'dedicated-telegram-webhook-secret-123456',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
});

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const CHANNEL_A = '33333333-3333-4333-8333-333333333333';
const CHANNEL_B = '44444444-4444-4444-8444-444444444444';

function createTelegramPhase2MockPrisma() {
  const channelAccounts = [
    {
      id: CHANNEL_A,
      customerId: TENANT_A,
      channelType: 'Telegram',
      status: 'connected',
      phoneOrUsername: '@tenant_a_bot',
    },
    {
      id: CHANNEL_B,
      customerId: TENANT_B,
      channelType: 'Telegram',
      status: 'connected',
      phoneOrUsername: '@tenant_b_bot',
    },
  ];
  const webhookEvents: Array<Record<string, unknown>> = [];
  const conversations: Array<Record<string, unknown>> = [];
  const contacts: Array<Record<string, unknown>> = [];

  const prisma = {
    channelAccount: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        channelAccounts.find((c) => Object.entries(where).every(([k, v]) => c[k as keyof typeof c] === v)) ?? null,
    },
    metaWebhookEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (webhookEvents.some((e) => e.idempotencyKey === data.idempotencyKey)) {
          const err = new Error('Unique constraint failed');
          (err as unknown as { code: string }).code = 'P2002';
          throw err;
        }
        const row = { id: crypto.randomUUID(), ...data };
        webhookEvents.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = webhookEvents.find((e) => e.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    conversation: {
      findMany: async ({ where }: { where: { customerId: string; channel: string } }) =>
        conversations.filter((c) => c.customerId === where.customerId && c.channel === where.channel),
      upsert: async ({
        where,
        update,
        create,
      }: {
        where: { customerId_channel_externalContactId: { customerId: string; channel: string; externalContactId: string } };
        update: Record<string, unknown>;
        create: Record<string, unknown>;
      }) => {
        const key = where.customerId_channel_externalContactId;
        const existing = conversations.find(
          (c) =>
            c.customerId === key.customerId &&
            c.channel === key.channel &&
            c.externalContactId === key.externalContactId
        );
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() });
          return existing;
        }
        const row = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...create };
        conversations.push(row);
        return row;
      },
    },
    contact: {
      findMany: async ({ where }: { where: { customerId: string; channel: string; deletedAt: null } }) =>
        contacts.filter(
          (c) => c.customerId === where.customerId && c.channel === where.channel && c.deletedAt === null
        ),
      findFirst: async ({
        where,
      }: {
        where: { customerId: string; channel: string; phone: { in: string[] }; deletedAt: null };
      }) =>
        contacts.find(
          (c) =>
            c.customerId === where.customerId &&
            c.channel === where.channel &&
            where.phone.in.includes(String(c.phone)) &&
            c.deletedAt === null
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), deletedAt: null, ...data };
        contacts.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = contacts.find((c) => c.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
  };

  return { prisma: prisma as unknown as PrismaClient, conversations, contacts, webhookEvents };
}

describe('Telegram Webhook & Subscriber Opt-in - Phase 2', () => {
  let mock: ReturnType<typeof createTelegramPhase2MockPrisma>;
  let app: ReturnType<typeof createApp>;
  let channelsService: ChannelsService;
  const secretA = deriveTelegramWebhookSecret(CHANNEL_A, testEnv)!;
  const secretB = deriveTelegramWebhookSecret(CHANNEL_B, testEnv)!;

  beforeEach(() => {
    mock = createTelegramPhase2MockPrisma();
    const webhooksService = new WebhooksService(() => mock.prisma, testEnv);
    channelsService = new ChannelsService(() => mock.prisma, testEnv);
    app = createApp({ env: testEnv, webhooksService, channelsService });
  });

  it('rejects missing or invalid webhook secret and invalid payloads', async () => {
    const missingSecret = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHANNEL_A}`)
      .send({ update_id: 1 });
    expect(missingSecret.status).toBe(401);

    const wrongSecret = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHANNEL_A}`)
      .set('X-Telegram-Bot-Api-Secret-Token', secretB)
      .send({ update_id: 1 });
    expect(wrongSecret.status).toBe(401);

    const invalidPayload = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHANNEL_A}`)
      .set('X-Telegram-Bot-Api-Secret-Token', secretA)
      .send({ bad: true });
    expect(invalidPayload.status).toBe(400);
  });

  it('registers /start subscriber idempotently, deduplicates update_id, handles /stop & block, and isolates tenants', async () => {
    // 1. /start creates Contact (Opted_In) and Conversation (optedOut: false) for Tenant A
    const startRes1 = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHANNEL_A}`)
      .set('X-Telegram-Bot-Api-Secret-Token', secretA)
      .send({
        update_id: 100,
        message: {
          message_id: 1,
          text: '/start',
          chat: { id: 555001, type: 'private', first_name: 'Priya', last_name: 'Sharma', username: 'priya_s' },
          from: { id: 555001, first_name: 'Priya', last_name: 'Sharma', username: 'priya_s' },
        },
      });
    expect(startRes1.status).toBe(200);
    expect(startRes1.body.data).toMatchObject({ received: true, duplicate: false, action: 'subscribed', chatId: '555001' });
    expect(mock.contacts).toHaveLength(1);
    expect(mock.conversations).toHaveLength(1);
    expect(mock.contacts[0]!.consentStatus).toBe('Opted_In');
    expect(mock.conversations[0]!.optedOut).toBe(false);
    expect(mock.contacts[0]!.customerId).toBe(TENANT_A);

    // 2. Duplicate update_id is safely ignored
    const dupUpdate = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHANNEL_A}`)
      .set('X-Telegram-Bot-Api-Secret-Token', secretA)
      .send({
        update_id: 100,
        message: {
          message_id: 1,
          text: '/start',
          chat: { id: 555001, type: 'private' },
        },
      });
    expect(dupUpdate.status).toBe(200);
    expect(dupUpdate.body.data).toMatchObject({ received: true, duplicate: true, action: 'ignored' });

    // 3. Repeated /start with new update_id updates existing records without duplicates
    const startRes2 = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHANNEL_A}`)
      .set('X-Telegram-Bot-Api-Secret-Token', secretA)
      .send({
        update_id: 101,
        message: {
          message_id: 2,
          text: '/start campaign_ref',
          chat: { id: 555001, type: 'private', first_name: 'Priya', last_name: 'Updated' },
        },
      });
    expect(startRes2.status).toBe(200);
    expect(mock.contacts).toHaveLength(1);
    expect(mock.conversations).toHaveLength(1);
    expect(mock.contacts[0]!.name).toBe('Priya Updated');

    // Cross-tenant isolation: Tenant B has 0 subscribers
    expect(await channelsService.listTelegramSubscribers(TENANT_A)).toHaveLength(1);
    expect(await channelsService.listTelegramSubscribers(TENANT_B)).toHaveLength(0);

    // 4. /stop marks subscriber opted out and excludes from subscriber list
    const stopRes = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHANNEL_A}`)
      .set('X-Telegram-Bot-Api-Secret-Token', secretA)
      .send({
        update_id: 102,
        message: {
          message_id: 3,
          text: '/stop',
          chat: { id: 555001, type: 'private' },
        },
      });
    expect(stopRes.status).toBe(200);
    expect(stopRes.body.data).toMatchObject({ received: true, duplicate: false, action: 'opted_out' });
    expect(mock.contacts[0]!.consentStatus).toBe('Opted_Out');
    expect(mock.conversations[0]!.optedOut).toBe(true);
    expect(await channelsService.listTelegramSubscribers(TENANT_A)).toHaveLength(0);

    // 5. Re-subscribe via /start then block via my_chat_member (kicked)
    await request(app)
      .post(`/api/v1/webhooks/telegram/${CHANNEL_A}`)
      .set('X-Telegram-Bot-Api-Secret-Token', secretA)
      .send({
        update_id: 103,
        message: { message_id: 4, text: '/start', chat: { id: 555002, first_name: 'Rahul' } },
      });
    expect(await channelsService.listTelegramSubscribers(TENANT_A)).toHaveLength(1);

    const blockRes = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHANNEL_A}`)
      .set('X-Telegram-Bot-Api-Secret-Token', secretA)
      .send({
        update_id: 104,
        my_chat_member: {
          chat: { id: 555002, type: 'private' },
          new_chat_member: { status: 'kicked' },
        },
      });
    expect(blockRes.status).toBe(200);
    expect(blockRes.body.data).toMatchObject({ received: true, duplicate: false, action: 'blocked', chatId: '555002' });
    expect(await channelsService.listTelegramSubscribers(TENANT_A)).toHaveLength(0);
  });

  it('validates /start optin_<customerId> deep links and rejects malformed or cross-tenant payloads safely', async () => {
    // 1. Cross-tenant optin_<TENANT_B> sent to Tenant A's bot must be ignored safely
    const crossTenantRes = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHANNEL_A}`)
      .set('X-Telegram-Bot-Api-Secret-Token', secretA)
      .send({
        update_id: 200,
        message: {
          message_id: 10,
          text: `/start optin_${TENANT_B}`,
          chat: { id: 666001, first_name: 'CrossTenant' },
        },
      });
    expect(crossTenantRes.status).toBe(200);
    expect(crossTenantRes.body.data).toMatchObject({ received: true, duplicate: false, action: 'ignored' });
    expect(mock.contacts).toHaveLength(0);
    expect(mock.conversations).toHaveLength(0);

    // 2. Malformed optin_ payloads (empty and non-UUID) must be ignored safely
    for (const [idx, badText] of ['/start optin_', '/start optin_not-a-uuid'].entries()) {
      const badRes = await request(app)
        .post(`/api/v1/webhooks/telegram/${CHANNEL_A}`)
        .set('X-Telegram-Bot-Api-Secret-Token', secretA)
        .send({
          update_id: 201 + idx,
          message: {
            message_id: 11 + idx,
            text: badText,
            chat: { id: 666002, first_name: 'BadPayload' },
          },
        });
      expect(badRes.status).toBe(200);
      expect(badRes.body.data).toMatchObject({ received: true, duplicate: false, action: 'ignored' });
    }
    expect(mock.contacts).toHaveLength(0);
    expect(mock.conversations).toHaveLength(0);

    // 3. Valid /start optin_<TENANT_A> subscribes and maps chat to TENANT_A
    const validRes = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHANNEL_A}`)
      .set('X-Telegram-Bot-Api-Secret-Token', secretA)
      .send({
        update_id: 203,
        message: {
          message_id: 13,
          text: `/start optin_${TENANT_A}`,
          chat: { id: 666003, first_name: 'Anita', username: 'anita_tg' },
        },
      });
    expect(validRes.status).toBe(200);
    expect(validRes.body.data).toMatchObject({ received: true, duplicate: false, action: 'subscribed', chatId: '666003' });
    expect(await channelsService.listTelegramSubscribers(TENANT_A)).toHaveLength(1);
    expect(await channelsService.listTelegramSubscribers(TENANT_B)).toHaveLength(0);

    // 4. Duplicate update_id is ignored idempotently
    const dupRes = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHANNEL_A}`)
      .set('X-Telegram-Bot-Api-Secret-Token', secretA)
      .send({
        update_id: 203,
        message: {
          message_id: 13,
          text: `/start optin_${TENANT_A}`,
          chat: { id: 666003, first_name: 'Anita', username: 'anita_tg' },
        },
      });
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.data).toMatchObject({ received: true, duplicate: true, action: 'ignored' });

    // 5. Repeated opt-in with new update_id updates existing Contact/Conversation without duplicates
    const repeatRes = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHANNEL_A}`)
      .set('X-Telegram-Bot-Api-Secret-Token', secretA)
      .send({
        update_id: 204,
        message: {
          message_id: 14,
          text: `/start optin_${TENANT_A}`,
          chat: { id: 666003, first_name: 'Anita', last_name: 'Sharma' },
        },
      });
    expect(repeatRes.status).toBe(200);
    expect(repeatRes.body.data).toMatchObject({ received: true, duplicate: false, action: 'subscribed' });
    expect(mock.contacts).toHaveLength(1);
    expect(mock.conversations).toHaveLength(1);
    expect(mock.contacts[0]!.name).toBe('Anita Sharma');
  });
});
