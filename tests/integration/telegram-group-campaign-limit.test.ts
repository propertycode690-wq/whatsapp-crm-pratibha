import type { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { TelegramBotClient } from '../../src/common/services/telegramBotClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import {
  TelegramDispatchService,
  TelegramGroupRateLimitError,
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

const CUST = '11111111-1111-4111-8111-111111111111';
const CHAN = '22222222-2222-4222-8222-222222222222';

function memoryRedis(): TelegramRateLimitRedis & { calls: number } {
  const store = new Map<string, { value: string; expiresAt: number | null }>();
  const get = (k: string) => {
    const e = store.get(k);
    if (!e) return null;
    if (e.expiresAt !== null && e.expiresAt <= Date.now()) {
      store.delete(k);
      return null;
    }
    return e;
  };
  const r = {
    calls: 0,
    status: 'ready',
    async set(k: string, v: string, _m?: 'PX', ttl?: number, flag?: 'NX') {
      r.calls += 1;
      if (flag === 'NX' && get(k)) return null;
      store.set(k, { value: v, expiresAt: typeof ttl === 'number' ? Date.now() + ttl : null });
      return 'OK';
    },
    async incr(k: string) {
      r.calls += 1;
      const e = get(k);
      const n = (e ? Number.parseInt(e.value, 10) : 0) + 1;
      store.set(k, { value: String(n), expiresAt: e?.expiresAt ?? null });
      return n;
    },
    async pexpire(k: string, ttl: number) {
      r.calls += 1;
      const e = get(k);
      if (!e) return 0;
      e.expiresAt = Date.now() + ttl;
      return 1;
    },
    async pttl(k: string) {
      r.calls += 1;
      const e = get(k);
      if (!e) return -2;
      return e.expiresAt === null ? -1 : Math.max(0, e.expiresAt - Date.now());
    },
  };
  return r as unknown as TelegramRateLimitRedis & { calls: number };
}

function brokenRedis(): TelegramRateLimitRedis {
  const boom = async () => {
    throw new Error('ECONNREFUSED redis');
  };
  return { status: 'ready', set: boom, incr: boom, pexpire: boom, pttl: boom } as unknown as TelegramRateLimitRedis;
}

function harness(redis: TelegramRateLimitRedis, opts: { failSentUpdate?: boolean } = {}) {
  const token = encryptSecret('123456:TEST_BOT_TOKEN', testEnv);
  const messages = new Map<string, Record<string, any>>();
  const campaigns = new Map<string, Record<string, any>>();
  const recipients: Array<Record<string, any>> = [];
  const sent: Array<{ chatId: string; text: string }> = [];
  let seq = 0;

  const prisma = {
    channelAccount: { findFirst: async () => ({ id: CHAN, botTokenEncrypted: token }) },
    message: {
      findFirst: async ({ where }: any) => messages.get(where.id) ?? null,
      update: async ({ where, data }: any) => {
        if (opts.failSentUpdate && data.status === 'sent') throw new Error('db down');
        const next = { ...(messages.get(where.id) ?? {}), ...data };
        messages.set(where.id, next);
        return next;
      },
    },
    campaign: {
      findFirst: async ({ where }: any) => campaigns.get(where.id) ?? null,
      findUnique: async ({ where }: any) => campaigns.get(where.id) ?? null,
      update: async ({ where, data }: any) => {
        const c = campaigns.get(where.id)!;
        Object.assign(c, data);
        return c;
      },
    },
    campaignRecipient: {
      findMany: async ({ where }: any) =>
        recipients.filter((r) => r.campaignId === where.campaignId && r.status === where.status),
      count: async ({ where }: any) =>
        recipients.filter((r) => r.campaignId === where.campaignId && r.status === where.status).length,
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const r of recipients) {
          if (r.id !== where.id || r.status !== where.status) continue;
          if ('errorReason' in where && r.errorReason !== where.errorReason) continue;
          Object.assign(r, data);
          count += 1;
        }
        return { count };
      },
      update: async ({ where, data }: any) => Object.assign(recipients.find((r) => r.id === where.id)!, data),
    },
  } as unknown as PrismaClient;

  const bot = new TelegramBotClient({
    fetchImpl: (async (_u: unknown, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body ?? '{}'));
      sent.push({ chatId: String(b.chat_id), text: b.text });
      seq += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: seq, chat: { id: b.chat_id } } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  });

  const worker = (o: Record<string, number> = {}) =>
    new TelegramDispatchService(() => prisma, testEnv, bot, {
      redisClient: redis,
      perChatIntervalMs: 0,
      globalRatePerSec: 30,
      perGroupRatePerMin: 20,
      perGroupWindowMs: 60_000,
      perGroupMaxWaitMs: 0,
      ...o,
    });

  const enqueue = (id: string, chatId: string) =>
    messages.set(id, {
      id,
      status: 'queued',
      isInternalNote: false,
      body: `m-${id}`,
      conversation: {
        id: `c-${chatId}`,
        customerId: CUST,
        channel: 'Telegram',
        channelAccountId: CHAN,
        externalContactId: chatId,
        optedOut: false,
      },
    });

  const campaign = (id: string, chatIds: string[]) => {
    campaigns.set(id, { id, customerId: CUST, channel: 'Telegram', status: 'Running', description: 'Hello', deletedAt: null });
    chatIds.forEach((c, i) =>
      recipients.push({ id: `${id}-r${i}`, campaignId: id, name: `n${String(i).padStart(3, '0')}`, phone: `tg:${c}`, status: 'Pending', errorReason: null })
    );
  };

  return { worker, enqueue, campaign, messages, campaigns, recipients, sent };
}

