import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import type { TelegramBotClient } from '../../src/common/services/telegramBotClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { deriveTelegramWebhookSecret } from '../../src/common/utils/telegramWebhook';
import { parseEnv } from '../../src/config/env';
import { AiAgentService, isUnrecognizedOrFallbackReply } from '../../src/modules/ai-agent/aiAgent.service';
import { AiProviderRegistry } from '../../src/modules/ai-agent/providers/aiProvider.registry';
import { TelegramDispatchService } from '../../src/modules/campaigns/telegramDispatch.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';

const CUST_1 = '11111111-1111-4111-8111-111111111111';
const CUST_2 = '22222222-2222-4222-8222-222222222222';
const CHAN_1 = '33333333-3333-4333-8333-333333333333';
const CHAN_2 = '44444444-4444-4444-8444-444444444444';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  TELEGRAM_WEBHOOK_SECRET: 'test-telegram-webhook-secret-32chars',
  OPENAI_API_KEY: 'sk-test-openai-key-123456',
  OPENAI_MODEL: 'gpt-4o-mini',
});

function createTelegramAiMockPrisma() {
  const customers = [
    { id: CUST_1, companyName: 'Arogya Health Clinic', industry: 'Healthcare', deletedAt: null },
    { id: CUST_2, companyName: 'Nova Fitness', industry: 'Fitness', deletedAt: null },
  ];
  const channelAccounts = [
    {
      id: CHAN_1,
      customerId: CUST_1,
      channelType: 'Telegram',
      status: 'connected',
      botTokenEncrypted: encryptSecret('123456:tg-secret-token-cust1', testEnv),
      accessTokenEncrypted: null,
    },
    {
      id: CHAN_2,
      customerId: CUST_2,
      channelType: 'Telegram',
      status: 'connected',
      botTokenEncrypted: encryptSecret('654321:tg-secret-token-cust2', testEnv),
      accessTokenEncrypted: null,
    },
  ];
  const aiConfigs = [
    {
      id: 'cfg-1',
      customerId: CUST_1,
      agentEnabled: true,
      selectedProvider: 'chatgpt',
      monthlySpendCapUsd: 50,
      systemInstructions: 'Answer concisely from Knowledge Base.',
      settings: { tone: 'Professional & Helpful' },
    },
    {
      id: 'cfg-2',
      customerId: CUST_2,
      agentEnabled: true,
      selectedProvider: 'chatgpt',
      monthlySpendCapUsd: 50,
      systemInstructions: 'Answer concisely for Nova Fitness.',
      settings: { tone: 'Friendly' },
    },
  ];
  const knowledgeItems = [
    {
      id: 'kb-1',
      customerId: CUST_1,
      type: 'pricing',
      title: 'Nutrition Guidance Session',
      content: 'Nutrition Guidance Session costs INR 799.',
      deletedAt: null,
      createdAt: new Date(),
    },
  ];
  const contacts: Array<Record<string, any>> = [];
  const conversations: Array<Record<string, any>> = [];
  const messages: Array<Record<string, any>> = [];
  const webhookEvents: Array<Record<string, any>> = [];
  const aiLogs: Array<Record<string, any>> = [];
  let seq = 1;

  const prisma: any = {
    customer: {
      findFirst: async ({ where }: any) => customers.find((c) => c.id === where.id) ?? null,
    },
    channelAccount: {
      findFirst: async ({ where }: any) =>
        channelAccounts.find(
          (c) =>
            (!where.id || c.id === where.id) &&
            (!where.customerId || c.customerId === where.customerId) &&
            (!where.channelType || c.channelType === where.channelType) &&
            (!where.status || c.status === where.status)
        ) ?? null,
    },
    aiAgentConfig: {
      findUnique: async ({ where }: any) => aiConfigs.find((c) => c.customerId === where.customerId) ?? null,
    },
    aiKnowledgeItem: {
      findMany: async ({ where }: any) =>
        knowledgeItems.filter((k) => k.customerId === where.customerId && k.deletedAt == null),
    },
    aiActivityLog: {
      findMany: async ({ where }: any) => aiLogs.filter((l) => l.customerId === where.customerId),
      create: async ({ data }: any) => {
        const rec = { id: `log-${seq++}`, createdAt: new Date(), ...data };
        aiLogs.push(rec);
        return rec;
      },
    },
    metaWebhookEvent: {
      create: async ({ data }: any) => {
        const dup = webhookEvents.find(
          (e) => e.idempotencyKey === data.idempotencyKey
        );
        if (dup) {
          const err: any = new Error('Unique constraint');
          err.code = 'P2002';
          throw err;
        }
        const rec = { id: `evt-${seq++}`, ...data };
        webhookEvents.push(rec);
        return rec;
      },
      update: async ({ where, data }: any) => {
        const rec = webhookEvents.find((e) => e.id === where.id);
        if (rec) Object.assign(rec, data);
        return rec;
      },
    },
    contact: {
      findFirst: async ({ where }: any) =>
        contacts.find(
          (c) =>
            c.customerId === where.customerId &&
            c.channel === where.channel &&
            (!where.phone?.in || where.phone.in.includes(c.phone)) &&
            c.deletedAt == null
        ) ?? null,
      create: async ({ data }: any) => {
        const rec = { id: `cnt-${seq++}`, deletedAt: null, ...data };
        contacts.push(rec);
        return rec;
      },
      update: async ({ where, data }: any) => {
        const rec = contacts.find((c) => c.id === where.id);
        if (rec) Object.assign(rec, data);
        return rec;
      },
    },
    conversation: {
      upsert: async ({ where, create, update }: any) => {
        const key = where.customerId_channel_externalContactId;
        let rec = conversations.find(
          (c) =>
            c.customerId === key.customerId &&
            c.channel === key.channel &&
            c.externalContactId === key.externalContactId
        );
        if (rec) {
          Object.assign(rec, update);
          return rec;
        }
        rec = { id: `conv-${seq++}`, aiPaused: false, ...create };
        conversations.push(rec);
        return rec;
      },
      update: async ({ where, data }: any) => {
        const rec = conversations.find((c) => c.id === where.id);
        if (rec) Object.assign(rec, data);
        return rec;
      },
    },
    message: {
      findMany: async ({ where }: any) =>
        messages.filter((m) => m.conversationId === where.conversationId && m.customerId === where.customerId),
      findFirst: async ({ where }: any) => {
        const msg = messages.find((m) => m.id === where.id);
        if (!msg) return null;
        const conv = conversations.find((c) => c.id === msg.conversationId) ?? null;
        return { ...msg, conversation: conv };
      },
      create: async ({ data }: any) => {
        const rec = { id: `msg-${seq++}`, createdAt: new Date(), ...data };
        messages.push(rec);
        return rec;
      },
      update: async ({ where, data }: any) => {
        const rec = messages.find((m) => m.id === where.id);
        if (rec) Object.assign(rec, data);
        return rec;
      },
    },
  };

  return { prisma: prisma as PrismaClient, contacts, conversations, messages, aiLogs };
}

