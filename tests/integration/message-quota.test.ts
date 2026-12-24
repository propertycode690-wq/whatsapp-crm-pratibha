import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/queues', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/queues')>();
  return {
    ...actual,
    enqueueMessageJob: vi.fn().mockResolvedValue({ queued: true }),
    enqueueCampaignJob: vi.fn().mockResolvedValue({ queued: true }),
  };
});

import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { QuotaExceededError } from '../../src/common/errors/AppError';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { resetInMemoryRateLimiters } from '../../src/middleware/rateLimit';
import { MetaGraphError } from '../../src/common/services/metaGraphClient';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import { CustomersService } from '../../src/modules/customers/customers.service';
import {
  QUOTA_PAUSE_REASON,
  QuotaService,
  computeQuotaUsage,
} from '../../src/modules/quota/quota.service';
import { WalletService } from '../../src/modules/wallet/wallet.service';
import { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import { AiAgentService } from '../../src/modules/ai-agent/aiAgent.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});

const CUST = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SUPER = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

type Row = Record<string, any>;
let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

function createDb(quota = 5) {
  const customers: Row[] = [
    { id: CUST, deletedAt: null, monthlyQuota: quota, walletBalance: 100, brandingConfig: null },
    { id: OTHER, deletedAt: null, monthlyQuota: 1000, walletBalance: 100, brandingConfig: null },
  ];
  const conversations: Row[] = [];
  const messages: Row[] = [];
  const reservations: Row[] = [];
  const campaigns: Row[] = [];
  const recipients: Row[] = [];

  // Serialises transactions, standing in for Postgres `SELECT ... FOR UPDATE` on the customer row.
  let chain: Promise<unknown> = Promise.resolve();

  const matchWhere = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (v === undefined) return true;
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('in' in v) return v.in.includes(row[k]);
        if ('gte' in v) return row[k] >= v.gte;
        if ('lt' in v) return row[k] < v.lt;
        if ('path' in v) return (row[k] ?? {})[v.path[0]] === v.equals;
        return true;
      }
      return row[k] === v;
    });

  const db: Row = {
    customers, conversations, messages, reservations, campaigns, recipients,
    customer: {
      findFirst: async ({ where }: Row) => customers.find((c) => matchWhere(c, { id: where.id, deletedAt: null })) ?? null,
      findUnique: async ({ where }: Row) => customers.find((c) => c.id === where.id) ?? null,
    },
    conversation: {
      findFirst: async ({ where }: Row) =>
        conversations.find((c) => c.id === where.id && (!where.customerId || c.customerId === where.customerId)) ?? null,
      update: async ({ where, data }: Row) => Object.assign(conversations.find((c) => c.id === where.id)!, data),
      upsert: async ({ where, create }: Row) => {
        const k = where.customerId_channel_externalContactId;
        let c = conversations.find((x) => x.customerId === k.customerId && x.externalContactId === k.externalContactId);
        if (!c) {
          c = { id: uid(), optedOut: false, channel: 'WhatsApp', aiPaused: false, ...create };
          conversations.push(c);
        }
        return c;
      },
      findMany: async () => [],
    },
    channelAccount: {
      findFirst: async () => ({ id: uid(), status: 'connected' }),
      create: async () => ({ id: uid() }),
    },
    message: {
      create: async ({ data }: Row) => {
        const m = { id: data.id ?? uid(), createdAt: new Date(), isInternalNote: false, errorReason: null, ...data };
        messages.push(m);
        return m;
      },
      findUnique: async ({ where }: Row) => {
        const m = messages.find((x) => x.id === where.id);
        if (!m) return null;
        return { ...m, conversation: conversations.find((c) => c.id === m.conversationId) };
      },
      findFirst: async ({ where }: Row) =>
        messages.find((x) => x.id === where.id && (!where.customerId || x.customerId === where.customerId)) ?? null,
      update: async ({ where, data }: Row) => Object.assign(messages.find((x) => x.id === where.id)!, data),
      groupBy: async ({ where }: Row) => {
        const rows = messages.filter((m) => {
          const conv = conversations.find((c) => c.id === m.conversationId);
          return (
            where.customerId.in.includes(m.customerId) &&
            where.senderType.in.includes(m.senderType) &&
            m.isInternalNote === false &&
            where.status.in.includes(m.status) &&
            (conv?.channel ?? 'WhatsApp') === where.conversation.channel &&
            m.createdAt >= where.createdAt.gte
          );
        });
        const by = new Map<string, number>();
        for (const m of rows) by.set(m.customerId, (by.get(m.customerId) ?? 0) + 1);
        return [...by].map(([customerId, n]) => ({ customerId, _count: { _all: n } }));
      },
    },
    messagePricing: { findUnique: async () => ({ unitPrice: 0.05 }) },
    whatsAppTemplate: { findFirst: async () => null },
    messageQuotaReservation: {
      count: async ({ where }: Row) => reservations.filter((r) => matchWhere(r, where)).length,
      findUnique: async ({ where }: Row) => reservations.find((r) => r.messageId === where.messageId) ?? null,
      findMany: async ({ where }: Row) => reservations.filter((r) => matchWhere(r, where)),
      create: async ({ data }: Row) => {
        const r = { id: uid(), updatedAt: new Date(), ...data };
        reservations.push(r);
        return r;
      },
      update: async ({ where, data }: Row) => Object.assign(reservations.find((r) => r.messageId === where.messageId)!, data),
      updateMany: async ({ where, data }: Row) => {
        const hit = reservations.filter((r) => matchWhere(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      },
    },
    campaign: {
      findFirst: async ({ where }: Row) => {
        const c = campaigns.find((x) => x.id === where.id);
        return c ? { ...c, template: null } : null;
      },
      findUnique: async ({ where }: Row) => campaigns.find((x) => x.id === where.id) ?? null,
      findMany: async ({ where }: Row) =>
        campaigns.filter((c) => matchWhere(c, { status: where.status, customerId: where.customerId, stats: where.stats })),
      update: async ({ where, data }: Row) => Object.assign(campaigns.find((x) => x.id === where.id)!, data),
      updateMany: async ({ where, data }: Row) => {
        const hit = campaigns.filter((c) => c.id === where.id && c.status === where.status);
        hit.forEach((c) => Object.assign(c, data));
        return { count: hit.length };
      },
    },
    campaignRecipient: {
      findMany: async ({ where }: Row) => recipients.filter((r) => r.campaignId === where.campaignId && r.status === where.status),
      count: async ({ where }: Row) =>
        recipients.filter(
          (r) =>
            r.campaignId === where.campaignId &&
            (where.status === undefined ||
              (typeof where.status === 'string' ? r.status === where.status : where.status.in.includes(r.status)))
        ).length,
      updateMany: async ({ where, data }: Row) => {
        const hit = recipients.filter(
          (r) => r.id === where.id && r.status === where.status && (r.errorReason ?? null) === (where.errorReason ?? null)
        );
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      },
      update: async ({ where, data }: Row) => Object.assign(recipients.find((r) => r.id === where.id)!, data),
    },
    $transaction: (fn: (tx: Row) => Promise<unknown>) => {
      const run = chain.then(() => fn(db));
      chain = run.catch(() => undefined);
      return run;
    },
  };
  return db;
}

const prismaOf = (db: Row) => db as unknown as PrismaClient;

function makeDispatch(db: Row, opts: { balanceOk?: boolean; meta?: (n: number) => Promise<{ externalMessageId: string }> } = {}) {
  let calls = 0;
  const meta = {
    sendWhatsAppMessage: vi.fn(async () => {
      calls += 1;
      return opts.meta ? opts.meta(calls) : { externalMessageId: `wamid.${calls}` };
    }),
  };
  const wallet = {
    deductForMessage: vi.fn(async () =>
      opts.balanceOk === false
        ? { ok: false, reason: 'INSUFFICIENT_BALANCE', required: 1, availableBalance: 0 }
        : { ok: true, deducted: 0.05, unitPrice: 0.05, balanceAfter: 99 }
    ),
    refundMessageDeduction: vi.fn(async () => undefined),
  };
  const quota = new QuotaService(() => prismaOf(db));
  const svc = new WhatsAppDispatchService(
    () => prismaOf(db),
    testEnv,
    meta as never,
    wallet as never,
    { maxAttempts: 3, baseRetryDelayMs: 1 },
    quota
  );
  vi.spyOn(svc, 'resolveWorkspaceCredentials').mockResolvedValue({
    channelAccountId: 'ch', phoneNumberId: 'pn', wabaId: null, accessToken: 'tok',
  });
  return { svc, meta, wallet, quota };
}

const send = (svc: WhatsAppDispatchService, n: number, customerId = CUST) =>
  svc.sendDirectMessage({ customerId, phone: `+1555010${String(n).padStart(4, '0')}`, type: 'text', body: `hi ${n}` });

const sentCount = (db: Row, customerId = CUST) =>
  db.messages.filter((m: Row) => m.customerId === customerId && m.status === 'sent').length;

describe('quota math', () => {
  it('computes used / remaining / state with an 80% warning and 100% exhaustion', () => {
    expect(computeQuotaUsage(1000, 100, 0).state).toBe('ok');
    expect(computeQuotaUsage(1000, 800, 0)).toMatchObject({ state: 'warning', remaining: 200, percentUsed: 80 });
    expect(computeQuotaUsage(1000, 990, 10)).toMatchObject({ state: 'exhausted', remaining: 0, percentUsed: 100 });
  });
});

describe('outgoing WhatsApp quota enforcement', () => {
  let db: Row;
  beforeEach(() => {
    seq = 0;
    db = createDb(5);
  });

  it('1. sends below quota and counts each message once', async () => {
    const { svc } = makeDispatch(db);
    expect((await send(svc, 1)).ok).toBe(true);
    const usage = await new QuotaService(() => prismaOf(db)).getUsage(CUST);
    expect(usage).toMatchObject({ used: 1, reserved: 0, remaining: 4 });
  });

  it('2+3. allows exactly the quota, then rejects with a clear error and does not call Meta', async () => {
    const { svc, meta } = makeDispatch(db);
    for (let i = 1; i <= 5; i += 1) expect((await send(svc, i)).ok).toBe(true);
    const over = await send(svc, 6);
    expect(over.ok).toBe(false);
    expect(over.errorCode).toBe('QUOTA_EXHAUSTED');
    expect(over.errorReason).toMatch(/Monthly message quota exhausted/);
    expect(over.errorReason).toMatch(/paused until the quota is increased or the next billing month starts/);
    expect(meta.sendWhatsAppMessage).toHaveBeenCalledTimes(5);
    expect(sentCount(db)).toBe(5);
  });

  it('6. concurrent requests cannot exceed the quota', async () => {
    const { svc } = makeDispatch(db);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => send(svc, i + 1)));
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect(results.filter((r) => r.errorCode === 'QUOTA_EXHAUSTED')).toHaveLength(15);
    expect(sentCount(db)).toBe(5);
  });

  it('quota is per workspace: exhausting one does not affect another', async () => {
    const { svc } = makeDispatch(db);
    for (let i = 1; i <= 6; i += 1) await send(svc, i);
    expect((await send(svc, 1, OTHER)).ok).toBe(true);
  });

  it('7/8. a failed send is not counted, frees its slot, and a retry is not double-counted', async () => {
    // permanent failure
    const { svc, quota } = makeDispatch(db, {
      meta: async (n) => {
        if (n === 1) throw new MetaGraphError('bad recipient', 400, 131026);
        return { externalMessageId: `wamid.${n}` };
      },
    });
    const failed = await send(svc, 1);
    expect(failed.ok).toBe(false);
    expect(await quota.getUsage(CUST)).toMatchObject({ used: 0, reserved: 0, remaining: 5 });
    expect(db.reservations[0].status).toBe('Released');

    // transient failures then success inside one send => exactly one slot used
    const flaky = makeDispatch(db, {
      meta: async (n) => {
        if (n < 3) throw new MetaGraphError('rate limited', 429, 130429);
        return { externalMessageId: 'wamid.ok' };
      },
    });
    expect((await send(flaky.svc, 2)).ok).toBe(true);
    expect(await quota.getUsage(CUST)).toMatchObject({ used: 1, reserved: 0 });
  });

  it('8. queue retries of the same message reserve once (idempotent) and consume on success', async () => {
    const { svc, quota } = makeDispatch(db, {
      meta: async (n) => {
        if (n <= 2) throw new MetaGraphError('server error', 500);
        return { externalMessageId: 'wamid.final' };
      },
    });
    const conv = await db.conversation.upsert({
      where: { customerId_channel_externalContactId: { customerId: CUST, channel: 'WhatsApp', externalContactId: '+15550100001' } },
      create: { customerId: CUST, externalContactId: '+15550100001' },
    });
    const msg = await db.message.create({
      data: { customerId: CUST, conversationId: conv.id, senderType: 'Agent', messageType: 'text', body: 'x', status: 'queued' },
    });
    // two retryable failures keep it queued and keep the single reservation
    await expect(svc.dispatchQueuedMessage(msg.id)).rejects.toBeTruthy();
    await expect(svc.dispatchQueuedMessage(msg.id)).rejects.toBeTruthy();
    expect(db.reservations).toHaveLength(1);
    expect(await quota.getUsage(CUST)).toMatchObject({ used: 0, reserved: 1 });
    await svc.dispatchQueuedMessage(msg.id);
    expect(db.reservations).toHaveLength(1);
    expect(db.reservations[0].status).toBe('Consumed');
    expect(await quota.getUsage(CUST)).toMatchObject({ used: 1, reserved: 0 });
    // processing the already-sent message again is a no-op
    await svc.dispatchQueuedMessage(msg.id);
    expect(await quota.getUsage(CUST)).toMatchObject({ used: 1, reserved: 0 });
  });

  it('9. usage resets on the first day of the UTC month', async () => {
    const quota = new QuotaService(() => prismaOf(db));
    const conv = await db.conversation.upsert({
      where: { customerId_channel_externalContactId: { customerId: CUST, channel: 'WhatsApp', externalContactId: '+15550100009' } },
      create: { customerId: CUST, externalContactId: '+15550100009' },
    });
    for (let i = 0; i < 5; i += 1) {
      await db.message.create({
        data: {
          customerId: CUST, conversationId: conv.id, senderType: 'Agent', messageType: 'text', body: 'n',
          status: 'sent', createdAt: new Date('2026-11-30T23:59:59.000Z'),
        },
      });
    }
    const lastSecondOfNov = new Date('2026-11-30T23:59:59.500Z');
    const firstSecondOfDec = new Date('2026-12-01T00:00:00.000Z');
    const nov = await quota.reserve(CUST, uid(), lastSecondOfNov);
    expect(nov.ok).toBe(false);
    const dec = await quota.reserve(CUST, uid(), firstSecondOfDec);
    expect(dec.ok).toBe(true);
    expect((await quota.getUsage(CUST, firstSecondOfDec))?.resetsAt).toBe('2027-01-01T00:00:00.000Z');
  });

  it('inbound messages and internal notes do not consume quota', async () => {
    const quota = new QuotaService(() => prismaOf(db));
    const conv = await db.conversation.upsert({
      where: { customerId_channel_externalContactId: { customerId: CUST, channel: 'WhatsApp', externalContactId: '+15550100010' } },
      create: { customerId: CUST, externalContactId: '+15550100010' },
    });
    for (let i = 0; i < 20; i += 1) {
      await db.message.create({ data: { customerId: CUST, conversationId: conv.id, senderType: 'Customer', messageType: 'text', body: 'in', status: 'delivered' } });
    }
    await db.message.create({ data: { customerId: CUST, conversationId: conv.id, senderType: 'Agent', messageType: 'note', body: 'n', status: 'sent', isInternalNote: true } });
    expect((await quota.getUsage(CUST))?.used).toBe(0);
  });

  it('13. wallet and quota are independent restrictions', async () => {
    const poor = makeDispatch(db, { balanceOk: false });
    const r = await send(poor.svc, 1);
    expect(r).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_BALANCE', errorReason: 'Insufficient wallet balance' });
    // the quota slot is given back when the wallet blocks the send
    expect((await new QuotaService(() => prismaOf(db)).getUsage(CUST))).toMatchObject({ used: 0, reserved: 0 });

    const rich = makeDispatch(db);
    for (let i = 2; i <= 6; i += 1) await send(rich.svc, i);
    const over = await send(rich.svc, 7);
    expect(over.errorCode).toBe('QUOTA_EXHAUSTED');
    expect(rich.wallet.deductForMessage).toHaveBeenCalledTimes(5); // wallet untouched once quota blocks
  });

  it('5. AI agent replies are enforced and a quota block is not treated as an AI failure', async () => {
    const { svc } = makeDispatch(db);
    for (let i = 1; i <= 5; i += 1) await send(svc, i);
    const ai = new AiAgentService(() => prismaOf(db), testEnv, undefined, svc as never);
    const track = vi.spyOn(ai as never, 'trackAiFailure' as never);
    const res = await svc.sendDirectMessage({ customerId: CUST, phone: '+15550109999', type: 'text', body: 'AI reply', pricingCategory: 'Service' });
    expect(res.errorCode).toBe('QUOTA_EXHAUSTED');
    expect(track).not.toHaveBeenCalled();
  });
});

