import type { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { TelegramBotClient } from '../../src/common/services/telegramBotClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import {
  TelegramDispatchService,
  TelegramRateLimiterError,
  type TelegramRateLimitRedis,
} from '../../src/modules/campaigns/telegramDispatch.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
});

const CUST_ID = '11111111-1111-4111-8111-111111111111';
const CHANNEL_ID = '22222222-2222-4222-8222-222222222222';

function createInMemoryRedis(): TelegramRateLimitRedis {
  const store = new Map<string, { value: string; expiresAt: number | null }>();

  const getActive = (key: string) => {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      store.delete(key);
      return null;
    }
    return entry;
  };

  return {
    status: 'ready',
    async set(key: string, value: string, mode?: 'PX', ttlMs?: number, flag?: 'NX') {
      const existing = getActive(key);
      if (flag === 'NX' && existing) return null;
      store.set(key, {
        value,
        expiresAt: mode === 'PX' && typeof ttlMs === 'number' ? Date.now() + ttlMs : null,
      });
      return 'OK';
    },
    async incr(key: string) {
      const existing = getActive(key);
      const next = (existing ? Number.parseInt(existing.value, 10) || 0 : 0) + 1;
      store.set(key, { value: String(next), expiresAt: existing?.expiresAt ?? null });
      return next;
    },
    async pexpire(key: string, ttlMs: number) {
      const existing = getActive(key);
      if (!existing) return 0;
      existing.expiresAt = Date.now() + ttlMs;
      return 1;
    },
    async pttl(key: string) {
      const existing = getActive(key);
      if (!existing) return -2;
      if (existing.expiresAt === null) return -1;
      return Math.max(0, existing.expiresAt - Date.now());
    },
  };
}

function createHarness(redis: TelegramRateLimitRedis) {
  const encryptedToken = encryptSecret('123456:TEST_BOT_TOKEN', testEnv);
  const messages = new Map<string, Record<string, unknown>>();
  const sentCalls: Array<{ chatId: string; text: string }> = [];
  let seq = 0;

  const prismaMock = {
    channelAccount: {
      findFirst: async () => ({
        id: CHANNEL_ID,
        botTokenEncrypted: encryptedToken,
      }),
    },
    message: {
      findFirst: async ({ where }: { where: { id: string } }) => messages.get(where.id) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const prev = messages.get(where.id) ?? {};
        const next = { ...prev, ...data };
        messages.set(where.id, next);
        return next;
      },
    },
  } as unknown as PrismaClient;

  const fetchMock: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { chat_id: string; text: string };
    sentCalls.push({ chatId: body.chat_id, text: body.text });
    seq += 1;
    return new Response(
      JSON.stringify({ ok: true, result: { message_id: seq, chat: { id: body.chat_id } } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const botClient = new TelegramBotClient({ fetchImpl: fetchMock });
  const createWorker = () =>
    new TelegramDispatchService(() => prismaMock, testEnv, botClient, {
      redisClient: redis,
      perChatIntervalMs: 0,
      globalRatePerSec: 30,
      perGroupRatePerMin: 20,
      perGroupWindowMs: 60_000,
      perGroupMaxWaitMs: 0,
    });

  const enqueueMessage = (id: string, chatId: string) => {
    messages.set(id, {
      id,
      status: 'queued',
      isInternalNote: false,
      body: `Msg ${id}`,
      conversation: {
        id: `conv-${chatId}`,
        customerId: CUST_ID,
        channel: 'Telegram',
        channelAccountId: CHANNEL_ID,
        externalContactId: chatId,
        optedOut: false,
      },
    });
  };

  return { createWorker, enqueueMessage, sentCalls };
}

describe('TG-4 Telegram Per-Group Rate Limiting (20 msg/min)', () => {
  it('allows first 20 messages per group, rate-limits the 21st, and isolates different groups & private chats', async () => {
    const redis = createInMemoryRedis();
    const { createWorker, enqueueMessage, sentCalls } = createHarness(redis);
    const worker = createWorker();

    const group1 = '-100111222333';
    const group2 = '-100444555666';
    const privateChat = '555001';

    for (let i = 1; i <= 20; i += 1) {
      const id = `g1-${i}`;
      enqueueMessage(id, group1);
      await worker.dispatchQueuedMessage(id);
    }
    expect(sentCalls.filter((s) => s.chatId === group1)).toHaveLength(20);

    // 21st message to group1 must be rate-limited
    enqueueMessage('g1-21', group1);
    await expect(worker.dispatchQueuedMessage('g1-21')).rejects.toBeInstanceOf(
      TelegramRateLimiterError
    );
    expect(sentCalls.filter((s) => s.chatId === group1)).toHaveLength(20);

    // Group 2 has its own independent 20/min budget
    enqueueMessage('g2-1', group2);
    await worker.dispatchQueuedMessage('g2-1');
    expect(sentCalls.filter((s) => s.chatId === group2)).toHaveLength(1);

    // Private chat is not subject to the group limit
    enqueueMessage('priv-1', privateChat);
    await worker.dispatchQueuedMessage('priv-1');
    expect(sentCalls.filter((s) => s.chatId === privateChat)).toHaveLength(1);
  });

  it('prevents parallel workers from exceeding 20 msg/min under concurrent sends', async () => {
    const redis = createInMemoryRedis();
    const { createWorker, enqueueMessage, sentCalls } = createHarness(redis);
    const worker1 = createWorker();
    const worker2 = createWorker();
    const groupId = '-100999888777';

    const ids = Array.from({ length: 25 }, (_, i) => `conc-${i + 1}`);
    ids.forEach((id) => enqueueMessage(id, groupId));

    const results = await Promise.allSettled(
      ids.map((id, idx) =>
        (idx % 2 === 0 ? worker1 : worker2).dispatchQueuedMessage(id)
      )
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(20);
    expect(rejected).toHaveLength(5);
    expect(sentCalls.filter((s) => s.chatId === groupId)).toHaveLength(20);
  });
});