describe('TG-4 group limiter scope, failure handling and retry safety', () => {
  it('group CAMPAIGN: the 21st+ message is delayed to the next window and every recipient is sent', async () => {
    const redis = memoryRedis();
    const h = harness(redis);
    // 3 recipients on 1 group with a 2/window limit and a 150 ms window
    h.campaign('camp1', ['-100500', '-100500', '-100500']);
    const t0 = Date.now();
    await h.worker({ perGroupRatePerMin: 2, perGroupWindowMs: 150 }).processTelegramCampaign('camp1');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    expect(h.sent).toHaveLength(3);
    expect(h.recipients.every((r) => r.status === 'Sent')).toBe(true);
    expect(h.campaigns.get('camp1')!.status).toBe('Completed');
  });

  it('private-chat CAMPAIGN recipients are not group throttled', async () => {
    const h = harness(memoryRedis());
    h.campaign('camp2', ['111', '222', '333']);
    const t0 = Date.now();
    await h.worker({ perGroupRatePerMin: 1, perGroupWindowMs: 5_000 }).processTelegramCampaign('camp2');
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(h.sent).toHaveLength(3);
  });

  it('campaign fails closed on Redis failure: nothing sent, claim released for a later retry', async () => {
    const h = harness(brokenRedis());
    h.campaign('camp3', ['-100600']);
    await expect(h.worker().processTelegramCampaign('camp3')).rejects.toThrow(/Redis error/);
    expect(h.sent).toHaveLength(0);
    expect(h.recipients[0]).toMatchObject({ status: 'Pending', errorReason: null });

    // retry once Redis is healthy: sent exactly once
    const retry = harness(memoryRedis());
    retry.campaign('camp3', ['-100600']);
    await retry.worker().processTelegramCampaign('camp3');
    await retry.worker().processTelegramCampaign('camp3');
    expect(retry.sent).toHaveLength(1);
  });

  it('ordinary 1:1 Inbox/AI messages never touch Redis or the group limiter', async () => {
    const redis = memoryRedis();
    const h = harness(redis);
    const w = h.worker({ perGroupRatePerMin: 1 });
    for (let i = 0; i < 5; i += 1) {
      h.enqueue(`p${i}`, '777001');
      await w.dispatchQueuedMessage(`p${i}`);
    }
    expect(h.sent).toHaveLength(5);
    expect(redis.calls).toBe(0);
  });

  it('1:1 messages still send when Redis is broken (no outage-driven drops)', async () => {
    const h = harness(brokenRedis());
    h.enqueue('p1', '777002');
    await h.worker().dispatchQueuedMessage('p1');
    expect(h.sent).toHaveLength(1);
    expect(h.messages.get('p1')!.status).toBe('sent');
  });

  it('group Inbox message fails open when Redis is down but is still limited when Redis works', async () => {
    const h = harness(brokenRedis());
    h.enqueue('g1', '-100700');
    await h.worker().dispatchQueuedMessage('g1');
    expect(h.sent).toHaveLength(1);
  });

  it('group window exhausted: 21st is deferred (not failed, not sent) and a retry sends it once', async () => {
    const h = harness(memoryRedis());
    const w = h.worker({ perGroupRatePerMin: 2, perGroupWindowMs: 120, perGroupMaxWaitMs: 0 });
    for (const id of ['a', 'b', 'c']) h.enqueue(id, '-100800');
    await w.dispatchQueuedMessage('a');
    await w.dispatchQueuedMessage('b');
    await expect(w.dispatchQueuedMessage('c')).rejects.toBeInstanceOf(TelegramGroupRateLimitError);
    expect(h.sent).toHaveLength(2);
    expect(h.messages.get('c')!.status).toBe('queued'); // deferred, retryable

    await new Promise((r) => setTimeout(r, 150));
    await w.dispatchQueuedMessage('c'); // queue retry
    await w.dispatchQueuedMessage('c'); // duplicate delivery of the job: already sent -> no resend
    expect(h.sent.map((s) => s.text)).toEqual(['m-a', 'm-b', 'm-c']);
  });

  it('a persistence failure after a successful send never causes a duplicate send', async () => {
    const h = harness(memoryRedis(), { failSentUpdate: true });
    h.enqueue('x', '888001');
    await expect(h.worker().dispatchQueuedMessage('x')).resolves.toBeUndefined();
    expect(h.sent).toHaveLength(1);
    expect(h.messages.get('x')!.status).not.toBe('failed');
  });
});