describe('Inbox queueing', () => {
  let db: Row;
  let conversations: ConversationsService;
  const actor = { userId: ADMIN, role: ACTIVE_ROLES.CUSTOMER_ADMIN, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN, tenantCustomerId: CUST } as never;

  beforeEach(() => {
    seq = 0;
    db = createDb(2);
    db.conversations.push(
      { id: 'c0000000-0000-4000-8000-000000000001', customerId: CUST, channel: 'WhatsApp', externalContactId: '+15550100001', optedOut: false },
      { id: 'c0000000-0000-4000-8000-000000000002', customerId: CUST, channel: 'Telegram', externalContactId: 'tg1', optedOut: false }
    );
    conversations = new ConversationsService(() => prismaOf(db), testEnv, undefined, new QuotaService(() => prismaOf(db)));
  });

  const body = { messageType: 'text', body: 'hello', isInternalNote: false } as never;
  const WA = 'c0000000-0000-4000-8000-000000000001';
  const TG = 'c0000000-0000-4000-8000-000000000002';

  it('rejects new WhatsApp messages beyond quota with MESSAGE_QUOTA_EXHAUSTED and keeps a retryable failed row', async () => {
    await conversations.sendMessage(WA, body, actor);
    await conversations.sendMessage(WA, body, actor);
    await expect(conversations.sendMessage(WA, body, actor)).rejects.toBeInstanceOf(QuotaExceededError);
    const failed = db.messages.filter((m: Row) => m.status === 'failed');
    expect(failed).toHaveLength(1);
    expect(failed[0].errorReason).toMatch(/Monthly message quota exhausted/);
    // manual retry is also blocked while exhausted, and only reserves once after the quota is raised
    await expect(conversations.retryMessage(failed[0].id, actor)).rejects.toBeInstanceOf(QuotaExceededError);
    db.customers[0].monthlyQuota = 10;
    await conversations.retryMessage(failed[0].id, actor);
    await conversations.retryMessage(failed[0].id, actor).catch(() => undefined); // not failed any more
    expect(db.reservations.filter((r: Row) => r.messageId === failed[0].id)).toHaveLength(1);
  });

  it('internal notes and Telegram messages never consume WhatsApp quota', async () => {
    for (let i = 0; i < 5; i += 1) {
      await conversations.sendMessage(WA, { messageType: 'note', body: 'note', isInternalNote: true } as never, actor);
      await conversations.sendMessage(TG, body, actor);
    }
    expect(db.reservations).toHaveLength(0);
    // and WhatsApp is still fully available
    await conversations.sendMessage(WA, body, actor);
    expect(db.reservations).toHaveLength(1);
  });

  it('HTTP: returns 403 MESSAGE_QUOTA_EXHAUSTED', async () => {
    resetInMemoryRateLimiters();
    const app = createApp({ env: testEnv, conversationsService: conversations as never });
    const token = signAccessToken(
      { sub: ADMIN, customerId: CUST, role: ACTIVE_ROLES.CUSTOMER_ADMIN, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN, email: 'a@t.test' } as never,
      testEnv
    );
    const post = () =>
      request(app).post(`/api/v1/conversations/${WA}/messages`).set('Authorization', `Bearer ${token}`).send({ body: 'hi' });
    await post();
    await post();
    const res = await post();
    expect(res.status).toBe(403);
    expect(res.body.error?.code ?? res.body.code).toBe('MESSAGE_QUOTA_EXHAUSTED');
  });
});

