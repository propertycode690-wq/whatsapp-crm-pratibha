import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { TelegramBotClient, TelegramBotError } from '../../src/common/services/telegramBotClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';
import { realtimeEmitter } from '../../src/realtime/socket';
import {
  TelegramDispatchService,
  TelegramRateLimiterError,
  type TelegramRateLimitRedis,
} from '../../src/modules/campaigns/telegramDispatch.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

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
const ADMIN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function createSharedMockRedis(): TelegramRateLimitRedis & {
  store: Map<string, { value: string; expiresAt: number }>;
  incrCalls: number;
  setCalls: Array<{ key: string; ms: number; nx?: string }>;
} {
  const store = new Map<string, { value: string; expiresAt: number }>();
  const cleanup = (key: string) => {
    const entry = store.get(key);
    if (entry && entry.expiresAt > 0 && Date.now() >= entry.expiresAt) {
      store.delete(key);
    }
  };

  const client: TelegramRateLimitRedis & {
    store: Map<string, { value: string; expiresAt: number }>;
    incrCalls: number;
    setCalls: Array<{ key: string; ms: number; nx?: string }>;
  } = {
    store,
    incrCalls: 0,
    setCalls: [],
    incr: async (key: string) => {
      client.incrCalls += 1;
      cleanup(key);
      const existing = store.get(key);
      const next = (existing ? Number(existing.value) : 0) + 1;
      store.set(key, {
        value: String(next),
        expiresAt: existing?.expiresAt ?? 0,
      });
      return next;
    },
    pexpire: async (key: string, ms: number) => {
      const existing = store.get(key);
      if (!existing) return 0;
      existing.expiresAt = Date.now() + ms;
      return 1;
    },
    pttl: async (key: string) => {
      cleanup(key);
      const existing = store.get(key);
      if (!existing) return -2;
      if (existing.expiresAt <= 0) return -1;
      return Math.max(0, existing.expiresAt - Date.now());
    },
    set: async (key: string, value: string, _px: 'PX', ms: number, nx?: 'NX') => {
      client.setCalls.push({ key, ms, nx });
      cleanup(key);
      if (nx === 'NX' && store.has(key)) {
        return null;
      }
      store.set(key, { value, expiresAt: Date.now() + ms });
      return 'OK';
    },
  };
  return client;
}