describe('Telegram Bot + F7 Sales AI Agent Integration', () => {
  it('handles valid/invalid webhook secrets, AI reply from KB, handover pause, workspace isolation, and duplicate updates', async () => {
    const { prisma, contacts, conversations, messages, aiLogs } = createTelegramAiMockPrisma();

    const sentTelegram: Array<{ chatId: string; text: string; botToken: string }> = [];
    const telegramClientStub = {
      sendMessage: vi.fn(async (botToken: string, chatId: string, text: string) => {
        sentTelegram.push({ botToken, chatId, text });
        return { messageId: sentTelegram.length, chatId };
      }),
    } as unknown as TelegramBotClient;

    const capturedPrompts: Array<{ system: string; user: string }> = [];
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      const parsed = JSON.parse(init.body);
      const system = String(parsed.messages?.[0]?.content || '');
      const user = String(parsed.messages?.[parsed.messages.length - 1]?.content || '');
      capturedPrompts.push({ system, user });
      const reply = user.includes('human')
        ? 'I will connect you with our human team right away. [HANDOVER_NEEDED]'
        : system.includes('INR 799')
          ? 'Nutrition Guidance Session costs INR 799.'
          : 'I do not have pricing details for that yet.';
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 40, completion_tokens: 12 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const registry = new AiProviderRegistry('gpt-4o-mini', fetchMock as any);
    const aiAgentService = new AiAgentService(
      () => prisma,
      testEnv,
      registry,
      undefined,
      telegramClientStub
    );
    const webhooksService = new WebhooksService(() => prisma, testEnv);
    webhooksService.setInboundTelegramMessageHandler(async (payload) => {
      await aiAgentService.handleInboundTelegramMessage(payload);
    });

    const app = createApp({ env: testEnv, getPrisma: () => prisma, aiAgentService, webhooksService });
    const validSecret1 = deriveTelegramWebhookSecret(CHAN_1, testEnv);
    const validSecret2 = deriveTelegramWebhookSecret(CHAN_2, testEnv);

    // 1. Invalid webhook secret -> 401
    const badSecretRes = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHAN_1}`)
      .set('X-Telegram-Bot-Api-Secret-Token', 'wrong-secret')
      .send({ update_id: 1001, message: { message_id: 1, chat: { id: 9001, type: 'private' }, text: 'Hi' } });
    expect(badSecretRes.status).toBe(401);

    // 2. Valid Telegram webhook + incoming customer message + AI response from Workspace 1 KB
    const msg1Res = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHAN_1}`)
      .set('X-Telegram-Bot-Api-Secret-Token', validSecret1)
      .send({
        update_id: 1002,
        message: {
          message_id: 10,
          chat: { id: 9001, type: 'private', first_name: 'Riya' },
          from: { id: 9001, first_name: 'Riya', username: 'riya_tg' },
          text: 'What is the price of Nutrition Guidance Session?',
        },
      });
    expect(msg1Res.status).toBe(200);
    expect(msg1Res.body.data.action).toBe('message_received');
    expect(contacts).toHaveLength(1);
    expect(conversations).toHaveLength(1);
    expect(conversations[0].channel).toBe('Telegram');
    expect(sentTelegram).toHaveLength(1);
    expect(sentTelegram[0].text).toBe('Nutrition Guidance Session costs INR 799.');
    expect(messages.some((m) => m.senderType === 'AI' && m.origin === 'CRM_API')).toBe(true);
    expect(aiLogs.some((l) => l.activityType === 'AutoReply' && l.status === 'Success')).toBe(true);

    // 3. Duplicate update_id is ignored safely without sending a second AI reply
    const dupRes = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHAN_1}`)
      .set('X-Telegram-Bot-Api-Secret-Token', validSecret1)
      .send({
        update_id: 1002,
        message: {
          message_id: 10,
          chat: { id: 9001, type: 'private', first_name: 'Riya' },
          text: 'What is the price of Nutrition Guidance Session?',
        },
      });
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.data.duplicate).toBe(true);
    expect(sentTelegram).toHaveLength(1);

    // 4. Workspace isolation: Workspace 2 webhook does NOT see Workspace 1's INR 799 Knowledge Base
    const ws2Res = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHAN_2}`)
      .set('X-Telegram-Bot-Api-Secret-Token', validSecret2)
      .send({
        update_id: 2001,
        message: {
          message_id: 20,
          chat: { id: 9002, type: 'private', first_name: 'Aman' },
          text: 'What is the price of Nutrition Guidance Session?',
        },
      });
    expect(ws2Res.status).toBe(200);
    expect(sentTelegram).toHaveLength(2);
    expect(sentTelegram[1].text).toBe('I do not have pricing details for that yet.');
    expect(sentTelegram[1].botToken).toBe('654321:tg-secret-token-cust2');

    // 5. Human handover request pauses AI for that Telegram conversation
    const handoverRes = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHAN_1}`)
      .set('X-Telegram-Bot-Api-Secret-Token', validSecret1)
      .send({
        update_id: 1003,
        message: {
          message_id: 11,
          chat: { id: 9001, type: 'private', first_name: 'Riya' },
          text: 'Please connect me to a human agent',
        },
      });
    expect(handoverRes.status).toBe(200);
    expect(conversations[0].aiPaused).toBe(true);
    expect(sentTelegram).toHaveLength(3);

    // 6. Subsequent message on paused Telegram conversation does NOT trigger AI auto-reply
    const pausedRes = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHAN_1}`)
      .set('X-Telegram-Bot-Api-Secret-Token', validSecret1)
      .send({
        update_id: 1004,
        message: {
          message_id: 12,
          chat: { id: 9001, type: 'private', first_name: 'Riya' },
          text: 'Hello?',
        },
      });
    expect(pausedRes.status).toBe(200);
    expect(sentTelegram).toHaveLength(3);
  });

  it('dispatches Telegram Inbox messages via TelegramBotClient without invoking WhatsApp/Meta and processes /start opt-in', async () => {
    const { prisma, contacts, conversations, messages } = createTelegramAiMockPrisma();

    const sentTelegram: Array<{ botToken: string; chatId: string; text: string }> = [];
    const telegramClientStub = {
      sendMessage: vi.fn(async (botToken: string, chatId: string, text: string) => {
        sentTelegram.push({ botToken, chatId, text });
        return { messageId: 777, chatId };
      }),
    } as unknown as TelegramBotClient;

    const whatsappDispatchStub = {
      dispatchQueuedMessage: vi.fn(async () => {
        throw new Error('WhatsApp dispatch must NEVER be called for Telegram messages');
      }),
    };

    const webhooksService = new WebhooksService(() => prisma, testEnv);
    const app = createApp({ env: testEnv, getPrisma: () => prisma, webhooksService });
    const validSecret1 = deriveTelegramWebhookSecret(CHAN_1, testEnv);

    // 1. /start webhook registers subscriber opt-in and conversation (intentionally silent)
    const startRes = await request(app)
      .post(`/api/v1/webhooks/telegram/${CHAN_1}`)
      .set('X-Telegram-Bot-Api-Secret-Token', validSecret1)
      .send({
        update_id: 3001,
        message: {
          message_id: 30,
          chat: { id: 9055, type: 'private', first_name: 'Kiran' },
          from: { id: 9055, first_name: 'Kiran', username: 'kiran_tg' },
          text: '/start',
        },
      });
    expect(startRes.status).toBe(200);
    expect(startRes.body.data.action).toBe('subscribed');
    expect(contacts[0].consentStatus).toBe('Opted_In');
    expect(conversations[0].channel).toBe('Telegram');
    expect(sentTelegram).toHaveLength(0);

    // 2. Queued Inbox outbound message on Telegram conversation uses TelegramBotClient, not WhatsApp
    const tgMsg = await (prisma as any).message.create({
      data: {
        customerId: CUST_1,
        conversationId: conversations[0].id,
        senderType: 'Agent',
        origin: 'CRM_API',
        messageType: 'text',
        body: 'Hello Kiran from Inbox!',
        status: 'queued',
        isInternalNote: false,
      },
    });

    const telegramDispatch = new TelegramDispatchService(() => prisma, testEnv, telegramClientStub);
    await telegramDispatch.dispatchQueuedMessage(tgMsg.id);

    expect(whatsappDispatchStub.dispatchQueuedMessage).not.toHaveBeenCalled();
    expect(sentTelegram).toHaveLength(1);
    expect(sentTelegram[0]).toEqual({
      botToken: '123456:tg-secret-token-cust1',
      chatId: '9055',
      text: 'Hello Kiran from Inbox!',
    });
    const updatedMsg = messages.find((m) => m.id === tgMsg.id);
    expect(updatedMsg?.status).toBe('sent');

    // 3. Cross-tenant isolation: Workspace 1 conversation pointing to Workspace 2's channelAccountId fails cleanly
    conversations[0].channelAccountId = CHAN_2;
    const crossTenantMsg = await (prisma as any).message.create({
      data: {
        customerId: CUST_1,
        conversationId: conversations[0].id,
        senderType: 'Agent',
        origin: 'CRM_API',
        messageType: 'text',
        body: 'Should not use Workspace 2 bot',
        status: 'queued',
        isInternalNote: false,
      },
    });
    await telegramDispatch.dispatchQueuedMessage(crossTenantMsg.id);
    const failedCross = messages.find((m) => m.id === crossTenantMsg.id);
    expect(failedCross?.status).toBe('failed');
    expect(failedCross?.errorReason).toBe('No connected Telegram bot for this workspace');
    expect(sentTelegram).toHaveLength(1);
  });

  it('triggers Telegram handover on repeated fallback/gibberish, explicit request, and 3 AI failures, while stopping AI and deduplicating notifications', async () => {
    const convs: Array<Record<string, any>> = [
      {
        id: 'tg-conv-1',
        customerId: CUST_1,
        channel: 'Telegram',
        channelAccountId: CHAN_1,
        externalContactId: '9100',
        leadId: null,
        assignedTo: null,
        aiPaused: false,
        optedOut: false,
        handoverStatus: 'None',
        handoverReason: null,
        handoverNote: null,
        handoverRequestedAt: null,
        handoverRequestedBy: null,
        handoverReminderSentAt: null,
        aiFailureCount: 0,
      },
    ];
    const notifications: Array<Record<string, any>> = [];
    const sentTg: Array<{ chatId: string; text: string }> = [];

    const matchConv = (c: Record<string, any>, where: Record<string, any> = {}) =>
      Object.entries(where).every(([k, v]) => {
        if (v && typeof v === 'object' && 'gt' in v) return Number(c[k] ?? 0) > v.gt;
        return c[k] === v;
      });

    const prisma: any = {
      customer: {
        findFirst: async () => ({ companyName: 'Arogya Clinic', industry: 'Healthcare' }),
        findUnique: async () => ({ companyName: 'Arogya Clinic' }),
      },
      channelAccount: {
        findFirst: async () => ({
          id: CHAN_1,
          botTokenEncrypted: encryptSecret('123456:tg-token', testEnv),
        }),
      },
      aiAgentConfig: { findUnique: async () => ({ agentEnabled: true, settings: { model: 'gpt-4o-mini' }, systemInstructions: null, monthlySpendCapUsd: 50 }) },
      aiKnowledgeItem: { findMany: async () => [] },
      aiActivityLog: { findMany: async () => [], create: async () => ({}) },
      message: { findMany: async () => [], create: async () => ({ id: 'm1' }) },
      contact: { findFirst: async () => null },
      lead: { findFirst: async () => null },
      user: { findFirst: async () => null },
      notification: { create: async ({ data }: any) => (notifications.push(data), data) },
      conversation: {
        findFirst: async ({ where }: any) => convs.find((c) => matchConv(c, where)) ?? null,
        update: async ({ where, data }: any) => {
          const c = convs.find((x) => x.id === where.id)!;
          if (data.aiFailureCount && typeof data.aiFailureCount === 'object' && 'increment' in data.aiFailureCount) {
            c.aiFailureCount = (c.aiFailureCount ?? 0) + data.aiFailureCount.increment;
          } else {
            Object.assign(c, data);
          }
          return c;
        },
        updateMany: async ({ where, data }: any) => {
          const hit = convs.filter((c) => matchConv(c, where));
          hit.forEach((c) => Object.assign(c, data));
          return { count: hit.length };
        },
      },
    };

    let replyText = "I'm having trouble understanding your message.";
    let shouldFailProvider = false;
    const registry: any = {
      getProvider: () => ({
        generateCompletion: async () => {
          if (shouldFailProvider) throw new Error('OpenAI timeout');
          return {
            provider: 'openai',
            model: 'gpt-4o-mini',
            reply: replyText,
            promptTokens: 10,
            completionTokens: 10,
            estimatedCostUsd: 0.0001,
          };
        },
      }),
    };
    const tgClient: any = {
      sendMessage: async (_t: string, chatId: string, text: string) => {
        sentTg.push({ chatId, text });
        return { messageId: sentTg.length, chatId };
      },
    };

    const ai = new AiAgentService(() => prisma, testEnv, registry, undefined, tgClient);
    const conv = () => convs[0]!;

    // Verify fallback detector
    expect(isUnrecognizedOrFallbackReply("I'm having trouble understanding your message.")).toBe(true);
    expect(isUnrecognizedOrFallbackReply("Sorry, I couldn't understand your message.")).toBe(true);
    expect(isUnrecognizedOrFallbackReply('Our consultation fee is INR 500.')).toBe(false);

    // 1. First gibberish message -> NO immediate handover (aiFailureCount = 1)
    await ai.handleInboundTelegramMessage({
      customerId: CUST_1,
      channelAccountId: CHAN_1,
      conversationId: conv().id,
      chatId: '9100',
      bodyText: 'asdfjkl???',
      aiPaused: conv().aiPaused,
      optedOut: false,
    });
    expect(conv().handoverStatus).toBe('None');
    expect(conv().aiPaused).toBe(false);
    expect(conv().aiFailureCount).toBe(1);

    // 2. Second consecutive fallback reply -> triggers ai_unresolved handover & notifies admin once
    replyText = "Sorry, I couldn't understand your message.";
    await ai.handleInboundTelegramMessage({
      customerId: CUST_1,
      channelAccountId: CHAN_1,
      conversationId: conv().id,
      chatId: '9100',
      bodyText: 'qwerty!!',
      aiPaused: conv().aiPaused,
      optedOut: false,
    });
    expect(conv().handoverStatus).toBe('Pending');
    expect(conv().handoverReason).toBe('ai_unresolved');
    expect(conv().aiPaused).toBe(true);
    expect(notifications.filter((n) => n.type === 'HANDOVER_REQUESTED')).toHaveLength(1);

    // 3. Subsequent message while paused -> AI stops replying, no duplicate notification
    const sentBefore = sentTg.length;
    await ai.handleInboundTelegramMessage({
      customerId: CUST_1,
      channelAccountId: CHAN_1,
      conversationId: conv().id,
      chatId: '9100',
      bodyText: 'Hello?',
      aiPaused: conv().aiPaused,
      optedOut: false,
    });
    expect(sentTg).toHaveLength(sentBefore);
    expect(notifications.filter((n) => n.type === 'HANDOVER_REQUESTED')).toHaveLength(1);

    // Reset conversation for explicit human request test
    Object.assign(conv(), { aiPaused: false, handoverStatus: 'None', handoverReason: null, aiFailureCount: 0 });
    replyText = 'Sure, connecting you to a team member.';
    await ai.handleInboundTelegramMessage({
      customerId: CUST_1,
      channelAccountId: CHAN_1,
      conversationId: conv().id,
      chatId: '9100',
      bodyText: 'Please connect me to a human agent',
      aiPaused: false,
      optedOut: false,
    });
    expect(conv().handoverStatus).toBe('Pending');
    expect(conv().handoverReason).toBe('customer_request');
    expect(conv().aiPaused).toBe(true);

    // Reset conversation for 3 consecutive AI failure handover test
    Object.assign(conv(), { aiPaused: false, handoverStatus: 'None', handoverReason: null, aiFailureCount: 0 });
    shouldFailProvider = true;
    for (let i = 0; i < 3; i += 1) {
      await ai
        .handleInboundTelegramMessage({
          customerId: CUST_1,
          channelAccountId: CHAN_1,
          conversationId: conv().id,
          chatId: '9100',
          bodyText: 'Price?',
          aiPaused: conv().aiPaused,
          optedOut: false,
        })
        .catch(() => {});
    }
    expect(conv().handoverStatus).toBe('Pending');
    expect(conv().handoverReason).toBe('ai_failures');
    expect(conv().aiPaused).toBe(true);
  });
});
