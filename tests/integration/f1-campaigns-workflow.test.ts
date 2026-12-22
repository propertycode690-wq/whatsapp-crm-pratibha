import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { resetInMemoryRateLimiters } from '../../src/middleware/rateLimit';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import * as queues from '../../src/queues';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});

const UUID_CUST_1 = '11111111-1111-4111-8111-111111111111';
const UUID_ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_TPL_1 = '33333333-3333-4333-8333-333333333333';
const UUID_TPL_PENDING = '44444444-4444-4444-8444-444444444444';

function createF1MockPrisma() {
  const contacts = [
    { id: 'c1', customerId: UUID_CUST_1, name: 'VIP User 1', phone: '+919876500001', label: 'VIP', channel: 'WhatsApp', consentStatus: 'Opted_In', deletedAt: null },
    { id: 'c2', customerId: UUID_CUST_1, name: 'VIP OptOut', phone: '+919876500002', label: 'VIP', channel: 'WhatsApp', consentStatus: 'Opted_Out', deletedAt: null },
    { id: 'c3', customerId: UUID_CUST_1, name: 'Regular User', phone: '+919876500003', label: 'Lead', channel: 'WhatsApp', consentStatus: 'Opted_In', deletedAt: null },
  ];
  const templates = [
    { id: UUID_TPL_1, customerId: UUID_CUST_1, name: 'promo_offer', title: 'Promo Offer', category: 'Marketing', language: 'en', body: 'Hi {{1}}, special offer!', status: 'Approved', deletedAt: null },
    { id: UUID_TPL_PENDING, customerId: UUID_CUST_1, name: 'pending_tpl', title: 'Pending Offer', category: 'Marketing', language: 'en', body: 'Hi {{1}}, pending!', status: 'Pending', deletedAt: null },
  ];
  const campaigns: Array<Record<string, unknown>> = [];
  const campaignRecipients: Array<Record<string, unknown>> = [];
  const automations: Array<Record<string, unknown>> = [];
  const automationExecutions: Array<Record<string, unknown>> = [];

  const prisma = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
    contact: {
      findMany: async ({ where }: { where: { customerId: string; label?: string; channel?: string } }) =>
        contacts.filter(
          (c) =>
            c.customerId === where.customerId &&
            (!where.label || c.label === where.label) &&
            (!where.channel || c.channel === where.channel)
        ),
      findFirst: async ({ where }: { where: { customerId: string; phone: string } }) =>
        contacts.find((c) => c.customerId === where.customerId && c.phone === where.phone) ?? null,
    },
    audienceContact: {
      findMany: async () => [],
    },
    whatsAppTemplate: {
      findFirst: async ({ where }: { where: { id: string; customerId: string } }) =>
        templates.find((t) => t.id === where.id && t.customerId === where.customerId) ?? null,
    },
    messagePricing: {
      findUnique: async () => ({ unitPrice: 0.05 }),
    },
    customer: {
      findUnique: async () => ({ walletBalance: 100.0, timezone: 'Asia/Kolkata' }),
    },
    campaign: {
      findMany: async () => campaigns,
      count: async () => campaigns.length,
      findFirst: async ({ where }: { where: { id: string; customerId?: string } }) =>
        campaigns.find((c) => c.id === where.id && (!where.customerId || c.customerId === where.customerId)) ?? null,
      findUnique: async ({ where }: { where: { id: string } }) =>
        campaigns.find((c) => c.id === where.id) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), deletedAt: null, ...data };
        campaigns.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const item = campaigns.find((c) => c.id === where.id);
        if (!item) throw new Error('Not found');
        Object.assign(item, data);
        return item;
      },
    },
    campaignRecipient: {
      count: async ({ where }: { where: { campaignId: string; status?: string | { in: string[] } } }) =>
        campaignRecipients.filter((r) => {
          if (r.campaignId !== where.campaignId) return false;
          if (!where.status) return true;
          if (typeof where.status === 'string') return r.status === where.status;
          return where.status.in.includes(String(r.status));
        }).length,
      createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
        for (const r of data) {
          campaignRecipients.push({ id: crypto.randomUUID(), ...r });
        }
        return { count: data.length };
      },
    },
    automation: {
      findMany: async () => automations,
      count: async () => automations.length,
      findFirst: async ({ where }: { where: { id: string; customerId?: string } }) =>
        automations.find((a) => a.id === where.id && (!where.customerId || a.customerId === where.customerId)) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), deletedAt: null, ...data };
        automations.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const item = automations.find((a) => a.id === where.id);
        if (!item) throw new Error('Not found');
        Object.assign(item, data);
        return item;
      },
    },
    automationExecution: {
      findMany: async () => automationExecutions,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const rec = { id: crypto.randomUUID(), executedAt: new Date(), ...data };
        automationExecutions.push(rec);
        return rec;
      },
    },
    scheduledAutomationJob: {
      findFirst: async () => null,
    },
  };

  return { prisma: prisma as unknown as PrismaClient, contacts, campaigns, campaignRecipients, automations, automationExecutions };
}