function createTelegramPhase3MockPrisma() {
  const customers = [{ id: TENANT_A, walletBalance: 100, deletedAt: null }];
  const walletTransactions: Array<Record<string, unknown>> = [];
  const channelAccounts = [
    {
      id: 'ch-tg-a',
      customerId: TENANT_A,
      channelType: 'Telegram',
      status: 'connected',
      phoneOrUsername: '@acme_tg_bot',
      botTokenEncrypted: encryptSecret('999999:TG_TEST_BOT_TOKEN_1234567890', testEnv),
    },
  ];
  const conversations: Array<Record<string, unknown>> = [
    { id: 'conv-1', customerId: TENANT_A, channel: 'Telegram', externalContactId: '1001', optedOut: false, lead: { name: 'Alice' } },
    { id: 'conv-2', customerId: TENANT_A, channel: 'Telegram', externalContactId: '1002', optedOut: false, lead: { name: 'Bob' } },
    { id: 'conv-3', customerId: TENANT_A, channel: 'Telegram', externalContactId: '1003', optedOut: true, lead: { name: 'Stopped User' } },
    { id: 'conv-b1', customerId: TENANT_B, channel: 'Telegram', externalContactId: '2001', optedOut: false, lead: { name: 'Tenant B User' } },
  ];
  const contacts: Array<Record<string, unknown>> = [
    { id: 'ct-1', customerId: TENANT_A, channel: 'Telegram', name: 'Alice', phone: 'tg:1001', consentStatus: 'Opted_In', deletedAt: null },
    { id: 'ct-2', customerId: TENANT_A, channel: 'Telegram', name: 'Bob', phone: 'tg:1002', consentStatus: 'Opted_In', deletedAt: null },
    { id: 'ct-3', customerId: TENANT_A, channel: 'Telegram', name: 'Stopped User', phone: 'tg:1003', consentStatus: 'Opted_Out', deletedAt: null },
    { id: 'ct-4', customerId: TENANT_A, channel: 'Telegram', name: 'Blocked User', phone: 'tg:1004', consentStatus: 'Opted_Out', deletedAt: null },
    { id: 'ct-b1', customerId: TENANT_B, channel: 'Telegram', name: 'Tenant B User', phone: 'tg:2001', consentStatus: 'Opted_In', deletedAt: null },
  ];
  const campaigns: Array<Record<string, unknown>> = [];
  const campaignRecipients: Array<Record<string, unknown>> = [];

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    channelAccount: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        channelAccounts.find((c) => Object.entries(where).every(([k, v]) => c[k as keyof typeof c] === v)) ?? null,
    },
    conversation: {
      findMany: async ({ where }: { where: { customerId: string; channel: string; optedOut?: boolean } }) =>
        conversations.filter(
          (c) =>
            c.customerId === where.customerId &&
            c.channel === where.channel &&
            (where.optedOut === undefined || c.optedOut === where.optedOut)
        ),
      updateMany: async ({
        where,
        data,
      }: {
        where: { customerId: string; channel: string; externalContactId: string };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const c of conversations) {
          if (
            c.customerId === where.customerId &&
            c.channel === where.channel &&
            c.externalContactId === where.externalContactId
          ) {
            Object.assign(c, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    contact: {
      findMany: async ({ where }: { where: { customerId: string; channel: string; consentStatus?: string; deletedAt: null } }) =>
        contacts.filter(
          (c) =>
            c.customerId === where.customerId &&
            c.channel === where.channel &&
            c.deletedAt === null &&
            (where.consentStatus === undefined || c.consentStatus === where.consentStatus)
        ),
      updateMany: async ({
        where,
        data,
      }: {
        where: { customerId: string; channel: string; phone: { in: string[] }; deletedAt: null };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const c of contacts) {
          if (
            c.customerId === where.customerId &&
            c.channel === where.channel &&
            c.deletedAt === null &&
            where.phone.in.includes(String(c.phone))
          ) {
            Object.assign(c, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    campaign: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        campaigns.find((c) => c.id === where.id) ?? null,
      findUnique: async ({ where }: { where: { id: string } }) =>
        campaigns.find((c) => c.id === where.id) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), deletedAt: null, ...data };
        campaigns.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = campaigns.find((c) => c.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { id?: string; status?: string; scheduledFor?: { lte?: Date } };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const c of campaigns) {
          if (where.id && c.id !== where.id) continue;
          if (where.status && c.status !== where.status) continue;
          if (where.scheduledFor?.lte && (!c.scheduledFor || new Date(c.scheduledFor as Date) > where.scheduledFor.lte)) {
            continue;
          }
          Object.assign(c, data);
          count += 1;
        }
        return { count };
      },
    },
    campaignRecipient: {
      findMany: async ({ where }: { where: { campaignId: string; status: string } }) =>
        campaignRecipients.filter((r) => r.campaignId === where.campaignId && r.status === where.status),
      count: async ({ where }: { where: { campaignId: string; status: string } }) =>
        campaignRecipients.filter((r) => r.campaignId === where.campaignId && r.status === where.status).length,
      createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
        for (const r of data) {
          campaignRecipients.push({ id: crypto.randomUUID(), errorReason: null, externalMessageId: null, ...r });
        }
        return { count: data.length };
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { id?: string; campaignId?: string; status: string; errorReason?: string | null };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const r of campaignRecipients) {
          if (where.id && r.id !== where.id) continue;
          if (where.campaignId && r.campaignId !== where.campaignId) continue;
          if (r.status !== where.status) continue;
          if ('errorReason' in where && r.errorReason !== where.errorReason) continue;
          Object.assign(r, data);
          count += 1;
        }
        return { count };
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = campaignRecipients.find((r) => r.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
  };

  return {
    prisma: prisma as unknown as PrismaClient,
    customers,
    walletTransactions,
    campaigns,
    campaignRecipients,
    conversations,
    contacts,
  };
}

describe('Telegram Broadcast Worker & Dispatch - Phase 3 & 3.1', () => {
  let mock: ReturnType<typeof createTelegramPhase3MockPrisma>;
  let sharedRedis: ReturnType<typeof createSharedMockRedis>;
  const actorA = { userId: ADMIN_A, role: ACTIVE_ROLES.CUSTOMER_ADMIN, tenantCustomerId: TENANT_A };

  beforeEach(() => {
    vi.restoreAllMocks();
    mock = createTelegramPhase3MockPrisma();
    sharedRedis = createSharedMockRedis();
  });

  it('Fix 1: requires explicit ALL_OPTED_IN or SELECTED audience and rejects missing/empty/unauthorized/opted-out selections', async () => {
    const campaignsService = new CampaignsService(() => mock.prisma);

    // 1. Missing audience selection -> rejected (never defaults to all)
    await expect(
      campaignsService.create(
        { name: 'Missing Mode', channel: 'Telegram', description: 'Hello!' },
        actorA
      )
    ).rejects.toThrow('explicit audience selection');

    // 2. Empty SELECTED recipients -> rejected
    await expect(
      campaignsService.create(
        {
          name: 'Empty Selected',
          channel: 'Telegram',
          description: 'Hello!',
          telegramAudienceMode: 'SELECTED',
          recipients: [],
        },
        actorA
      )
    ).rejects.toThrow('At least one opted-in Telegram subscriber must be selected');

    // 3. Cross-tenant subscriber in SELECTED -> rejected
    await expect(
      campaignsService.create(
        {
          name: 'Cross Tenant',
          channel: 'Telegram',
          description: 'Hello!',
          telegramAudienceMode: 'SELECTED',
          recipients: [{ name: 'Tenant B', phone: '2001' }],
        },
        actorA
      )
    ).rejects.toThrow('invalid, opted out, blocked, or does not belong to this workspace');

    // 4. Opted-out subscriber in SELECTED -> rejected
    await expect(
      campaignsService.create(
        {
          name: 'Opted Out',
          channel: 'Telegram',
          description: 'Hello!',
          telegramAudienceMode: 'SELECTED',
          recipients: [{ name: 'Stopped', phone: '1003' }],
        },
        actorA
      )
    ).rejects.toThrow('invalid, opted out, blocked, or does not belong to this workspace');

    // 5. Valid SELECTED audience -> deduplicates and succeeds
    const selectedCamp = await campaignsService.create(
      {
        name: 'Valid Selected',
        channel: 'Telegram',
        description: 'Targeted message',
        telegramAudienceMode: 'SELECTED',
        recipients: [
          { name: 'Alice', phone: '1001' },
          { name: 'Alice Dup', phone: 'tg:1001' },
        ],
      },
      actorA
    );
    expect(selectedCamp.totalRecipients).toBe(1);

    // 6. Explicit ALL_OPTED_IN -> includes all opted-in (1001, 1002), excludes opted-out/blocked/cross-tenant
    const allCamp = await campaignsService.create(
      {
        name: 'All Opted In',
        channel: 'Telegram',
        description: 'Broadcast to all',
        telegramAudienceMode: 'ALL_OPTED_IN',
      },
      actorA
    );
    expect(allCamp.totalRecipients).toBe(2);
  });

  it('dispatches Telegram messages without WhatsApp wallet deduction, handles 429/5xx/403, and enforces distributed Redis rate limits across workers', async () => {
    const waSpy = { sendDirectMessage: vi.fn() } as unknown as WhatsAppDispatchService;
    const sendMock = vi.fn(async (_token: string, chatId: string) => {
      if (chatId === '1001') {
        const count = sendMock.mock.calls.filter((c) => c[1] === '1001').length;
        if (count === 1) throw new TelegramBotError('Too Many Requests', 429, 429, 1);
        if (count === 2) throw new TelegramBotError('Bad Gateway', 502, 502);
        return { messageId: 9001, chatId: '1001' };
      }
      if (chatId === '1002') {
        throw new TelegramBotError('Forbidden: bot was blocked by the user', 403, 403);
      }
      throw new TelegramBotError('Internal Server Error', 500, 500);
    });

    const tgClient = { sendMessage: sendMock } as unknown as TelegramBotClient;

    // Two separate worker instances sharing the SAME Redis client
    const worker1 = new TelegramDispatchService(() => mock.prisma, testEnv, tgClient, {
      maxAttempts: 3,
      baseRetryDelayMs: 2,
      globalRatePerSec: 25,
      perChatIntervalMs: 15,
      redisClient: sharedRedis,
    });
    const worker2 = new TelegramDispatchService(() => mock.prisma, testEnv, tgClient, {
      maxAttempts: 3,
      baseRetryDelayMs: 2,
      globalRatePerSec: 25,
      perChatIntervalMs: 15,
      redisClient: sharedRedis,
    });

    const svc1 = new CampaignsService(() => mock.prisma, waSpy, { telegramDispatch: worker1 });
    const svc2 = new CampaignsService(() => mock.prisma, waSpy, { telegramDispatch: worker2 });

    const camp = await svc1.create(
      {
        name: 'Distributed Worker TG',
        channel: 'Telegram',
        description: 'Important update',
        telegramAudienceMode: 'ALL_OPTED_IN',
      },
      actorA
    );
    await svc1.transition(camp.id, 'send', actorA);

    await Promise.all([
      svc1.processCampaignDispatch(camp.id),
      svc2.processCampaignDispatch(camp.id),
    ]);

    // Shared Redis global + per-chat keys were used by the workers
    expect(sharedRedis.incrCalls).toBeGreaterThanOrEqual(4);
    expect(sharedRedis.setCalls.some((c) => c.key === 'tg:rl:chat:ch-tg-a:1001' && c.nx === 'NX')).toBe(true);
    expect(sharedRedis.setCalls.some((c) => c.key === 'tg:rl:cooldown:ch-tg-a')).toBe(true);

    // No WhatsApp dispatch or wallet deduction
    expect((waSpy.sendDirectMessage as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(Number(mock.customers[0]!.walletBalance)).toBe(100);
    expect(mock.walletTransactions).toHaveLength(0);

    const recs = mock.campaignRecipients.filter((r) => r.campaignId === camp.id);
    const alice = recs.find((r) => r.phone === '1001')!;
    const bob = recs.find((r) => r.phone === '1002')!;
    expect(alice.status).toBe('Sent');
    expect(alice.externalMessageId).toBe('9001');
    expect(sendMock.mock.calls.filter((c) => c[1] === '1001')).toHaveLength(3);
    expect(bob.status).toBe('Failed');
    expect(mock.conversations.find((c) => c.externalContactId === '1002')?.optedOut).toBe(true);
    expect(mock.contacts.find((c) => c.phone === 'tg:1002')?.consentStatus).toBe('Opted_Out');
    expect(mock.campaigns.find((c) => c.id === camp.id)?.stats).toEqual({
      sent: 1,
      delivered: 0,
      read: 0,
      failed: 1,
    });
  });

  it('Fix 2: two workers share global/per-chat Redis rate limits and Redis failure halts safely without fallback sends', async () => {
    // 1. Two workers sharing globalRatePerSec = 1 and perChatIntervalMs = 20 across two campaigns
    const sendTimes: number[] = [];
    const tgClient = {
      sendMessage: vi.fn(async (_token: string, chatId: string) => {
        sendTimes.push(Date.now());
        return { messageId: 100 + sendTimes.length, chatId };
      }),
    } as unknown as TelegramBotClient;

    const worker1 = new TelegramDispatchService(() => mock.prisma, testEnv, tgClient, {
      globalRatePerSec: 1,
      perChatIntervalMs: 20,
      redisClient: sharedRedis,
    });
    const worker2 = new TelegramDispatchService(() => mock.prisma, testEnv, tgClient, {
      globalRatePerSec: 1,
      perChatIntervalMs: 20,
      redisClient: sharedRedis,
    });
    const svc1 = new CampaignsService(() => mock.prisma, undefined, { telegramDispatch: worker1 });
    const svc2 = new CampaignsService(() => mock.prisma, undefined, { telegramDispatch: worker2 });

    const c1 = await svc1.create(
      {
        name: 'W1',
        channel: 'Telegram',
        description: 'Msg 1',
        telegramAudienceMode: 'SELECTED',
        recipients: [{ name: 'Alice', phone: '1001' }],
      },
      actorA
    );
    const c2 = await svc2.create(
      {
        name: 'W2',
        channel: 'Telegram',
        description: 'Msg 2',
        telegramAudienceMode: 'SELECTED',
        recipients: [{ name: 'Alice', phone: '1001' }],
      },
      actorA
    );
    await svc1.transition(c1.id, 'send', actorA);
    await svc2.transition(c2.id, 'send', actorA);

    await Promise.all([
      svc1.processCampaignDispatch(c1.id),
      svc2.processCampaignDispatch(c2.id),
    ]);
    expect(tgClient.sendMessage).toHaveBeenCalledTimes(2);
    // Second send must have waited for shared per-chat/global limit
    expect(sendTimes[1]! - sendTimes[0]!).toBeGreaterThanOrEqual(10);

    // 2. Redis failure MUST fail safely without sending to Telegram or leaving recipient stuck in __CLAIMING__
    const failingRedis: TelegramRateLimitRedis = {
      incr: async () => {
        throw new Error('Redis connection lost');
      },
      pexpire: async () => 0,
      pttl: async () => {
        throw new Error('Redis connection lost');
      },
      set: async () => {
        throw new Error('Redis connection lost');
      },
    };
    const sendSpy = vi.fn();
    const failWorker = new TelegramDispatchService(
      () => mock.prisma,
      testEnv,
      { sendMessage: sendSpy } as unknown as TelegramBotClient,
      { redisClient: failingRedis }
    );
    const failSvc = new CampaignsService(() => mock.prisma, undefined, { telegramDispatch: failWorker });
    const cFail = await failSvc.create(
      {
        name: 'Redis Down',
        channel: 'Telegram',
        description: 'Should not send',
        telegramAudienceMode: 'SELECTED',
        recipients: [{ name: 'Alice', phone: '1001' }],
      },
      actorA
    );
    await failSvc.transition(cFail.id, 'send', actorA);

    await expect(failSvc.processCampaignDispatch(cFail.id)).rejects.toThrow(TelegramRateLimiterError);
    expect(sendSpy).not.toHaveBeenCalled();
    const rec = mock.campaignRecipients.find((r) => r.campaignId === cFail.id)!;
    expect(rec.status).toBe('Pending');
    expect(rec.errorReason).toBeNull();
  });

  it('emits tenant-scoped campaign:updated Socket.IO event with Completed status and sent/failed stats', async () => {
    const emitSpy = vi.spyOn(realtimeEmitter, 'emitToTenant');
    const telegramClient = {
      sendMessage: vi.fn(async (_token: string, chatId: string) => {
        if (chatId === '1002') {
          throw new Error('Forbidden: bot was blocked by the user');
        }
        return { messageId: 901, chatId };
      }),
    } as unknown as TelegramBotClient;

    const dispatch = new TelegramDispatchService(() => mock.prisma, testEnv, telegramClient, {
      redisClient: sharedRedis,
      maxAttempts: 1,
    });
    const svc = new CampaignsService(() => mock.prisma, undefined, { telegramDispatch: dispatch });

    const campaign = await svc.create(
      {
        name: 'Telemetry Test',
        channel: 'Telegram',
        description: 'Hello!',
        telegramAudienceMode: 'SELECTED',
        recipients: [
          { name: 'Alice', phone: '1001' },
          { name: 'Bob', phone: '1002' },
        ],
      },
      actorA
    );
    await svc.transition(campaign.id, 'send', actorA);
    await svc.processCampaignDispatch(campaign.id);

    expect(emitSpy).toHaveBeenCalledWith(
      TENANT_A,
      'campaign:updated',
      expect.objectContaining({
        id: campaign.id,
        customerId: TENANT_A,
        status: 'Completed',
        stats: expect.objectContaining({ sent: 1, delivered: 0, read: 0, failed: 1 }),
      })
    );
    const leakedToB = emitSpy.mock.calls.some(([tenantId]) => tenantId === TENANT_B);
    expect(leakedToB).toBe(false);
    emitSpy.mockRestore();
  });
});
