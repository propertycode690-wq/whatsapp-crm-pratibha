import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/queues', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/queues')>();
  return { ...actual, enqueueMessageJob: vi.fn().mockResolvedValue({ queued: true }) };
});

import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import { resetInMemoryRateLimiters } from '../../src/middleware/rateLimit';
import { enqueueMessageJob } from '../../src/queues';
import { TelegramDispatchService } from '../../src/modules/campaigns/telegramDispatch.service';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import { QuotaService } from '../../src/modules/quota/quota.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars!!',
});

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ADMIN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AGENT_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const AGENT_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const AGENT_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SUPER = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

const TG_UNASSIGNED = 'c0000000-0000-4000-8000-000000000001';
const TG_MINE = 'c0000000-0000-4000-8000-000000000002';
const TG_OTHER_AGENT = 'c0000000-0000-4000-8000-000000000003';
const TG_TENANT_B = 'c0000000-0000-4000-8000-000000000004';
const WA_UNASSIGNED = 'c0000000-0000-4000-8000-000000000005';
const WA_MINE = 'c0000000-0000-4000-8000-000000000006';
const WA_OTHER_AGENT = 'c0000000-0000-4000-8000-000000000007';

type Row = Record<string, any>;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v === undefined) return true;
    if (k === 'OR') return (v as Row[]).some((w) => matches(row, w));
    if (k === 'AND') return (v as Row[]).every((w) => matches(row, w));
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('contains' in v) return String(row[k] ?? '').toLowerCase().includes(String(v.contains).toLowerCase());
      return true;
    }
    return row[k] === v;
  });
}

function createDb() {
  const conv = (id: string, customerId: string, channel: string, assignedTo: string | null, chat: string): Row => ({
    id, customerId, channel, assignedTo, externalContactId: chat, optedOut: false, aiPaused: false,
    handoverStatus: 'None', channelAccountId: null, lastMessageAt: new Date(), updatedAt: new Date(),
    lead: null, assignedUser: null, messages: [],
  });
  const conversations: Row[] = [
    conv(TG_UNASSIGNED, A, 'Telegram', null, '9001'),
    conv(TG_MINE, A, 'Telegram', AGENT_1, '9002'),
    conv(TG_OTHER_AGENT, A, 'Telegram', AGENT_2, '9003'),
    conv(TG_TENANT_B, B, 'Telegram', null, '9004'),
    conv(WA_UNASSIGNED, A, 'WhatsApp', null, '+15550100001'),
    conv(WA_MINE, A, 'WhatsApp', AGENT_1, '+15550100002'),
    conv(WA_OTHER_AGENT, A, 'WhatsApp', AGENT_2, '+15550100003'),
  ];
  const messages: Row[] = [];
  const channelAccounts: Row[] = [
    { id: 'ch-a-placeholder', customerId: A, channelType: 'Telegram', status: 'disconnected', botTokenEncrypted: null, updatedAt: new Date(1) },
    { id: 'ch-a-live', customerId: A, channelType: 'Telegram', status: 'connected', botTokenEncrypted: encryptSecret('TOKEN_A', testEnv), updatedAt: new Date(2) },
    { id: 'ch-b-live', customerId: B, channelType: 'Telegram', status: 'connected', botTokenEncrypted: encryptSecret('TOKEN_B', testEnv), updatedAt: new Date(3) },
  ];

  const db: Row = {
    conversations, messages, channelAccounts,
    conversation: {
      findMany: async ({ where }: Row) => conversations.filter((c) => matches(c, where)),
      count: async ({ where }: Row) => conversations.filter((c) => matches(c, where)).length,
      findFirst: async ({ where }: Row) => conversations.find((c) => matches(c, where)) ?? null,
      update: async ({ where, data }: Row) => Object.assign(conversations.find((c) => c.id === where.id)!, data),
    },
    message: {
      findMany: async ({ where }: Row) => messages.filter((m) => matches(m, where)),
      count: async ({ where }: Row) => messages.filter((m) => matches(m, where)).length,
      create: async ({ data }: Row) => {
        const m = { id: `d0000000-0000-4000-8000-${String(messages.length + 1).padStart(12, '0')}`, createdAt: new Date(), ...data };
        messages.push(m);
        return m;
      },
      findFirst: async ({ where, include }: Row) => {
        const m = messages.find((x) => matches(x, where));
        if (!m) return null;
        return include?.conversation ? { ...m, conversation: conversations.find((c) => c.id === m.conversationId) } : m;
      },
      update: async ({ where, data }: Row) => Object.assign(messages.find((x) => x.id === where.id)!, data),
    },
    channelAccount: {
      findFirst: async ({ where, orderBy }: Row) => {
        const hits = channelAccounts.filter((a) => matches(a, where));
        if (orderBy?.updatedAt === 'desc') hits.sort((x, y) => y.updatedAt - x.updatedAt);
        return hits[0] ?? null;
      },
    },
    messageQuotaReservation: { findUnique: async () => null, count: async () => 0 },
    customer: { findFirst: async () => ({ monthlyQuota: 0 }) }, // a zero quota would block ANY WhatsApp send
    $transaction: async (fn: (tx: Row) => Promise<unknown>) => fn(db),
  };
  return db;
}

const prismaOf = (db: Row) => db as unknown as PrismaClient;
const tok = (sub: string, customerId: string | null, role: string, tier: string) =>
  signAccessToken({ sub, customerId, role, dashboardTier: tier, email: `${sub}@t.test` } as never, testEnv);