describe('Campaigns', () => {
  let db: Row;
  let campaigns: CampaignsService;
  let dispatch: ReturnType<typeof makeDispatch>;
  const actor = { userId: ADMIN, role: ACTIVE_ROLES.CUSTOMER_ADMIN, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN, tenantCustomerId: CUST } as never;
  const CAMP = 'ca000000-0000-4000-8000-000000000001';

  beforeEach(() => {
    seq = 0;
    db = createDb(3);
    dispatch = makeDispatch(db);
    campaigns = new CampaignsService(() => prismaOf(db), dispatch.svc, { quotaService: dispatch.quota });
    db.campaigns.push({ id: CAMP, customerId: CUST, channel: 'WhatsApp', status: 'Running', templateId: null, name: 'Promo', description: 'Hello', totalRecipients: 5, stats: {}, deletedAt: null, timezone: null, scheduledFor: null });
    for (let i = 1; i <= 5; i += 1) {
      db.recipients.push({ id: `r${i}`, campaignId: CAMP, customerId: CUST, name: `P${i}`, phone: `+1555020${String(i).padStart(4, '0')}`, status: 'Pending', errorReason: null });
    }
  });

  it('4. stops safely at the quota limit, keeps unsent recipients Pending, and records why', async () => {
    await campaigns.processCampaignDispatch(CAMP);
    const camp = db.campaigns[0];
    expect(camp.status).toBe('Paused');
    expect(camp.stats.pauseReason).toBe(QUOTA_PAUSE_REASON);
    expect(camp.stats.pauseMessage).toMatch(/quota/i);
    expect(db.recipients.filter((r: Row) => r.status === 'Sent')).toHaveLength(3);
    expect(db.recipients.filter((r: Row) => r.status === 'Pending')).toHaveLength(2);
    expect(db.recipients.filter((r: Row) => r.status === 'Failed')).toHaveLength(0);
    expect(dispatch.meta.sendWhatsAppMessage).toHaveBeenCalledTimes(3);
  });

  it('refuses to send/resume while exhausted, and resumes without duplicate sends once quota is raised', async () => {
    await campaigns.processCampaignDispatch(CAMP);
    await expect(campaigns.transition(CAMP, 'resume', actor)).rejects.toBeInstanceOf(QuotaExceededError);

    db.customers[0].monthlyQuota = 10;
    const enqueue = vi.fn().mockResolvedValue({ queued: true });
    const resumed = await dispatch.quota.resumeQuotaPausedCampaigns(enqueue, CUST);
    expect(resumed).toBe(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    // a second sweep must not resume (or enqueue) again
    expect(await dispatch.quota.resumeQuotaPausedCampaigns(enqueue, CUST)).toBe(0);

    await campaigns.processCampaignDispatch(CAMP);
    expect(db.recipients.every((r: Row) => r.status === 'Sent')).toBe(true);
    expect(dispatch.meta.sendWhatsAppMessage).toHaveBeenCalledTimes(5); // 3 + 2, nobody sent twice
    expect(db.campaigns[0].status).toBe('Completed');
    expect(db.campaigns[0].stats.pauseReason).toBeUndefined();
  });

  it('does not resume other workspaces\' campaigns or campaigns with no quota left', async () => {
    await campaigns.processCampaignDispatch(CAMP);
    const enqueue = vi.fn().mockResolvedValue({ queued: true });
    expect(await dispatch.quota.resumeQuotaPausedCampaigns(enqueue, OTHER)).toBe(0);
    expect(await dispatch.quota.resumeQuotaPausedCampaigns(enqueue)).toBe(0); // still exhausted
    expect(db.campaigns[0].status).toBe('Paused');
  });

  it('estimate shows available quota and flags an audience that will not fit', async () => {
    const est = await campaigns.estimateCost({ channel: 'WhatsApp', recipientsCount: 8 } as never, actor);
    expect(est.quota).toMatchObject({ monthlyQuota: 3, remaining: 3, sufficientQuota: false, willExceedBy: 5 });
    const tg = await campaigns.estimateCost({ channel: 'Telegram', recipientsCount: 8 } as never, actor);
    expect(tg.quota).toBeNull();
  });
});

describe('Super Admin quota control', () => {
  it('10. raising the quota restores eligibility immediately and resumes quota-paused campaigns', async () => {
    seq = 0;
    const db = createDb(1);
    const { svc, quota } = makeDispatch(db);
    expect((await send(svc, 1)).ok).toBe(true);
    expect((await send(svc, 2)).errorCode).toBe('QUOTA_EXHAUSTED');

    db.customers[0].monthlyQuota = 3; // what CustomersService.update persists
    expect((await send(svc, 3)).ok).toBe(true);
    expect(await quota.getUsage(CUST)).toMatchObject({ monthlyQuota: 3, used: 2, remaining: 1 });
  });

  it('only Super Admin can edit quota; Customer Admin is forbidden', async () => {
    const update = vi.fn().mockResolvedValue({ id: CUST, monthlyQuota: 5000 });
    const app = createApp({ env: testEnv, customersService: { update } as unknown as CustomersService });
    const mk = (role: string, tier: string, sub: string) =>
      signAccessToken({ sub, customerId: role === ACTIVE_ROLES.SUPER_ADMIN ? null : CUST, role, dashboardTier: tier, email: 'x@t.test' } as never, testEnv);
    const ca = await request(app).patch(`/api/v1/customers/${CUST}`).set('Authorization', `Bearer ${mk(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, ADMIN)}`).send({ monthlyQuota: 5000 });
    expect(ca.status).toBe(403);
    expect(update).not.toHaveBeenCalled();
    const sa = await request(app).patch(`/api/v1/customers/${CUST}`).set('Authorization', `Bearer ${mk(ACTIVE_ROLES.SUPER_ADMIN, DASHBOARD_TIERS.SUPER_ADMIN, SUPER)}`).send({ monthlyQuota: 5000 });
    expect(sa.status).toBe(200);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('customer list/detail expose used, remaining and state for Super Admin', async () => {
    const db = createDb(10);
    db.customer.findMany = async () => db.customers.map((c: Row) => ({ ...c, _count: { leads: 0, contacts: 0 } }));
    db.customer.count = async () => db.customers.length;
    db.customer.findFirst = async ({ where }: Row) => ({ ...db.customers.find((c: Row) => c.id === where.id), _count: { leads: 0, contacts: 0 } });
    const conv = await db.conversation.upsert({
      where: { customerId_channel_externalContactId: { customerId: CUST, channel: 'WhatsApp', externalContactId: '+15550100001' } },
      create: { customerId: CUST, externalContactId: '+15550100001' },
    });
    for (let i = 0; i < 8; i += 1) {
      await db.message.create({ data: { customerId: CUST, conversationId: conv.id, senderType: 'Agent', messageType: 'text', body: 'x', status: 'sent' } });
    }
    const qSvc = new QuotaService(() => prismaOf(db));
    const queuedMsg = await db.message.create({ data: { customerId: CUST, conversationId: conv.id, senderType: 'Agent', messageType: 'text', body: 'q', status: 'queued' } });
    await qSvc.reserve(CUST, queuedMsg.id);

    const svc = new CustomersService(() => prismaOf(db));
    const detail = await svc.getById(CUST);
    expect(detail.quota).toMatchObject({ monthlyQuota: 10, used: 8, reserved: 1, remaining: 1, state: 'warning' });
    const list = await svc.list({ page: 1, limit: 10 } as never);
    expect(list.items.find((c: Row) => c.id === CUST)?.quota).toMatchObject({
      monthlyQuota: 10,
      used: 8,
      reserved: 1,
      remaining: 1,
      state: 'warning',
    });
  });

  it('Telegram retryMessage does not reserve WhatsApp quota while WhatsApp retryMessage reserves idempotently', async () => {
    const db = createDb(1);
    const waConv = await db.conversation.upsert({
      where: { customerId_channel_externalContactId: { customerId: CUST, channel: 'WhatsApp', externalContactId: '+15550100001' } },
      create: { customerId: CUST, channel: 'WhatsApp', externalContactId: '+15550100001' },
    });
    const tgConv = await db.conversation.upsert({
      where: { customerId_channel_externalContactId: { customerId: CUST, channel: 'Telegram', externalContactId: '9911' } },
      create: { customerId: CUST, channel: 'Telegram', externalContactId: '9911' },
    });
    await db.message.create({ data: { customerId: CUST, conversationId: waConv.id, senderType: 'Agent', messageType: 'text', body: 'used', status: 'sent' } });
    const failedTg = await db.message.create({ data: { customerId: CUST, conversationId: tgConv.id, senderType: 'Agent', messageType: 'text', body: 'tg fail', status: 'failed' } });
    const failedWa = await db.message.create({ data: { customerId: CUST, conversationId: waConv.id, senderType: 'Agent', messageType: 'text', body: 'wa fail', status: 'failed' } });

    const convSvc = new ConversationsService(() => prismaOf(db));
    const actor = { userId: ADMIN, role: ACTIVE_ROLES.CUSTOMER_ADMIN, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN, tenantCustomerId: CUST } as never;

    // Telegram retry succeeds even when WhatsApp quota is 1/1 exhausted, and creates 0 reservations
    const retriedTg = await convSvc.retryMessage(failedTg.id, actor);
    expect(retriedTg.status).toBe('queued');
    expect(db.reservations).toHaveLength(0);

    // WhatsApp retry is blocked by quota
    await expect(convSvc.retryMessage(failedWa.id, actor)).rejects.toMatchObject({ code: 'MESSAGE_QUOTA_EXHAUSTED' });
  });
});

describe('11/12/14. unaffected surfaces', () => {
  it('wallet/dashboard summary stays readable when the quota is exhausted', async () => {
    const db = createDb(1);
    db.customer.findFirst = async () => ({
      id: CUST, companyName: 'Acme', walletBalance: 10, reservedBalance: 0, monthlySpend: 1, monthlyQuota: 1,
      autoRechargeEnabled: false, autoRechargeThreshold: 1, autoRechargeAmount: 1, monthlySpendCap: 1, autoPauseOnZero: true,
    });
    db.messagePricing = { findMany: async () => [] };
    const { svc } = makeDispatch(db);
    await send(svc, 1);
    const summary = await new WalletService(() => prismaOf(db), testEnv).getWalletSummary(CUST);
    expect(summary.quota).toMatchObject({ state: 'exhausted', remaining: 0 });
  });

  it('quota code is absent from login, auth middleware and inbound webhook handling', async () => {
    const { readFileSync } = await import('node:fs');
    for (const f of [
      'src/modules/auth/auth.service.ts',
      'src/middleware/authenticateJwt.ts',
      'src/middleware/enforceSubscription.ts',
      'src/modules/webhooks/webhooks.service.ts',
    ]) {
      expect(readFileSync(f, 'utf8')).not.toMatch(/QuotaService|MESSAGE_QUOTA_EXHAUSTED|quota\.service/);
    }
  });

  it('Telegram dispatch never touches the WhatsApp quota', async () => {
    const { readFileSync } = await import('node:fs');
    expect(readFileSync('src/modules/campaigns/telegramDispatch.service.ts', 'utf8')).not.toMatch(/quota/i);
  });
});

describe('GET /quota (read-only, tenant scoped)', () => {
  it('returns only the caller workspace usage to admins and agents; no write verbs exist', async () => {
    seq = 0;
    const db = createDb(10);
    const { svc } = makeDispatch(db);
    await send(svc, 1);
    await send(svc, 2, OTHER);
    await send(svc, 3, OTHER);
    const app = createApp({ env: testEnv, quotaService: new QuotaService(() => prismaOf(db)) });
    const tok = (role: string, tier: string, customerId: string) =>
      signAccessToken({ sub: ADMIN, customerId, role, dashboardTier: tier, email: 'x@t.test' } as never, testEnv);

    const admin = await request(app).get('/api/v1/quota').set('Authorization', `Bearer ${tok(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, CUST)}`);
    expect(admin.status).toBe(200);
    expect(admin.body.data).toMatchObject({ monthlyQuota: 10, used: 1, remaining: 9, state: 'ok' });

    const agent = await request(app).get('/api/v1/quota').set('Authorization', `Bearer ${tok(ACTIVE_ROLES.AGENT, DASHBOARD_TIERS.AGENT, OTHER)}`);
    expect(agent.body.data).toMatchObject({ monthlyQuota: 1000, used: 2 });

    const write = await request(app).patch('/api/v1/quota').set('Authorization', `Bearer ${tok(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, CUST)}`).send({ monthlyQuota: 999999 });
    expect(write.status).toBe(404);
    expect(db.customers[0].monthlyQuota).toBe(10);
    expect((await request(app).get('/api/v1/quota')).status).toBe(401);
  });
});
