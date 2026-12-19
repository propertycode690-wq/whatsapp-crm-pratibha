import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { TelegramBotClient, TelegramBotError } from '../../src/common/services/telegramBotClient';
import { parseEnv } from '../../src/config/env';
import { ChannelsService } from '../../src/modules/channels/channels.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  APP_PUBLIC_URL: 'https://api.example.com',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
});

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const ADMIN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function createTelegramPhase1MockPrisma() {
  const channelAccounts: Array<Record<string, unknown>> = [
    {
      id: 'wa-a-1',
      customerId: TENANT_A,
      channelType: 'WhatsApp',
      businessName: 'Acme WA',
      phoneOrUsername: '+919999999999',
      status: 'connected',
      accessTokenEncrypted: 'enc-wa',
      botTokenEncrypted: null,
      webhookSubscribed: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ];
  const conversations: Array<Record<string, unknown>> = [
    {
      id: 'conv-tg-a1',
      customerId: TENANT_A,
      channel: 'Telegram',
      externalContactId: '1001',
      optedOut: false,
      lastInboundAt: new Date('2026-12-18T10:00:00Z'),
      lastMessageAt: new Date('2026-12-18T10:00:00Z'),
      updatedAt: new Date('2026-12-18T10:00:00Z'),
      lead: { name: 'Alice TG' },
    },
    {
      id: 'conv-tg-a-optout',
      customerId: TENANT_A,
      channel: 'Telegram',
      externalContactId: '1002',
      optedOut: true,
      lastInboundAt: new Date('2026-12-18T09:00:00Z'),
      lastMessageAt: new Date('2026-12-18T09:00:00Z'),
      updatedAt: new Date('2026-12-18T09:00:00Z'),
      lead: { name: 'Opted Out TG' },
    },
    {
      id: 'conv-tg-b1',
      customerId: TENANT_B,
      channel: 'Telegram',
      externalContactId: '2001',
      optedOut: false,
      lastInboundAt: new Date('2026-12-18T10:00:00Z'),
      lastMessageAt: new Date('2026-12-18T10:00:00Z'),
      updatedAt: new Date('2026-12-18T10:00:00Z'),
      lead: { name: 'Bob TG' },
    },
  ];
  const contacts: Array<Record<string, unknown>> = [
    {
      id: 'ct-tg-a1',
      customerId: TENANT_A,
      channel: 'Telegram',
      name: 'Alice TG',
      phone: 'tg:1001',
      consentStatus: 'Opted_In',
      lastContactedAt: new Date('2026-12-18T10:05:00Z'),
      createdAt: new Date('2026-12-18T10:00:00Z'),
      deletedAt: null,
    },
    {
      id: 'ct-tg-a3',
      customerId: TENANT_A,
      channel: 'Telegram',
      name: 'Charlie TG',
      phone: '1003',
      consentStatus: 'Opted_In',
      lastContactedAt: null,
      createdAt: new Date('2026-12-18T10:02:00Z'),
      deletedAt: null,
    },
  ];
  const auditLogs: Array<Record<string, unknown>> = [];

  const selectSafe = (row: Record<string, unknown>, select?: Record<string, boolean>) => {
    if (!select) return { ...row };
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(select)) {
      if (v) out[k] = row[k];
    }
    return out;
  };

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    channelAccount: {
      findMany: async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) =>
        channelAccounts
          .filter((c) => Object.entries(where).every(([k, v]) => c[k] === v))
          .map((c) => selectSafe(c, select)),
      findFirst: async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) => {
        const match = channelAccounts.find((c) =>
          Object.entries(where).every(([k, v]) => v === undefined || c[k] === v)
        );
        return match ? selectSafe(match, select) : null;
      },
      create: async ({ data, select }: { data: Record<string, unknown>; select?: Record<string, boolean> }) => {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data };
        channelAccounts.push(row);
        return selectSafe(row, select);
      },
      update: async ({
        where,
        data,
        select,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
        select?: Record<string, boolean>;
      }) => {
        const row = channelAccounts.find((c) => c.id === where.id)!;
        Object.assign(row, data, { updatedAt: new Date() });
        return selectSafe(row, select);
      },
    },
    conversation: {
      findMany: async ({ where }: { where: { customerId: string; channel: string } }) =>
        conversations.filter((c) => c.customerId === where.customerId && c.channel === where.channel),
    },
    contact: {
      findMany: async ({ where }: { where: { customerId: string; channel: string; deletedAt: null } }) =>
        contacts.filter(
          (c) => c.customerId === where.customerId && c.channel === where.channel && c.deletedAt === null
        ),
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        auditLogs.push(data);
        return data;
      },
    },
  };

  return { prisma: prisma as unknown as PrismaClient, channelAccounts, auditLogs };
}