describe('Module F1: WA-4 Broadcasts & WA-6 Visual Workflow Builder', () => {
  let mock: ReturnType<typeof createF1MockPrisma>;
  let mockDispatch: { sendDirectMessage: ReturnType<typeof vi.fn> };
  let automationsService: AutomationsService;
  let app: ReturnType<typeof createApp>;
  let adminToken: string;

  beforeEach(() => {
    resetInMemoryRateLimiters();
    vi.restoreAllMocks();
    mock = createF1MockPrisma();
    mockDispatch = {
      sendDirectMessage: vi.fn().mockResolvedValue({ ok: true, externalMessageId: 'wamid.test.123' }),
    };
    const campaignsService = new CampaignsService(
      () => mock.prisma,
      mockDispatch as unknown as WhatsAppDispatchService
    );
    automationsService = new AutomationsService(
      () => mock.prisma,
      mockDispatch as unknown as WhatsAppDispatchService
    );
    app = createApp({
      env: testEnv,
      campaignsService,
      automationsService,
    });
    adminToken = signAccessToken(
      {
        sub: UUID_ADMIN_1,
        customerId: UUID_CUST_1,
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        email: 'admin@acme.com',
      },
      testEnv
    );
  });

  it('WA-4: estimates segment cost excluding Opted_Out, creates segmented campaign, sends test message, and transitions pause/resume/cancel', async () => {
    const estRes = await request(app)
      .post('/api/v1/campaigns/estimate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        templateId: UUID_TPL_1,
        segment: { source: 'CONTACTS_FILTER', label: 'VIP' },
      });

    expect(estRes.status).toBe(200);
    expect(estRes.body.data).toMatchObject({
      totalMatching: 2,
      optedInCount: 1,
      suppressedCount: 1,
      pricingCategory: 'Marketing',
      unitPrice: 0.05,
      estimatedTotalCost: 0.05,
      sufficientBalance: true,
    });

    const testSendRes = await request(app)
      .post('/api/v1/campaigns/test-send')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        templateId: UUID_TPL_1,
        phone: '+91 98765-00001',
        name: 'VIP User 1',
      });
    expect(testSendRes.status).toBe(200);
    expect(testSendRes.body.data.ok).toBe(true);
    expect(mockDispatch.sendDirectMessage).toHaveBeenCalledTimes(1);

    const futureDate = new Date(Date.now() + 86_400_000).toISOString();
    const createRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'VIP Diwali Broadcast',
        templateId: UUID_TPL_1,
        audienceSource: 'CONTACTS_FILTER',
        segment: { source: 'CONTACTS_FILTER', label: 'VIP' },
        scheduledFor: futureDate,
        timezone: 'Asia/Kolkata',
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.data.status).toBe('Scheduled');
    expect(createRes.body.data.totalRecipients).toBe(1);
    expect(mock.campaignRecipients).toHaveLength(1);

    const campId = createRes.body.data.id as string;
    const pauseRes = await request(app)
      .post(`/api/v1/campaigns/${campId}/pause`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body.data.status).toBe('Paused');

    // Resuming a future-scheduled campaign restores Scheduled (not Running)
    const resumeRes = await request(app)
      .post(`/api/v1/campaigns/${campId}/resume`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.data.status).toBe('Scheduled');

    const cancelRes = await request(app)
      .post(`/api/v1/campaigns/${campId}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data.status).toBe('Cancelled');
  });

  it('WA-4: supports >1000 segmented contacts, blocks unapproved templates, and rate-limits test-send', async () => {
    for (let i = 0; i < 1050; i += 1) {
      mock.contacts.push({
        id: `bulk-${i}`,
        customerId: UUID_CUST_1,
        name: `Bulk ${i}`,
        phone: `+919900${String(i).padStart(6, '0')}`,
        label: 'BULK1050',
        channel: 'WhatsApp',
        consentStatus: 'Opted_In',
        deletedAt: null,
      });
    }

    const bulkRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Large Segment Broadcast',
        templateId: UUID_TPL_1,
        audienceSource: 'CONTACTS_FILTER',
        segment: { source: 'CONTACTS_FILTER', label: 'BULK1050' },
      });
    expect(bulkRes.status).toBe(201);
    expect(bulkRes.body.data.totalRecipients).toBe(1050);

    const unapprovedCamp = await request(app)
      .post('/api/v1/campaigns')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Pending Template Campaign',
        templateId: UUID_TPL_PENDING,
        audienceSource: 'MANUAL',
        recipients: [{ name: 'User', phone: '+919876500001' }],
      });
    expect(unapprovedCamp.status).toBe(201);

    const blockedSend = await request(app)
      .post(`/api/v1/campaigns/${unapprovedCamp.body.data.id}/send`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(blockedSend.status).toBe(400);

    for (let i = 0; i < 15; i += 1) {
      const ok = await request(app)
        .post('/api/v1/campaigns/test-send')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ templateId: UUID_TPL_1, phone: '+919876500001', name: 'Rate' });
      expect(ok.status).toBe(200);
    }
    const limited = await request(app)
      .post('/api/v1/campaigns/test-send')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ templateId: UUID_TPL_1, phone: '+919876500001', name: 'Rate' });
    expect(limited.status).toBe(429);
  });

  it('WA-6: queues async delay node via BullMQ, resumes workflow from next node, and blocks SSRF DNS rebinding & redirects', async () => {
    const dnsSpy = vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ received: true }), { status: 200 })
    );
    const enqueueSpy = vi.spyOn(queues, 'enqueueAutomationJob').mockResolvedValue({ queued: true, delayed: true });

    const workflowGraph = {
      version: 1,
      nodes: [
        { id: 'n-trig', type: 'trigger', label: 'Lead Trigger', config: { eventType: 'lead.created' } },
        { id: 'n-filt', type: 'filter', label: 'Has Phone', config: { field: 'phone', operator: 'exists' } },
        { id: 'n-delay', type: 'delay', label: 'Wait 5m', config: { delayMinutes: 5 } },
        { id: 'n-branch', type: 'branch', label: 'Confirm Branch', config: { keywords: 'yes, confirm' } },
        { id: 'n-act', type: 'action', label: 'Send Confirm WA', config: { message: 'Confirmed for {{name}}' } },
        { id: 'n-hook', type: 'webhook', label: 'Notify ERP', config: { url: 'https://hooks.example.com/crm', secret: 'mysecret' } },
      ],
      edges: [
        { id: 'e1', source: 'n-trig', target: 'n-filt', condition: 'default' },
        { id: 'e2', source: 'n-filt', target: 'n-delay', condition: 'true' },
        { id: 'e3', source: 'n-delay', target: 'n-branch', condition: 'default' },
        { id: 'e4', source: 'n-branch', target: 'n-act', condition: 'matched' },
        { id: 'e5', source: 'n-act', target: 'n-hook', condition: 'default' },
      ],
    };

    const createRes = await request(app)
      .post('/api/v1/automations')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Visual Booking Flow',
        type: 'visual_workflow',
        triggerType: 'EXTERNAL_EVENT',
        status: 'Active',
        conditions: { workflowGraph },
      });

    expect(createRes.status).toBe(201);
    const autoId = createRes.body.data.id as string;

    // 1. Live execution pauses at delay node and enqueues BullMQ delayed resume job
    const execRes = await request(app)
      .post(`/api/v1/automations/${autoId}/execute`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        recipientName: 'VIP User 1',
        recipientPhone: '+919876500001',
        replyText: 'Yes, please confirm',
        isTest: false,
      });

    expect(execRes.status).toBe(201);
    expect(execRes.body.data.status).toBe('Success');
    expect(execRes.body.data.stepResults).toHaveLength(3);
    expect(execRes.body.data.stepResults[2].status).toBe('scheduled');
    expect(enqueueSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        automationId: autoId,
        workflowResumeNodeId: 'n-branch',
      }),
      { delayMs: 300_000 }
    );
    expect(mockDispatch.sendDirectMessage).not.toHaveBeenCalled();

    // 2. Worker resumes from n-branch and completes action + webhook
    await automationsService.runAutomationJob({
      customerId: UUID_CUST_1,
      automationId: autoId,
      recipientName: 'VIP User 1',
      recipientPhone: '+919876500001',
      replyText: 'Yes, please confirm',
      workflowResumeNodeId: 'n-branch',
      isTest: false,
    });
    expect(mockDispatch.sendDirectMessage).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 3. SSRF DNS-rebinding & 3xx redirect blocking
    dnsSpy.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }] as never);
    const rebindAuto = await request(app)
      .post('/api/v1/automations')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'SSRF Test',
        type: 'visual_workflow',
        triggerType: 'EXTERNAL_EVENT',
        status: 'Active',
        conditions: {
          workflowGraph: {
            version: 1,
            nodes: [
              { id: 't1', type: 'trigger', label: 'Start', config: {} },
              { id: 'h1', type: 'http', label: 'Bad Host', config: { method: 'POST', url: 'https://rebind.example.com/internal' } },
            ],
            edges: [{ id: 'e1', source: 't1', target: 'h1', condition: 'default' }],
          },
        },
      });
    const rebindRes = await request(app)
      .post(`/api/v1/automations/${rebindAuto.body.data.id}/test`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ recipientName: 'User', recipientPhone: '+919876500001' });
    expect(rebindRes.body.data.status).toBe('Failed');

    dnsSpy.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }] as never);
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1' } }));
    const redirectRes = await request(app)
      .post(`/api/v1/automations/${rebindAuto.body.data.id}/test`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ recipientName: 'User', recipientPhone: '+919876500001' });
    expect(redirectRes.body.data.status).toBe('Failed');
    expect(redirectRes.body.data.reason).toContain('redirect');
  });
});
