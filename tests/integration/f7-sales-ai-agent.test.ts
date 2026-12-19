import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { AiAgentService } from '../../src/modules/ai-agent/aiAgent.service';
import { AiProviderRegistry } from '../../src/modules/ai-agent/providers/aiProvider.registry';
import { OpenAiProvider } from '../../src/modules/ai-agent/providers/openAi.provider';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

const CUST_1 = '11111111-1111-4111-8111-111111111111';
const CUST_2 = '22222222-2222-4222-8222-222222222222';
const ADMIN_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONV_1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CONTACT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  OPENAI_API_KEY: 'sk-test-openai-key-123456',
  OPENAI_MODEL: 'gpt-4o-mini',
});

function buildValidPdfBuffer(text: string, extraCommentBytes = 1200): Buffer {
  const streamText = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const compressed = zlib.deflateSync(Buffer.from(streamText, 'latin1'));
  const objects: Buffer[] = [
    Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
    Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
    Buffer.from(
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
      'latin1'
    ),
    Buffer.concat([
      Buffer.from(`4 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      compressed,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]),
    Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
  ];

  const header = Buffer.from(
    extraCommentBytes > 0 ? `%PDF-1.4\n%${'A'.repeat(extraCommentBytes)}\n` : '%PDF-1.4\n',
    'latin1'
  );
  const parts: Buffer[] = [header];
  const offsets: number[] = [0];
  let cursor = header.length;
  for (const obj of objects) {
    offsets.push(cursor);
    parts.push(obj);
    cursor += obj.length;
  }
  const xrefOffset = cursor;
  const xrefLines = [
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`,
    ...offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`),
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`,
  ];
  parts.push(Buffer.from(xrefLines.join(''), 'latin1'));
  return Buffer.concat(parts);
}

function buildMinimalFlatePdf(text: string): string {
  return buildValidPdfBuffer(text).toString('base64');
}

function createMockPrisma() {
  const configs: Array<Record<string, any>> = [
    {
      id: 'cfg-1',
      customerId: CUST_1,
      agentEnabled: true,
      automationEnabled: true,
      selectedProvider: 'chatgpt',
      autoFallbackEnabled: true,
      fallbackProvider: null,
      monthlySpendCapUsd: 50,
      monthlySpendUsedUsd: 0,
      systemInstructions: 'Be polite and concise.',
      settings: { tone: 'Friendly' },
      updatedAt: new Date(),
    },
  ];
  const knowledgeItems: Array<Record<string, any>> = [];
  const logs: Array<Record<string, any>> = [];
  const contacts: Array<Record<string, any>> = [
    {
      id: CONTACT_1,
      customerId: CUST_1,
      name: 'Riya Sharma',
      phone: '+919876543210',
      email: null,
      deletedAt: null,
    },
  ];
  const conversations: Array<Record<string, any>> = [
    {
      id: CONV_1,
      customerId: CUST_1,
      contactId: CONTACT_1,
      channel: 'WhatsApp',
      status: 'Open',
      aiPaused: false,
      optedOut: false,
      lastInboundAt: new Date(),
      lastMessageAt: new Date(),
      contact: contacts[0],
      deletedAt: null,
    },
  ];
  const messages: Array<Record<string, any>> = [
    {
      id: 'msg-1',
      customerId: CUST_1,
      conversationId: CONV_1,
      direction: 'Inbound',
      senderType: 'Customer',
      body: 'What is the price of Dental Checkup?',
      createdAt: new Date(),
    },
  ];
  const leads: Array<Record<string, any>> = [];
  const users = [
    { id: ADMIN_1, customerId: CUST_1, role: 'CUSTOMER_ADMIN', status: 'Active', deletedAt: null },
    { id: ADMIN_2, customerId: CUST_2, role: 'CUSTOMER_ADMIN', status: 'Active', deletedAt: null },
  ];
  const customers = [
    { id: CUST_1, companyName: 'Apex Clinic', status: 'Active' },
    { id: CUST_2, companyName: 'Other Clinic', status: 'Active' },
  ];

  let seq = 1;
  const nextId = (prefix: string) => (prefix === 'kb' ? crypto.randomUUID() : `${prefix}-${seq++}`);

  const prisma: any = {
    $transaction: async (fn: (tx: any) => Promise<any>) => fn(prisma),
    user: {
      findFirst: async ({ where }: any) => users.find((u) => (!where?.id || u.id === where.id)) ?? null,
    },
    customer: {
      findFirst: async ({ where }: any) => customers.find((c) => (!where?.id || c.id === where.id)) ?? null,
    },
    aiAgentConfig: {
      findUnique: async ({ where }: any) => configs.find((c) => c.customerId === where.customerId) ?? null,
      create: async ({ data }: any) => {
        const rec = { id: nextId('cfg'), monthlySpendUsedUsd: 0, updatedAt: new Date(), ...data };
        configs.push(rec);
        return rec;
      },
      update: async ({ where, data }: any) => {
        const rec = configs.find((c) => c.customerId === where.customerId);
        if (!rec) throw new Error('Config not found');
        if (data.monthlySpendUsedUsd?.increment) {
          rec.monthlySpendUsedUsd = Number(rec.monthlySpendUsedUsd) + Number(data.monthlySpendUsedUsd.increment);
          const rest = { ...data };
          delete rest.monthlySpendUsedUsd;
          Object.assign(rec, rest);
        } else {
          Object.assign(rec, data);
        }
        rec.updatedAt = new Date();
        return rec;
      },
    },
    aiKnowledgeItem: {
      findMany: async ({ where }: any) =>
        knowledgeItems.filter((k) => k.customerId === where.customerId && k.deletedAt == null),
      findFirst: async ({ where }: any) =>
        knowledgeItems.find(
          (k) =>
            (!where.id || k.id === where.id) &&
            (!where.customerId || k.customerId === where.customerId) &&
            k.deletedAt == null
        ) ?? null,
      create: async ({ data }: any) => {
        const rec = { id: nextId('kb'), deletedAt: null, updatedAt: new Date(), createdAt: new Date(), ...data };
        knowledgeItems.push(rec);
        return rec;
      },
      update: async ({ where, data }: any) => {
        const rec = knowledgeItems.find((k) => k.id === where.id);
        if (!rec) throw new Error('KB item not found');
        Object.assign(rec, data, { updatedAt: new Date() });
        return rec;
      },
    },
    aiActivityLog: {
      findMany: async ({ where }: any) => logs.filter((l) => l.customerId === where.customerId),
      count: async ({ where }: any) =>
        logs.filter(
          (l) =>
            l.customerId === where.customerId &&
            (!where.activityType || l.activityType === where.activityType) &&
            (!where.status || l.status === where.status)
        ).length,
      create: async ({ data }: any) => {
        const rec = { id: nextId('log'), createdAt: new Date(), ...data };
        logs.push(rec);
        return rec;
      },
    },
    conversation: {
      findMany: async ({ where, include }: any) =>
        conversations
          .filter((c) => (!where?.customerId || c.customerId === where.customerId) && c.deletedAt == null)
          .map((c) => ({
            ...c,
            ...(include?.messages
              ? {
                  messages: messages
                    .filter(
                      (m) =>
                        m.conversationId === c.id &&
                        m.senderType === 'Agent' &&
                        !m.isInternalNote
                    )
                    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
                    .slice(0, 1),
                }
              : {}),
          })),
      count: async ({ where }: any) =>
        conversations.filter((c) => (!where?.customerId || c.customerId === where.customerId) && c.deletedAt == null)
          .length,
      findFirst: async ({ where }: any) =>
        conversations.find(
          (c) =>
            (!where.id || c.id === where.id) &&
            (!where.customerId || c.customerId === where.customerId) &&
            c.deletedAt == null
        ) ?? null,
      update: async ({ where, data }: any) => {
        const rec = conversations.find((c) => c.id === where.id);
        if (!rec) throw new Error('Conversation not found');
        Object.assign(rec, data);
        return rec;
      },
    },
    message: {
      findMany: async ({ where }: any) =>
        messages.filter((m) => m.conversationId === where.conversationId && m.customerId === where.customerId),
      create: async ({ data }: any) => {
        const rec = { id: nextId('msg'), createdAt: new Date(), ...data };
        messages.push(rec);
        return rec;
      },
    },
    contact: {
      findFirst: async ({ where }: any) =>
        contacts.find((c) => c.customerId === where.customerId && c.phone === where.phone && c.deletedAt == null) ?? null,
    },
    lead: {
      findFirst: async ({ where }: any) =>
        leads.find(
          (l) =>
            (!where?.customerId || l.customerId === where.customerId) &&
            (!where?.phoneNormalized || l.phoneNormalized === where.phoneNormalized) &&
            (!where?.phone || l.phone === where.phone)
        ) ?? null,
      create: async ({ data }: any) => {
        const rec = { id: nextId('lead'), createdAt: new Date(), updatedAt: new Date(), ...data };
        leads.push(rec);
        return rec;
      },
      update: async ({ where, data }: any) => {
        const rec = leads.find((l) => l.id === where.id);
        if (!rec) throw new Error('Lead not found');
        Object.assign(rec, data, { updatedAt: new Date() });
        return rec;
      },
    },
    channelAccount: {
      findFirst: async () => null,
    },
  };

  return { prisma: prisma as PrismaClient, configs, knowledgeItems, logs, conversations, messages, leads };
}

describe('F7 Sales AI Agent Integration', () => {
  let tokenAdmin1: string;
  let tokenAdmin2: string;

  beforeEach(() => {
    tokenAdmin1 = signAccessToken(
      {
        sub: ADMIN_1,
        email: 'admin1@apex.test',
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        customerId: CUST_1,
      },
      testEnv
    );
    tokenAdmin2 = signAccessToken(
      {
        sub: ADMIN_2,
        email: 'admin2@other.test',
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        customerId: CUST_2,
      },
      testEnv
    );
  });

  it('OpenAiProvider sends max_completion_tokens and falls back cleanly if a model rejects it', async () => {
    const calls: Array<Record<string, any>> = [];
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (calls.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: "Unsupported parameter: 'max_completion_tokens'" } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [{ message: { content: 'Dental Checkup costs INR 500.' } }],
          usage: { prompt_tokens: 40, completion_tokens: 10 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const provider = new OpenAiProvider('gpt-4o-mini', fetchMock as any);
    const res = await provider.generateCompletion({
      apiKey: 'sk-test',
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Hi' }],
      maxTokens: 200,
    });

    expect(calls[0]).toHaveProperty('max_completion_tokens', 200);
    expect(calls[0]).not.toHaveProperty('max_tokens');
    expect(calls[1]).toHaveProperty('max_tokens', 200);
    expect(res.reply).toBe('Dental Checkup costs INR 500.');
  });

  it('supports Knowledge CRUD across all 6 categories, PDF upload, and cross-tenant isolation', async () => {
    const { prisma, knowledgeItems } = createMockPrisma();
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [{ message: { content: 'Test reply OK' } }],
          usage: { prompt_tokens: 20, completion_tokens: 5 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const registry = new AiProviderRegistry('gpt-4o-mini', fetchMock as any);
    const aiAgentService = new AiAgentService(() => prisma, testEnv, registry);
    const app = createApp({ env: testEnv, getPrisma: () => prisma, aiAgentService });

    for (const type of ['faq', 'product', 'service', 'pricing', 'policy', 'document']) {
      const createRes = await request(app)
        .post('/api/v1/ai-agent/knowledge')
        .set('Authorization', `Bearer ${tokenAdmin1}`)
        .send({ type, title: `${type} title`, content: `${type} details` });
      expect(createRes.status).toBe(201);
      expect(createRes.body.data.type).toBe(type);
    }

    const targetId = knowledgeItems[0].id;
    const patchRes = await request(app)
      .patch(`/api/v1/ai-agent/knowledge/${targetId}`)
      .set('Authorization', `Bearer ${tokenAdmin1}`)
      .send({ title: 'Updated FAQ Title', content: 'Updated FAQ content' });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.data.title).toBe('Updated FAQ Title');

    const crossTenantPatch = await request(app)
      .patch(`/api/v1/ai-agent/knowledge/${targetId}`)
      .set('Authorization', `Bearer ${tokenAdmin2}`)
      .send({ title: 'Hijack' });
    expect(crossTenantPatch.status).toBe(404);

    const pdfBase64 = buildMinimalFlatePdf('Dental Checkup costs INR 500 at Apex Clinic');
    const pdfRes = await request(app)
      .post('/api/v1/ai-agent/knowledge/pdf')
      .set('Authorization', `Bearer ${tokenAdmin1}`)
      .send({ title: 'Clinic Brochure', type: 'document', pdfBase64 });
    expect(pdfRes.status).toBe(201);
    expect(pdfRes.body.data.content).toContain('Dental Checkup costs INR 500');

    const deleteRes = await request(app)
      .delete(`/api/v1/ai-agent/knowledge/${targetId}`)
      .set('Authorization', `Bearer ${tokenAdmin1}`);
    expect(deleteRes.status).toBe(200);
  });

  it('handles WhatsApp inbound auto-reply, lead capture without duplicates, and human handover', async () => {
    const { prisma, knowledgeItems, conversations, leads } = createMockPrisma();
    knowledgeItems.push({
      id: 'kb-price',
      customerId: CUST_1,
      type: 'pricing',
      title: 'Dental Checkup Price',
      content: 'Dental Checkup is INR 500.',
      deletedAt: null,
      updatedAt: new Date(),
    });

    const sentOutbound: Array<{ phone: string; body: string }> = [];
    const dispatchStub = {
      sendDirectMessage: vi.fn(async (input: any) => {
        sentOutbound.push({ phone: input.phone, body: input.body });
        return { messageId: 'out-1', status: 'Sent' };
      }),
    } as unknown as WhatsAppDispatchService;

    let replyIndex = 0;
    const replies = [
      'Dental Checkup costs INR 500. Would you like to book? [LEAD_QUALIFIED: interest=Dental Checkup]',
      'Dental Checkup includes full screening for INR 500. [LEAD_QUALIFIED: interest=Dental Checkup]',
      'Sure, I will connect you with our human team right away. [HANDOVER_NEEDED]',
    ];
    const fetchMock = vi.fn(async () => {
      const content = replies[replyIndex++] ?? 'Hello!';
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 50, completion_tokens: 20 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const registry = new AiProviderRegistry('gpt-4o-mini', fetchMock as any);
    const aiAgentService = new AiAgentService(() => prisma, testEnv, registry, dispatchStub);

    // 1. Qualified lead capture (creates 1 lead, strips tag from WhatsApp text)
    await aiAgentService.handleInboundWhatsAppMessage({
      customerId: CUST_1,
      conversationId: CONV_1,
      fromPhone: '+919876543210',
      bodyText: 'What is the price of Dental Checkup? I want to book.',
      aiPaused: false,
      optedOut: false,
    });
    expect(sentOutbound[0].body).toBe('Dental Checkup costs INR 500. Would you like to book?');
    expect(leads).toHaveLength(1);
    expect(leads[0].attributionMeta?.inquiryMessage).toContain('Dental Checkup');

    // 2. Second qualified message updates existing lead rather than creating duplicate
    await aiAgentService.handleInboundWhatsAppMessage({
      customerId: CUST_1,
      conversationId: CONV_1,
      fromPhone: '+919876543210',
      bodyText: 'Please tell me more about Dental Checkup',
      aiPaused: false,
      optedOut: false,
    });
    expect(leads).toHaveLength(1);

    // 3. Handover request sets Conversation.aiPaused = true
    await aiAgentService.handleInboundWhatsAppMessage({
      customerId: CUST_1,
      conversationId: CONV_1,
      fromPhone: '+919876543210',
      bodyText: 'Connect me to a human agent',
      aiPaused: false,
      optedOut: false,
    });
    expect(conversations[0].aiPaused).toBe(true);
    expect(sentOutbound[2].body).toBe('Sure, I will connect you with our human team right away.');

    // 4. Subsequent message while aiPaused = true is skipped
    await aiAgentService.handleInboundWhatsAppMessage({
      customerId: CUST_1,
      conversationId: CONV_1,
      fromPhone: '+919876543210',
      bodyText: 'Hello?',
      aiPaused: true,
      optedOut: false,
    });
    expect(sentOutbound).toHaveLength(3);
  });

  it('skips AI auto-reply when agentEnabled is false and pauses AI when human replies in Inbox', async () => {
    const { prisma, configs, conversations } = createMockPrisma();
    configs[0].agentEnabled = false;

    const dispatchStub = {
      sendDirectMessage: vi.fn(),
    } as unknown as WhatsAppDispatchService;
    const fetchMock = vi.fn();
    const registry = new AiProviderRegistry('gpt-4o-mini', fetchMock as any);
    const aiAgentService = new AiAgentService(() => prisma, testEnv, registry, dispatchStub);

    await aiAgentService.handleInboundWhatsAppMessage({
      customerId: CUST_1,
      conversationId: CONV_1,
      fromPhone: '+919876543210',
      bodyText: 'Hi there',
      aiPaused: false,
      optedOut: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((dispatchStub.sendDirectMessage as any)).not.toHaveBeenCalled();

    // Human agent replies from WhatsApp Inbox -> sets aiPaused = true
    const conversationsService = new ConversationsService(() => prisma, testEnv);
    await conversationsService.sendMessage(
      CONV_1,
      { type: 'Text', body: 'Hello, this is a human agent helping you.' },
      {
        userId: ADMIN_1,
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        tenantCustomerId: CUST_1,
      }
    );
    expect(conversations[0].aiPaused).toBe(true);
  });

  it('excludes PromptTest and Failed sends from aiRepliesLogged and does not trigger handover on general questions', async () => {
    const { prisma, configs, conversations, logs } = createMockPrisma();
    configs[0].systemInstructions = null;

    let failNextDispatch = false;
    const dispatchStub = {
      sendDirectMessage: vi.fn(async () => {
        if (failNextDispatch) throw new Error('Meta 429 rate limit');
        return { messageId: 'out-ok', status: 'Sent' };
      }),
    } as unknown as WhatsAppDispatchService;

    const capturedPrompts: string[] = [];
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      const parsed = JSON.parse(init.body);
      capturedPrompts.push(parsed.messages?.[0]?.content || '');
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [{ message: { content: 'India is a country in South Asia.' } }],
          usage: { prompt_tokens: 30, completion_tokens: 10 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const registry = new AiProviderRegistry('gpt-4o-mini', fetchMock as any);
    const aiAgentService = new AiAgentService(() => prisma, testEnv, registry, dispatchStub);
    const app = createApp({ env: testEnv, getPrisma: () => prisma, aiAgentService });

    // 1. PromptTest should NOT count toward aiRepliesLogged
    const testRes = await request(app)
      .post('/api/v1/ai-agent/test')
      .set('Authorization', `Bearer ${tokenAdmin1}`)
      .send({ message: 'Where is India?' });
    expect(testRes.status).toBe(200);

    // 2. General factual question via WhatsApp should NOT set aiPaused = true and counts 1 AutoReply
    await aiAgentService.handleInboundWhatsAppMessage({
      customerId: CUST_1,
      conversationId: CONV_1,
      fromPhone: '+919876543210',
      bodyText: 'Where is India?',
      aiPaused: false,
      optedOut: false,
    });
    expect(conversations[0].aiPaused).toBe(false);
    expect(capturedPrompts[1]).toContain('Where is India?');

    // 3. Failed WhatsApp dispatch logs Failed and does NOT increment aiRepliesLogged
    failNextDispatch = true;
    await expect(
      aiAgentService.handleInboundWhatsAppMessage({
        customerId: CUST_1,
        conversationId: CONV_1,
        fromPhone: '+919876543210',
        bodyText: 'Hello again',
        aiPaused: false,
        optedOut: false,
      })
    ).rejects.toThrow('Meta 429 rate limit');

    const getRes = await request(app)
      .get('/api/v1/ai-agent')
      .set('Authorization', `Bearer ${tokenAdmin1}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.config.systemInstructions).toContain('Business Knowledge Base');
    expect(getRes.body.data.stats.aiRepliesLogged).toBe(1);
    expect(logs.some((l) => l.activityType === 'AutoReply' && l.status === 'Failed')).toBe(true);
  });

  it('supports multipart PDF uploads up to 5 MB, rejects >5 MB / invalid / encrypted PDFs, and retrieves PDF knowledge for AI replies', async () => {
    const { prisma, knowledgeItems } = createMockPrisma();
    const capturedPrompts: string[] = [];
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      const parsed = JSON.parse(init.body);
      capturedPrompts.push(parsed.messages?.[0]?.content || '');
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [{ message: { content: 'Answer grounded in PDF.' } }],
          usage: { prompt_tokens: 40, completion_tokens: 10 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const registry = new AiProviderRegistry('gpt-4o-mini', fetchMock as any);
    const aiAgentService = new AiAgentService(() => prisma, testEnv, registry);
    const app = createApp({ env: testEnv, getPrisma: () => prisma, aiAgentService });

    // Build a valid text-based PDF > 2 MB (approx 2.6 MB) to prove multipart bypasses the 2 MB JSON cap
    const page1Text =
      'Company: Arogya Health Clinic. Product: Home Diabetes Care Kit. Exact Price: INR 1499. Service: Full Body Preventive Checkup. Working Hours: Monday to Saturday 9 AM to 7 PM.';
    const largeValidPdf = buildValidPdfBuffer(page1Text, 2_600_000);

    const multipartUpload = await request(app)
      .post('/api/v1/ai-agent/knowledge/pdf')
      .set('Authorization', `Bearer ${tokenAdmin1}`)
      .field('title', 'Clinic Brochure 2026')
      .field('type', 'document')
      .attach('file', largeValidPdf, { filename: 'clinic-brochure.pdf', contentType: 'application/pdf' });

    expect(multipartUpload.status).toBe(201);
    expect(multipartUpload.body.data.content).toContain('Arogya Health Clinic');
    expect(multipartUpload.body.data.content).toContain('INR 1499');

    // Scanned / image-only PDF (valid PDF with < 5 chars of searchable text) must be rejected cleanly
    const scannedPdf = buildValidPdfBuffer('ok', 4096);
    const scannedRes = await request(app)
      .post('/api/v1/ai-agent/knowledge/pdf')
      .set('Authorization', `Bearer ${tokenAdmin1}`)
      .attach('file', scannedPdf, { filename: 'scanned.pdf', contentType: 'application/pdf' });
    expect(scannedRes.status).toBe(400);
    expect(scannedRes.body.error?.message || '').toContain('scanned/image-only');

    // Malformed PDF must be rejected cleanly
    const malformedPdf = Buffer.from('%PDF-1.4\nGARBAGE_CORRUPT_BODY', 'latin1');
    const malformedRes = await request(app)
      .post('/api/v1/ai-agent/knowledge/pdf')
      .set('Authorization', `Bearer ${tokenAdmin1}`)
      .attach('file', malformedPdf, { filename: 'malformed.pdf', contentType: 'application/pdf' });
    expect(malformedRes.status).toBe(400);

    // > 5 MB PDF must be rejected cleanly
    const oversizedPdf = Buffer.concat([Buffer.from('%PDF-1.4\n', 'latin1'), Buffer.alloc(5 * 1024 * 1024 + 1024, 0x41)]);
    const oversizedRes = await request(app)
      .post('/api/v1/ai-agent/knowledge/pdf')
      .set('Authorization', `Bearer ${tokenAdmin1}`)
      .attach('file', oversizedPdf, { filename: 'huge.pdf', contentType: 'application/pdf' });
    expect(oversizedRes.status).toBe(400);

    // Encrypted PDF must be rejected and not saved
    const beforeCount = knowledgeItems.length;
    const encryptedPdf = Buffer.from('%PDF-1.4\n1 0 obj << /Encrypt 2 0 R >> endobj\n%%EOF', 'latin1');
    const encryptedRes = await request(app)
      .post('/api/v1/ai-agent/knowledge/pdf')
      .set('Authorization', `Bearer ${tokenAdmin1}`)
      .attach('file', encryptedPdf, { filename: 'locked.pdf', contentType: 'application/pdf' });
    expect(encryptedRes.status).toBe(400);
    expect(knowledgeItems.length).toBe(beforeCount);

    // Verify 5 questions retrieve the uploaded PDF content into the AI prompt
    const questions = [
      'What is your company name?',
      'Which diabetes product do you sell?',
      'What is the exact price of the Home Diabetes Care Kit?',
      'Which preventive checkup service do you offer?',
      'What are your working hours?',
    ];
    for (const q of questions) {
      const res = await request(app)
        .post('/api/v1/ai-agent/test')
        .set('Authorization', `Bearer ${tokenAdmin1}`)
        .send({ message: q });
      expect(res.status).toBe(200);
    }
    expect(capturedPrompts).toHaveLength(5);
    for (const prompt of capturedPrompts) {
      expect(prompt).toContain('Arogya Health Clinic');
      expect(prompt).toContain('Home Diabetes Care Kit');
      expect(prompt).toContain('INR 1499');
      expect(prompt).toContain('Full Body Preventive Checkup');
      expect(prompt).toContain('Monday to Saturday 9 AM to 7 PM');
    }
  });

  it('exposes Waiting for Agent vs Human Handling state and keeps AI active on other conversations', async () => {
    const { prisma, conversations } = createMockPrisma();
    const CONV_2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    conversations.push({
      id: CONV_2,
      customerId: CUST_1,
      contactId: CONTACT_1,
      channel: 'WhatsApp',
      status: 'Open',
      aiPaused: false,
      optedOut: false,
      lastInboundAt: new Date(),
      lastMessageAt: new Date(),
      contact: { id: CONTACT_1, customerId: CUST_1, name: 'Other Customer', phone: '+919811112222', email: null, deletedAt: null },
      deletedAt: null,
    });

    const sentOutbound: Array<{ phone: string; body: string }> = [];
    const dispatchStub = {
      sendDirectMessage: vi.fn(async (input: any) => {
        sentOutbound.push({ phone: input.phone, body: input.body });
        return { messageId: 'out-1', status: 'Sent' };
      }),
    } as unknown as WhatsAppDispatchService;

    const fetchMock = vi.fn(async (_url: any, init: any) => {
      const parsed = JSON.parse(init.body);
      const userPrompt = String(parsed.messages?.[parsed.messages.length - 1]?.content || '');
      const reply = userPrompt.includes('human')
        ? 'Connecting you to our team. [HANDOVER_NEEDED]'
        : 'AI is active and happy to help!';
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 30, completion_tokens: 10 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const registry = new AiProviderRegistry('gpt-4o-mini', fetchMock as any);
    const aiAgentService = new AiAgentService(() => prisma, testEnv, registry, dispatchStub);
    const conversationsService = new ConversationsService(() => prisma, testEnv);
    const actor = {
      userId: ADMIN_1,
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
      tenantCustomerId: CUST_1,
    };

    // 1. Customer requests human agent on CONV_1 -> aiPaused = true, lastAgentReplyAt = null (Waiting for Agent)
    await aiAgentService.handleInboundWhatsAppMessage({
      customerId: CUST_1,
      conversationId: CONV_1,
      fromPhone: '+919876543210',
      bodyText: 'I want to talk to a human agent',
      aiPaused: false,
      optedOut: false,
    });

    const beforeReplyList = await conversationsService.list({ page: 1, limit: 20 }, actor);
    const conv1Before = beforeReplyList.items.find((c: any) => c.id === CONV_1);
    const conv2Before = beforeReplyList.items.find((c: any) => c.id === CONV_2);
    expect(conv1Before?.aiPaused).toBe(true);
    expect(conv1Before?.lastAgentReplyAt).toBeNull();
    expect(conv2Before?.aiPaused).toBe(false);

    // 2. Human agent replies on CONV_1 -> lastAgentReplyAt populated (Human Handling), aiPaused stays true
    await conversationsService.sendMessage(CONV_1, { type: 'Text', body: 'Hi, agent here to assist you.' }, actor);
    const afterReplyList = await conversationsService.list({ page: 1, limit: 20 }, actor);
    const conv1After = afterReplyList.items.find((c: any) => c.id === CONV_1);
    expect(conv1After?.aiPaused).toBe(true);
    expect(conv1After?.lastAgentReplyAt).not.toBeNull();

    // 3. Subsequent inbound message on CONV_1 (with aiPaused: true) does NOT trigger AI auto-reply
    const countBefore = sentOutbound.length;
    await aiAgentService.handleInboundWhatsAppMessage({
      customerId: CUST_1,
      conversationId: CONV_1,
      fromPhone: '+919876543210',
      bodyText: 'Are you there?',
      aiPaused: true,
      optedOut: false,
    });
    expect(sentOutbound.length).toBe(countBefore);

    // 4. Other conversation CONV_2 continues using AI normally
    await aiAgentService.handleInboundWhatsAppMessage({
      customerId: CUST_1,
      conversationId: CONV_2,
      fromPhone: '+919811112222',
      bodyText: 'Hello!',
      aiPaused: false,
      optedOut: false,
    });
    expect(sentOutbound.length).toBe(countBefore + 1);
    expect(sentOutbound[sentOutbound.length - 1].phone).toBe('+919811112222');
  });

  it('enforces strict two-workspace isolation between Arogya Clinic and Sharma General Store', async () => {
    const { prisma, knowledgeItems, configs } = createMockPrisma();
    configs.push({
      id: 'cfg-2',
      customerId: CUST_2,
      agentEnabled: true,
      automationEnabled: true,
      selectedProvider: 'chatgpt',
      autoFallbackEnabled: true,
      fallbackProvider: null,
      monthlySpendCapUsd: 50,
      systemInstructions: 'Reply as Sharma General Store assistant.',
      settings: { tone: 'Friendly' },
      updatedAt: new Date(),
    });
    knowledgeItems.push(
      {
        id: crypto.randomUUID(),
        customerId: CUST_1,
        type: 'pricing',
        title: 'Arogya Clinic Consultation',
        content: 'Consultation fee at Arogya Clinic is ₹500.',
        deletedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: crypto.randomUUID(),
        customerId: CUST_2,
        type: 'pricing',
        title: 'Sharma General Store Rice',
        content: 'Basmati rice at Sharma General Store is ₹60/kg.',
        deletedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }
    );

    const fetchMock = vi.fn(async (_url: any, init: any) => {
      const parsed = JSON.parse(init.body);
      const system = String(parsed.messages?.[0]?.content || '');
      const reply = system.includes('₹500')
        ? 'Arogya Clinic consultation costs ₹500.'
        : system.includes('₹60/kg')
          ? 'Rice at Sharma General Store costs ₹60/kg.'
          : 'No matching pricing found.';
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 30, completion_tokens: 10 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const registry = new AiProviderRegistry('gpt-4o-mini', fetchMock as any);
    const aiAgentService = new AiAgentService(() => prisma, testEnv, registry);
    const app = createApp({ env: testEnv, getPrisma: () => prisma, aiAgentService });

    const clinicTest = await request(app)
      .post('/api/v1/ai-agent/test')
      .set('Authorization', `Bearer ${tokenAdmin1}`)
      .send({ message: 'What is your price?' });
    expect(clinicTest.status).toBe(200);
    expect(clinicTest.body.data.reply).toContain('₹500');
    expect(clinicTest.body.data.reply).not.toContain('₹60/kg');

    const storeTest = await request(app)
      .post('/api/v1/ai-agent/test')
      .set('Authorization', `Bearer ${tokenAdmin2}`)
      .send({ message: 'What is your price?' });
    expect(storeTest.status).toBe(200);
    expect(storeTest.body.data.reply).toContain('₹60/kg');
    expect(storeTest.body.data.reply).not.toContain('₹500');

    // Spoofing another workspaceId in query/body must return 403 Forbidden
    const spoofGet = await request(app)
      .get(`/api/v1/ai-agent?customerId=${CUST_2}`)
      .set('Authorization', `Bearer ${tokenAdmin1}`);
    expect(spoofGet.status).toBe(403);

    const spoofPost = await request(app)
      .post('/api/v1/ai-agent/test')
      .set('Authorization', `Bearer ${tokenAdmin1}`)
      .send({ customerId: CUST_2, message: 'Leak store rice price' });
    expect(spoofPost.status).toBe(403);
  });
});