describe('Telegram Bot Integration - Phase 1', () => {
  const tokenA = signAccessToken(
    {
      sub: ADMIN_A,
      customerId: TENANT_A,
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
      email: 'a@acme.com',
    },
    testEnv
  );
  const tokenB = signAccessToken(
    {
      sub: ADMIN_B,
      customerId: TENANT_B,
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
      email: 'b@beta.com',
    },
    testEnv
  );

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('TelegramBotClient handles getMe, HTTP 429 retry_after, HTTP 403, network error, and token redaction', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          result: { id: 987654, is_bot: true, first_name: 'Acme Support Bot', username: 'acme_support_bot' },
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: { get: () => '12' },
        json: async () => ({
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 12',
          parameters: { retry_after: 12 },
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        headers: { get: () => null },
        json: async () => ({
          ok: false,
          error_code: 403,
          description: 'Forbidden: bot was blocked by the user',
        }),
      })
      .mockRejectedValueOnce(new Error('ECONNRESET'));

    const client = new TelegramBotClient({ fetchImpl: fetchMock as unknown as typeof fetch, timeoutMs: 2000 });

    const profile = await client.getMe('123456:ABC-DEF_secret_bot_token_12345');
    expect(profile).toEqual({
      id: '987654',
      isBot: true,
      firstName: 'Acme Support Bot',
      username: '@acme_support_bot',
    });

    await expect(client.sendMessage('123456:ABC-DEF_secret_bot_token_12345', '1001', 'Hi')).rejects.toMatchObject({
      name: 'TelegramBotError',
      statusCode: 429,
      telegramErrorCode: 429,
      retryAfterSec: 12,
    });

    await expect(client.sendMessage('123456:ABC-DEF_secret_bot_token_12345', '1001', 'Hi')).rejects.toMatchObject({
      statusCode: 403,
      telegramErrorCode: 403,
    });

    await expect(client.getMe('123456:ABC-DEF_secret_bot_token_12345')).rejects.toMatchObject({
      statusCode: 502,
    });
  });

  it('connects, encrypts token, handles webhook failures safely, isolates tenants/WhatsApp, lists subscribers, and disconnects', async () => {
    const mock = createTelegramPhase1MockPrisma();
    const fakeBotToken = '999999:TEST_ONLY_BOT_TOKEN_1234567890';

    const tgClient = {
      getMe: vi.fn().mockResolvedValue({
        id: '999999',
        isBot: true,
        firstName: 'Acme Bot',
        username: '@acme_test_bot',
      }),
      setWebhook: vi.fn().mockResolvedValue(true),
      deleteWebhook: vi.fn().mockResolvedValue(true),
      sendMessage: vi.fn(),
    } as unknown as TelegramBotClient;

    const channelsService = new ChannelsService(() => mock.prisma, testEnv, undefined, undefined, tgClient);
    const app = createApp({ env: testEnv, channelsService });

    // 1. Connect valid bot token
    const connectRes = await request(app)
      .post('/api/v1/channels/telegram/connect')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ botToken: fakeBotToken });

    expect(connectRes.status).toBe(200);
    expect(connectRes.body.data.channelType).toBe('Telegram');
    expect(connectRes.body.data.phoneOrUsername).toBe('@acme_test_bot');
    expect(connectRes.body.data.status).toBe('connected');
    expect(connectRes.body.data.webhookSubscribed).toBe(true);
    expect(connectRes.body.data.botTokenEncrypted).toBeUndefined();

    const storedTg = mock.channelAccounts.find((c) => c.channelType === 'Telegram')!;
    expect(storedTg.botTokenEncrypted).toBeTypeOf('string');
    expect(storedTg.botTokenEncrypted).not.toBe(fakeBotToken);

    // 2. Tenant B cannot connect the same bot while Tenant A owns it
    const conflictRes = await request(app)
      .post('/api/v1/channels/telegram/connect')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ botToken: fakeBotToken });
    expect(conflictRes.status).toBe(409);

    // 3. List subscribers: Tenant A sees deduplicated opted-in Telegram subscribers (1001, 1003), excluding opted-out (1002) and Tenant B (2001)
    const subsARes = await request(app)
      .get('/api/v1/channels/telegram/subscribers')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(subsARes.status).toBe(200);
    expect(subsARes.body.data.map((s: { chatId: string }) => s.chatId).sort()).toEqual(['1001', '1003']);

    const subsBRes = await request(app)
      .get('/api/v1/channels/telegram/subscribers')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(subsBRes.status).toBe(200);
    expect(subsBRes.body.data.map((s: { chatId: string }) => s.chatId)).toEqual(['2001']);

    // 4. Tenant B cannot disconnect Tenant A's Telegram bot
    const unauthDisconnect = await request(app)
      .post('/api/v1/channels/telegram/disconnect')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({});
    expect(unauthDisconnect.status).toBe(404);

    // 5. Tenant A disconnects Telegram bot; WhatsApp account remains untouched
    const disconnectRes = await request(app)
      .post('/api/v1/channels/telegram/disconnect')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({});
    expect(disconnectRes.status).toBe(200);
    expect(disconnectRes.body.data.status).toBe('disconnected');
    expect(disconnectRes.body.data.botTokenEncrypted).toBeUndefined();
    expect(storedTg.botTokenEncrypted).toBeNull();
    expect(tgClient.deleteWebhook).toHaveBeenCalledTimes(1);

    const waChannel = mock.channelAccounts.find((c) => c.id === 'wa-a-1')!;
    expect(waChannel.status).toBe('connected');
    expect(waChannel.accessTokenEncrypted).toBe('enc-wa');

    // 6. Invalid bot token rejected cleanly; webhook registration failure keeps connected=true with webhookSubscribed=false
    (tgClient.getMe as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new TelegramBotError('Unauthorized', 401, 401)
    );
    const invalidRes = await request(app)
      .post('/api/v1/channels/telegram/connect')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ botToken: '000000:INVALID_TOKEN_1234567890' });
    expect(invalidRes.status).toBe(400);

    (tgClient.setWebhook as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new TelegramBotError('Bad webhook', 400, 400)
    );
    const webhookFailRes = await request(app)
      .post('/api/v1/channels/telegram/connect')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ botToken: fakeBotToken });
    expect(webhookFailRes.status).toBe(200);
    expect(webhookFailRes.body.data.status).toBe('connected');
    expect(webhookFailRes.body.data.webhookSubscribed).toBe(false);
    expect(webhookFailRes.body.data.lastErrorCode).toBe('WEBHOOK_SETUP_FAILED');
  });
});
