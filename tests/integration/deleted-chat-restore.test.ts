import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it } from 'vitest';
import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { parseEnv } from '../../src/config/env';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';
import { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

const CUSTOMER = '11111111-1111-4111-8111-111111111111';
const PHONE = '919900112233';
const TG_CHAT = '555001';
const TG_CHANNEL = '33333333-3333-4333-8333-333333333333';
const DELETED_AT = new Date('2026-12-20T00:00:00.000Z');
const unix = (iso: string) => String(Date.parse(iso) / 1000);

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
});

type Row = Record<string, unknown>;

function createDb() {
  const conversations: Row[] = [
    { id: 'conv-wa', customerId: CUSTOMER, channel: 'WhatsApp', externalContactId: PHONE },
    { id: 'conv-tg', customerId: CUSTOMER, channel: 'Telegram', externalContactId: TG_CHAT },
  ].map((c) => ({
    ...c,
    unreadCount: 0,
    optedOut: false,
    lastMessageAt: new Date('2026-12-19T00:00:00.000Z'),
    deletedAt: DELETED_AT,
  }));
  const channels: Row[] = [
    { id: 'ch-wa', customerId: CUSTOMER, channelType: 'WhatsApp', status: 'connected', phoneNumberId: 'pn-1', wabaId: 'waba-1' },
    { id: TG_CHANNEL, customerId: CUSTOMER, channelType: 'Telegram', status: 'connected' },
  ];
  const messages: Row[] = [];
  const matches = (row: Row, where: Row = {}) =>
    Object.entries(where).every(([k, v]) => k === 'OR' || typeof v === 'object' || row[k] === v);
  const store = (rows: Row[]) => ({
    findFirst: async ({ where }: { where: Row }) => rows.find((r) => matches(r, where)) ?? null,
    findMany: async ({ where }: { where: Row }) => rows.filter((r) => matches(r, where)),
    create: async ({ data }: { data: Row }) => {
      const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
      rows.push(row);
      return row;
    },
    update: async ({ where, data }: { where: Row; data: Row }) =>
      Object.assign(rows.find((r) => r.id === where.id) as Row, data),
  });

  const prisma = {
    channelAccount: store(channels),
    contact: { ...store([]), updateMany: async () => ({ count: 0 }) },
    notification: store([]),
    message: { ...store(messages), findUnique: async () => null },
    conversation: {
      ...store(conversations),
      upsert: async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
        const existing = conversations.find((c) =>
          matches(c, where.customerId_channel_externalContactId as Row)
        );
        if (existing) return Object.assign(existing, update);
        const row = { id: crypto.randomUUID(), deletedAt: null, ...create };
        conversations.push(row);
        return row;
      },
    },
  };
  return {
    prisma: prisma as unknown as PrismaClient,
    messages,
    wa: conversations[0],
    tg: conversations[1],
  };
}

describe('A deleted chat returns to the inbox when a new message arrives', () => {
  let db: ReturnType<typeof createDb>;
  let webhooks: WebhooksService;

  beforeEach(() => {
    db = createDb();
    webhooks = new WebhooksService(() => db.prisma, testEnv);
  });

  const metaWebhook = (field: string, value: Row) =>
    webhooks.processMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [{ id: 'waba-1', changes: [{ field, value: { metadata: { phone_number_id: 'pn-1' }, ...value } }] }],
    });

  const history = (iso: string) =>
    metaWebhook('history', {
      history: [
        {
          metadata: { phase: 0, chunk_order: 1, progress: 100 },
          threads: [
            { id: PHONE, messages: [{ id: 'wamid.h', from: PHONE, timestamp: unix(iso), type: 'text', text: { body: 'x' } }] },
          ],
        },
      ],
    });

  it('restores on a WhatsApp message from the customer', async () => {
    await metaWebhook('messages', {
      contacts: [{ wa_id: PHONE }],
      messages: [{ id: 'wamid.in', from: PHONE, timestamp: unix('2026-12-26T00:00:00Z'), type: 'text', text: { body: 'hi' } }],
    });
    expect(db.messages[0].conversationId).toBe('conv-wa');
    expect(db.wa.deletedAt).toBeNull();
    expect(db.tg.deletedAt).toEqual(DELETED_AT);
  });

  it('restores on a message sent from the WhatsApp Business app', async () => {
    await metaWebhook('smb_message_echoes', {
      message_echoes: [{ id: 'wamid.echo', to: PHONE, timestamp: unix('2026-12-26T00:00:00Z'), type: 'text', text: { body: 'hi' } }],
    });
    expect(db.messages).toHaveLength(1);
    expect(db.wa.deletedAt).toBeNull();
  });

  it('keeps the chat deleted for history older than the deletion, restores for newer', async () => {
    await history('2026-12-19T12:00:00Z');
    expect(db.messages).toHaveLength(1);
    expect(db.wa.deletedAt).toEqual(DELETED_AT);
    await history('2026-12-21T12:00:00Z');
    expect(db.wa.deletedAt).toBeNull();
  });

  it('restores when the CRM sends a message to the number', async () => {
    const quota = {} as never;
    const wallet = {} as never;
    const meta = {} as never;
    // No credentials in this workspace: the send stops before Meta, after the chat is opened
    await new WhatsAppDispatchService(() => db.prisma, testEnv, meta, wallet, {}, quota).sendDirectMessage({
      customerId: CUSTOMER,
      phone: PHONE,
      type: 'text',
      body: 'hello',
    });
    expect(db.messages[0].conversationId).toBe('conv-wa');
    expect(db.wa.deletedAt).toBeNull();
  });

  it.each(['hello', '/start'])('restores on the Telegram message "%s"', async (text) => {
    await webhooks.ingestTelegramWebhook(TG_CHANNEL, {
      update_id: 1,
      message: { message_id: 1, date: 1, text, chat: { id: Number(TG_CHAT), type: 'private' } },
    });
    expect(db.tg.deletedAt).toBeNull();
  });

  it('keeps the chat deleted when the Telegram user blocks the bot', async () => {
    await webhooks.ingestTelegramWebhook(TG_CHANNEL, {
      update_id: 2,
      my_chat_member: { chat: { id: Number(TG_CHAT), type: 'private' }, new_chat_member: { status: 'kicked' } },
    });
    expect(db.tg.optedOut).toBe(true);
    expect(db.tg.deletedAt).toEqual(DELETED_AT);
  });

  it('restores when a user opens the chat again from the CRM', async () => {
    const result = await new ConversationsService(() => db.prisma, testEnv).create(
      { channel: 'WhatsApp', externalContactId: PHONE } as never,
      { userId: 'u1', role: ACTIVE_ROLES.CUSTOMER_ADMIN, tenantCustomerId: CUSTOMER } as never
    );
    expect(result.created).toBe(false);
    expect(result.conversation.id).toBe('conv-wa');
    expect(db.wa.deletedAt).toBeNull();
  });
});