const agent1 = () => tok(AGENT_1, A, ACTIVE_ROLES.AGENT, DASHBOARD_TIERS.AGENT);
const adminA = () => tok(ADMIN_A, A, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);
const agentB = () => tok(AGENT_B, B, ACTIVE_ROLES.AGENT, DASHBOARD_TIERS.AGENT);
const superAdmin = () => tok(SUPER, null, ACTIVE_ROLES.SUPER_ADMIN, DASHBOARD_TIERS.SUPER_ADMIN);

describe('Telegram conversation access for Agents', () => {
  let db: Row;
  let app: ReturnType<typeof createApp>;
  const get = (path: string, token: string) =>
    request(app).get(`/api/v1/conversations${path}`).set('Authorization', `Bearer ${token}`);
  const ids = (res: request.Response) => (res.body.data as Row[]).map((c) => c.id).sort();

  beforeEach(() => {
    resetInMemoryRateLimiters();
    vi.mocked(enqueueMessageJob).mockClear();
    db = createDb();
    const conversations = new ConversationsService(
      () => prismaOf(db), testEnv, undefined, new QuotaService(() => prismaOf(db))
    );
    app = createApp({ env: testEnv, conversationsService: conversations as never });
  });

  it('Agent sees assigned + unassigned Telegram conversations, same rule as WhatsApp', async () => {
    const tg = await get('?channel=Telegram', agent1());
    expect(tg.status).toBe(200);
    expect(ids(tg)).toEqual([TG_MINE, TG_UNASSIGNED].sort());

    const wa = await get('?channel=WhatsApp', agent1());
    expect(ids(wa)).toEqual([WA_MINE, WA_UNASSIGNED].sort()); // WhatsApp behaviour unchanged

    const all = await get('', agent1());
    expect(ids(all)).toEqual([TG_MINE, TG_UNASSIGNED, WA_MINE, WA_UNASSIGNED].sort());
  });

  it('Agent never sees another agent\'s or another tenant\'s Telegram conversation', async () => {
    const all = await get('', agent1());
    expect(ids(all)).not.toContain(TG_OTHER_AGENT);
    expect(ids(all)).not.toContain(TG_TENANT_B);
    const other = await get(`/${TG_OTHER_AGENT}/messages`, agent1());
    expect(other.status).toBe(404);
    const crossTenant = await get(`/${TG_TENANT_B}/messages`, agent1());
    expect(crossTenant.status).toBe(404);
    const bAgent = await get(`/${TG_UNASSIGNED}/messages`, agentB());
    expect(bAgent.status).toBe(404);
    expect(ids(await get('?channel=Telegram', agentB()))).toEqual([TG_TENANT_B]);
  });

  it('Agent can open message history of an unassigned and an own Telegram conversation', async () => {
    db.messages.push({ id: 'm1', customerId: A, conversationId: TG_UNASSIGNED, senderType: 'Customer', body: 'hi', createdAt: new Date() });
    for (const id of [TG_UNASSIGNED, TG_MINE]) {
      const res = await get(`/${id}/messages`, agent1());
      expect(res.status).toBe(200);
    }
    expect((await get(`/${TG_UNASSIGNED}/messages`, agent1())).body.data).toHaveLength(1);
  });

  it('Admin and Super Admin access is unchanged', async () => {
    expect(ids(await get('?channel=Telegram', adminA()))).toEqual([TG_MINE, TG_OTHER_AGENT, TG_UNASSIGNED].sort());
    const sa = await get('?channel=Telegram', superAdmin());
    expect(ids(sa)).toEqual([TG_MINE, TG_OTHER_AGENT, TG_TENANT_B, TG_UNASSIGNED].sort());
    expect(ids(await get('?channel=WhatsApp', adminA()))).toEqual([WA_MINE, WA_OTHER_AGENT, WA_UNASSIGNED].sort());
  });

  it('Agent Telegram reply is queued on the Telegram channel, bypasses WhatsApp quota, and is sent through the workspace bot', async () => {
    const res = await request(app)
      .post(`/api/v1/conversations/${TG_UNASSIGNED}/messages`)
      .set('Authorization', `Bearer ${agent1()}`)
      .send({ body: 'Hello from an agent' });
    expect(res.status).toBe(201);
    expect(enqueueMessageJob).toHaveBeenCalledWith(expect.objectContaining({ channel: 'Telegram', messageId: res.body.data.id }));

    // another agent's / another tenant's Telegram chat cannot be replied to
    for (const id of [TG_OTHER_AGENT, TG_TENANT_B]) {
      const denied = await request(app).post(`/api/v1/conversations/${id}/messages`).set('Authorization', `Bearer ${agent1()}`).send({ body: 'x' });
      expect(denied.status).toBe(404);
    }

    const sendMessage = vi.fn().mockResolvedValue({ messageId: 77 });
    const dispatch = new TelegramDispatchService(() => prismaOf(db), testEnv, { sendMessage } as never);
    await dispatch.dispatchQueuedMessage(res.body.data.id);
    expect(sendMessage).toHaveBeenCalledWith('TOKEN_A', '9001', 'Hello from an agent');
    const stored = db.messages.find((m: Row) => m.id === res.body.data.id);
    expect(stored.status).toBe('sent');
  });

  it('retrying a failed Telegram message stays on Telegram and is not subject to the WhatsApp quota', async () => {
    const failed = await db.message.create({
      data: { customerId: A, conversationId: TG_UNASSIGNED, senderType: 'Agent', body: 'again', status: 'failed', errorReason: 'x', isInternalNote: false },
    });
    const res = await request(app).post(`/api/v1/messages/${failed.id}/retry`).set('Authorization', `Bearer ${agent1()}`);
    expect(res.status).toBe(200);
    expect(enqueueMessageJob).toHaveBeenCalledWith(expect.objectContaining({ channel: 'Telegram', messageId: failed.id }));
  });
});
