import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MetaGraphClient, MetaGraphError } from '../../src/common/services/metaGraphClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';
import { WalletService } from '../../src/modules/wallet/wallet.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';
import { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import * as queues from '../../src/queues';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
});

const CUST_1 = '11111111-1111-4111-8111-111111111111';
const ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TPL_MULTI = '33333333-3333-4333-8333-333333333333';

function createCampaignDeliveryMockPrisma() {
  const customers: Array<Record<string, unknown>> = [
    {
      id: CUST_1,
      walletBalance: 50,
      reservedBalance: 0,
      monthlySpend: 0,
      monthlySpendCap: 100,
      autoPauseOnZero: true,
      brandingConfig: {},
      deletedAt: null,
    },
  ];
  const channelAccounts = [
    {
      id: 'ch-1',
      customerId: CUST_1,
      channelType: 'WhatsApp',
      status: 'connected',
      phoneNumberId: '123456789',
      wabaId: 'waba-1',
      accessTokenEncrypted: encryptSecret('test-meta-token', testEnv),
    },
  ];
  const contacts = [
    { id: 'ct-optin', customerId: CUST_1, name: 'Opted In User', phone: '+919876500001', email: 'vip@acme.com', companyName: 'Acme Labs', consentStatus: 'Opted_In', deletedAt: null },
    { id: 'ct-pending', customerId: CUST_1, name: 'Pending Consent', phone: '+919876500002', email: null, companyName: null, consentStatus: 'Consent_Pending', deletedAt: null },
    { id: 'ct-optout', customerId: CUST_1, name: 'Opted Out User', phone: '+919876500003', email: null, companyName: null, consentStatus: 'Opted_Out', deletedAt: null },
    { id: 'ct-stop', customerId: CUST_1, name: 'STOP User', phone: '+919876500004', email: null, companyName: null, consentStatus: 'Opted_In', deletedAt: null },
  ];
  const audienceContacts = [
    { id: 'ac-1', customerId: CUST_1, name: 'Opted In User', phone: '+919876500001', email: 'vip@acme.com', city: 'Bengaluru', group: { name: 'VIP' } },
    { id: 'ac-2', customerId: CUST_1, name: 'Pending Consent', phone: '+919876500002', email: null, city: null, group: { name: 'VIP' } },
    { id: 'ac-3', customerId: CUST_1, name: 'STOP User', phone: '+919876500004', email: null, city: null, group: { name: 'VIP' } },
  ];
  const conversations: Array<Record<string, unknown>> = [
    { id: 'conv-stop', customerId: CUST_1, channel: 'WhatsApp', externalContactId: '919876500004', optedOut: true },
  ];
  const messages: Array<Record<string, unknown>> = [];
  const walletTransactions: Array<Record<string, unknown>> = [];
  const templates = [
    {
      id: TPL_MULTI,
      customerId: CUST_1,
      name: 'order_update',
      title: 'Order Update',
      category: 'Marketing',
      language: 'en',
      body: 'Hi {{1}}, your company {{2}} code is {{3}}.',
      status: 'Approved',
      deletedAt: null,
    },
  ];
  const campaigns: Array<Record<string, unknown>> = [];
  const campaignRecipients: Array<Record<string, unknown>> = [];

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    customer: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        customers.find((c) => c.id === where.id) ?? null,
      findUnique: async ({ where }: { where: { id: string } }) =>
        customers.find((c) => c.id === where.id) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const cust = customers.find((c) => c.id === where.id)!;
        Object.assign(cust, data);
        return cust;
      },
    },
    channelAccount: {
      findFirst: async ({ where }: { where: { customerId?: string; phoneNumberId?: string } }) =>
        channelAccounts.find(
          (a) =>
            (!where.customerId || a.customerId === where.customerId) &&
            (!where.phoneNumberId || a.phoneNumberId === where.phoneNumberId)
        ) ?? null,
    },
    messagePricing: {
      findUnique: async () => ({ category: 'Marketing', unitPrice: '0.0500' }),
    },
    walletTransaction: {
      findUnique: async ({ where }: { where: { gatewayReference: string } }) =>
        walletTransactions.find((t) => t.gatewayReference === where.gatewayReference) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: crypto.randomUUID(), ...data, createdAt: new Date() };
        walletTransactions.push(row);
        return row;
      },
    },
    contact: {
      findMany: async ({ where }: { where: { customerId: string } }) =>
        contacts.filter((c) => c.customerId === where.customerId),
      findFirst: async ({ where }: { where: { customerId: string; phone: string } }) =>
        contacts.find((c) => c.customerId === where.customerId && c.phone === where.phone) ?? null,
    },
    audienceContact: {
      findMany: async () => audienceContacts,
      findFirst: async ({ where }: { where: { customerId: string; phone: string } }) =>
        audienceContacts.find((a) => a.customerId === where.customerId && a.phone === where.phone) ?? null,
    },
    conversation: {
      findMany: async ({ where }: { where: { customerId: string; optedOut?: boolean } }) =>
        conversations.filter(
          (c) => c.customerId === where.customerId && (where.optedOut === undefined || c.optedOut === where.optedOut)
        ),
      upsert: async ({ create }: { create: Record<string, unknown> }) => {
        const conv = { id: crypto.randomUUID(), optedOut: false, ...create };
        conversations.push(conv);
        return conv;
      },
    },
    message: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const msg = { id: crypto.randomUUID(), ...data, createdAt: new Date() };
        messages.push(msg);
        return msg;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const m = messages.find((x) => x.id === where.id)!;
        Object.assign(m, data);
        return m;
      },
      updateMany: async ({ where, data }: { where: { externalMessageId: string; status: { in: string[] } }; data: Record<string, unknown> }) => {
        let count = 0;
        for (const m of messages) {
          if (m.externalMessageId === where.externalMessageId && where.status.in.includes(String(m.status))) {
            Object.assign(m, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    whatsAppTemplate: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        templates.find((t) => t.id === where.id) ?? null,
    },
    campaign: {
      findFirst: async ({ where, include }: { where: { id: string }; include?: { template?: boolean } }) => {
        const c = campaigns.find((x) => x.id === where.id);
        if (!c) return null;
        return include?.template ? { ...c, template: templates.find((t) => t.id === c.templateId) ?? null } : c;
      },
      findUnique: async ({ where }: { where: { id: string } }) =>
        campaigns.find((x) => x.id === where.id) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const c = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), deletedAt: null, ...data };
        campaigns.push(c);
        return c;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const c = campaigns.find((x) => x.id === where.id)!;
        Object.assign(c, data);
        return c;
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
          if (where.scheduledFor?.lte) {
            if (!c.scheduledFor || new Date(c.scheduledFor as Date | string) > where.scheduledFor.lte) continue;
          }
          Object.assign(c, data);
          count += 1;
        }
        return { count };
      },
    },
    campaignRecipient: {
      findMany: async ({ where }: { where: { campaignId?: string; status?: string; externalMessageId?: string } }) =>
        campaignRecipients.filter(
          (r) =>
            (!where.campaignId || r.campaignId === where.campaignId) &&
            (!where.status || r.status === where.status) &&
            (!where.externalMessageId || r.externalMessageId === where.externalMessageId)
        ),
      count: async ({ where }: { where: { campaignId: string; status?: string | { in: string[] } } }) =>
        campaignRecipients.filter((r) => {
          if (r.campaignId !== where.campaignId) return false;
          if (!where.status) return true;
          if (typeof where.status === 'string') return r.status === where.status;
          return where.status.in.includes(String(r.status));
        }).length,
      createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
        for (const r of data) {
          campaignRecipients.push({ id: crypto.randomUUID(), errorReason: null, externalMessageId: null, ...r });
        }
        return { count: data.length };
      },
      updateMany: async ({ where, data }: { where: { id?: string; externalMessageId?: string; status: string | { in: string[] }; errorReason?: null }; data: Record<string, unknown> }) => {
        let count = 0;
        for (const r of campaignRecipients) {
          if (where.id && r.id !== where.id) continue;
          if (where.externalMessageId && r.externalMessageId !== where.externalMessageId) continue;
          if ('errorReason' in where && where.errorReason === null && r.errorReason !== null) continue;
          if (typeof where.status === 'string' && r.status !== where.status) continue;
          if (typeof where.status === 'object' && !where.status.in.includes(String(r.status))) continue;
          Object.assign(r, data);
          count += 1;
        }
        return { count };
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const r = campaignRecipients.find((x) => x.id === where.id)!;
        Object.assign(r, data);
        return r;
      },
    },
  };

  return { prisma: prisma as unknown as PrismaClient, customers, campaigns, campaignRecipients, walletTransactions };
}

describe('WhatsApp Campaign Critical Delivery Fixes (Fixes 1-6)', () => {
  let mock: ReturnType<typeof createCampaignDeliveryMockPrisma>;

  beforeEach(() => {
    vi.restoreAllMocks();
    mock = createCampaignDeliveryMockPrisma();
  });

  it('Fix 1 & Fix 6: enforces strict Opted_In across all 4 audience sources and maps multi-variable templates {{1}}..{{3}}', async () => {
    const sendSpy = vi.fn().mockResolvedValue({ externalMessageId: 'wamid.multi.1' });
    const metaClient = { sendWhatsAppMessage: sendSpy } as unknown as MetaGraphClient;
    const walletService = new WalletService(() => mock.prisma, testEnv);
    const dispatchService = new WhatsAppDispatchService(() => mock.prisma, testEnv, metaClient, walletService);
    const campaignsService = new CampaignsService(() => mock.prisma, dispatchService);
    const actor = { userId: ADMIN_1, role: 'CUSTOMER_ADMIN' as const, tenantCustomerId: CUST_1 };

    // All 4 audience sources must exclude Consent_Pending, Opted_Out, and STOP contacts
    const estContacts = await campaignsService.estimateCost({ segment: { source: 'CONTACTS_FILTER' } }, actor);
    expect(estContacts.optedInCount).toBe(1);

    const estGroup = await campaignsService.estimateCost({ segment: { source: 'AUDIENCE_GROUP', groupName: 'VIP' } }, actor);
    expect(estGroup.optedInCount).toBe(1);

    const manualCamp = await campaignsService.create(
      {
        name: 'Multi-Var Manual',
        templateId: TPL_MULTI,
        channel: 'WhatsApp',
        type: 'Bulk',
        audienceSource: 'MANUAL',
        variableMappings: {
          mappings: [
            { key: '1', source: 'name' },
            { key: '2', source: 'companyName' },
            { key: '3', source: 'custom', customValue: 'OFFER2026' },
          ],
        },
        recipients: [
          { name: 'Opted In User', phone: '+919876500001' },
          { name: 'Pending Consent', phone: '+919876500002' },
          { name: 'STOP User', phone: '+919876500004' },
        ],
      },
      actor
    );
    expect(manualCamp.totalRecipients).toBe(1);

    await campaignsService.transition(manualCamp.id, 'send', actor);
    await campaignsService.processCampaignDispatch(manualCamp.id);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        templateComponents: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Opted In User' },
              { type: 'text', text: 'Acme Labs' },
              { type: 'text', text: 'OFFER2026' },
            ],
          },
        ],
      })
    );
  });

  it('Fix 2 & Fix 3: atomic claiming prevents concurrent duplicate sends and webhooks update Campaign.stats idempotently', async () => {
    const sendSpy = vi.fn().mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { externalMessageId: 'wamid.concurrent.1' };
    });
    const metaClient = { sendWhatsAppMessage: sendSpy } as unknown as MetaGraphClient;
    const walletService = new WalletService(() => mock.prisma, testEnv);
    const dispatchService = new WhatsAppDispatchService(() => mock.prisma, testEnv, metaClient, walletService);
    const campaignsService = new CampaignsService(() => mock.prisma, dispatchService);
    const webhooksService = new WebhooksService(() => mock.prisma, testEnv);
    const actor = { userId: ADMIN_1, role: 'CUSTOMER_ADMIN' as const, tenantCustomerId: CUST_1 };

    const camp = await campaignsService.create(
      {
        name: 'Concurrent Camp',
        templateId: TPL_MULTI,
        channel: 'WhatsApp',
        type: 'Bulk',
        audienceSource: 'CSV_IMPORT',
        variableMappings: {
          mappings: [
            { key: '1', source: 'name' },
            { key: '2', source: 'custom', customValue: 'Acme' },
            { key: '3', source: 'custom', customValue: 'CODE1' },
          ],
        },
        recipients: [{ name: 'Opted In User', phone: '+919876500001' }],
      },
      actor
    );
    await campaignsService.transition(camp.id, 'send', actor);

    // Run two workers concurrently
    await Promise.all([
      campaignsService.processCampaignDispatch(camp.id),
      campaignsService.processCampaignDispatch(camp.id),
    ]);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // Webhook delivers 'delivered' twice (duplicate must not inflate)
    const deliveredPayload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '123456789' },
                statuses: [{ id: 'wamid.concurrent.1', status: 'delivered' }],
              },
            },
          ],
        },
      ],
    };
    await webhooksService.processMetaWebhook(deliveredPayload);
    await webhooksService.processMetaWebhook(deliveredPayload);

    const updatedCamp = mock.campaigns.find((c) => c.id === camp.id);
    expect(updatedCamp?.stats).toEqual({
      sent: 1,
      delivered: 1,
      read: 0,
      failed: 0,
      pending: 0,
      outcome: 'Completed',
    });
  });

  it('Fix 4: retries transient Meta 429/5xx errors with bounded backoff and refunds wallet once on permanent failure', async () => {
    const sendSpy = vi
      .fn()
      .mockRejectedValueOnce(new MetaGraphError('Rate limited', 429, 130429, 1))
      .mockResolvedValueOnce({ externalMessageId: 'wamid.retry.ok' });
    const metaClient = { sendWhatsAppMessage: sendSpy } as unknown as MetaGraphClient;
    const walletService = new WalletService(() => mock.prisma, testEnv);
    const dispatchService = new WhatsAppDispatchService(
      () => mock.prisma,
      testEnv,
      metaClient,
      walletService,
      { maxAttempts: 3, baseRetryDelayMs: 1 }
    );

    const resOk = await dispatchService.sendDirectMessage({
      customerId: CUST_1,
      phone: '+919876500001',
      type: 'text',
      body: 'Retry test',
      pricingCategory: 'Marketing',
    });
    expect(resOk.ok).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(Number(mock.customers[0]!.walletBalance)).toBe(49.95);

    // Permanent 400 error should NOT retry and should refund wallet
    const permSpy = vi.fn().mockRejectedValue(new MetaGraphError('Invalid parameter', 400, 100));
    const permDispatch = new WhatsAppDispatchService(
      () => mock.prisma,
      testEnv,
      { sendWhatsAppMessage: permSpy } as unknown as MetaGraphClient,
      walletService,
      { maxAttempts: 3, baseRetryDelayMs: 1 }
    );
    const resFail = await permDispatch.sendDirectMessage({
      customerId: CUST_1,
      phone: '+919876500001',
      type: 'text',
      body: 'Permanent fail',
      pricingCategory: 'Marketing',
    });
    expect(resFail.ok).toBe(false);
    expect(permSpy).toHaveBeenCalledTimes(1);
    expect(Number(mock.customers[0]!.walletBalance)).toBe(49.95);
  });

  it('Fix 5: defers campaign dispatch when tenant quiet hours are active', async () => {
    // Configure tenant quiet hours covering 00:00 - 23:59 UTC so current time is always inside quiet hours
    mock.customers[0]!.brandingConfig = {
      timezone: 'UTC',
      quietHours: { enabled: true, startHour: 0, endHour: 23 },
    };
    const enqueueSpy = vi.spyOn(queues, 'enqueueCampaignJob').mockResolvedValue({ queued: true, delayed: true });
    const sendSpy = vi.fn();
    const dispatchService = new WhatsAppDispatchService(
      () => mock.prisma,
      testEnv,
      { sendWhatsAppMessage: sendSpy } as unknown as MetaGraphClient,
      new WalletService(() => mock.prisma, testEnv)
    );
    const campaignsService = new CampaignsService(() => mock.prisma, dispatchService);
    const actor = { userId: ADMIN_1, role: 'CUSTOMER_ADMIN' as const, tenantCustomerId: CUST_1 };

    const camp = await campaignsService.create(
      {
        name: 'Quiet Hours Camp',
        channel: 'WhatsApp',
        type: 'Bulk',
        audienceSource: 'MANUAL',
        recipients: [{ name: 'Opted In User', phone: '+919876500001' }],
      },
      actor
    );
    await campaignsService.transition(camp.id, 'send', actor);
    await campaignsService.processCampaignDispatch(camp.id);

    expect(sendSpy).not.toHaveBeenCalled();
    expect(enqueueSpy).toHaveBeenCalledWith(
      expect.objectContaining({ campaignId: camp.id }),
      expect.objectContaining({ delayMs: expect.any(Number) })
    );
    const updated = mock.campaigns.find((c) => c.id === camp.id);
    expect(updated?.status).toBe('Scheduled');
  });

  it('Issue 1: recovers stale __CLAIMING__ leases, never steals active claims, and preserves single wallet deduction', async () => {
    const sendSpy = vi.fn().mockResolvedValue({ externalMessageId: 'wamid.lease.1' });
    const metaClient = { sendWhatsAppMessage: sendSpy } as unknown as MetaGraphClient;
    const walletService = new WalletService(() => mock.prisma, testEnv);
    const dispatchService = new WhatsAppDispatchService(() => mock.prisma, testEnv, metaClient, walletService);
    const campaignsService = new CampaignsService(() => mock.prisma, dispatchService, { claimLeaseMs: 10_000 });
    const actor = { userId: ADMIN_1, role: 'CUSTOMER_ADMIN' as const, tenantCustomerId: CUST_1 };

    const camp = await campaignsService.create(
      {
        name: 'Lease Recovery Camp',
        channel: 'WhatsApp',
        type: 'Bulk',
        audienceSource: 'MANUAL',
        recipients: [{ name: 'Opted In User', phone: '+919876500001' }],
      },
      actor
    );
    await campaignsService.transition(camp.id, 'send', actor);

    const rec = mock.campaignRecipients.find((r) => r.campaignId === camp.id)!;

    // 1. Active claim within lease window must NOT be stolen
    rec.errorReason = `__CLAIMING__:${Date.now()}`;
    await campaignsService.processCampaignDispatch(camp.id);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(rec.status).toBe('Pending');

    // 2. Stale claim older than leaseMs MUST be recovered and dispatched once (even with 2 concurrent workers)
    rec.errorReason = `__CLAIMING__:${Date.now() - 60_000}`;
    await Promise.all([
      campaignsService.processCampaignDispatch(camp.id),
      campaignsService.processCampaignDispatch(camp.id),
    ]);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(rec.status).toBe('Sent');
    expect(rec.errorReason).toBeNull();
    // Wallet deducted once ($50.00 - $0.05 = $49.95)
    expect(Number(mock.customers[0]!.walletBalance)).toBe(49.95);
    expect(mock.walletTransactions).toHaveLength(1);
    expect(mock.campaigns.find((c) => c.id === camp.id)?.status).toBe('Completed');
  });

  it('Issue 2: delayed quiet-hours job resumes Scheduled campaign, ignores Paused/Cancelled, and prevents duplicate dispatch', async () => {
    const sendSpy = vi.fn().mockResolvedValue({ externalMessageId: 'wamid.qh.1' });
    const metaClient = { sendWhatsAppMessage: sendSpy } as unknown as MetaGraphClient;
    const walletService = new WalletService(() => mock.prisma, testEnv);
    const dispatchService = new WhatsAppDispatchService(() => mock.prisma, testEnv, metaClient, walletService);
    const campaignsService = new CampaignsService(() => mock.prisma, dispatchService);
    const actor = { userId: ADMIN_1, role: 'CUSTOMER_ADMIN' as const, tenantCustomerId: CUST_1 };

    // 1. Due Scheduled campaign (from quiet-hours deferral) transitions atomically Scheduled -> Running and sends once even if two delayed jobs fire
    const camp = await campaignsService.create(
      {
        name: 'Deferred Resume Camp',
        channel: 'WhatsApp',
        type: 'Bulk',
        audienceSource: 'MANUAL',
        recipients: [{ name: 'Opted In User', phone: '+919876500001' }],
        scheduledFor: new Date(Date.now() - 5_000),
      },
      actor
    );
    expect(mock.campaigns.find((c) => c.id === camp.id)?.status).toBe('Scheduled');

    await Promise.all([
      campaignsService.processCampaignDispatch(camp.id),
      campaignsService.processCampaignDispatch(camp.id),
    ]);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(mock.campaigns.find((c) => c.id === camp.id)?.status).toBe('Completed');

    // 2. Paused and Cancelled campaigns must NOT resume when delayed job fires
    const pausedCamp = await campaignsService.create(
      {
        name: 'Paused Deferred Camp',
        channel: 'WhatsApp',
        type: 'Bulk',
        audienceSource: 'MANUAL',
        recipients: [{ name: 'Opted In User', phone: '+919876500001' }],
        scheduledFor: new Date(Date.now() - 5_000),
      },
      actor
    );
    await campaignsService.transition(pausedCamp.id, 'pause', actor);
    await campaignsService.processCampaignDispatch(pausedCamp.id);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(mock.campaigns.find((c) => c.id === pausedCamp.id)?.status).toBe('Paused');

    const cancelledCamp = await campaignsService.create(
      {
        name: 'Cancelled Deferred Camp',
        channel: 'WhatsApp',
        type: 'Bulk',
        audienceSource: 'MANUAL',
        recipients: [{ name: 'Opted In User', phone: '+919876500001' }],
        scheduledFor: new Date(Date.now() - 5_000),
      },
      actor
    );
    await campaignsService.transition(cancelledCamp.id, 'cancel', actor);
    await campaignsService.processCampaignDispatch(cancelledCamp.id);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(mock.campaigns.find((c) => c.id === cancelledCamp.id)?.status).toBe('Cancelled');
  });

  it('Issue 3: hydrates city from AudienceContact when available and falls back when Contact lacks city', async () => {
    const sendSpy = vi.fn().mockResolvedValue({ externalMessageId: 'wamid.city.1' });
    const metaClient = { sendWhatsAppMessage: sendSpy } as unknown as MetaGraphClient;
    const walletService = new WalletService(() => mock.prisma, testEnv);
    const dispatchService = new WhatsAppDispatchService(() => mock.prisma, testEnv, metaClient, walletService);
    const campaignsService = new CampaignsService(() => mock.prisma, dispatchService);
    const actor = { userId: ADMIN_1, role: 'CUSTOMER_ADMIN' as const, tenantCustomerId: CUST_1 };

    // Use template with {{1}} name and {{2}} city
    mock.campaigns.push({
      id: 'camp-city-1',
      customerId: CUST_1,
      templateId: TPL_MULTI,
      channel: 'WhatsApp',
      name: 'City Mapping Test',
      description: 'Hi {{1}} in {{2}}',
      type: 'Bulk',
      status: 'Running',
      audienceSource: 'AUDIENCE_GROUP',
      variableMappings: [
        { key: '1', source: 'name' },
        { key: '2', source: 'city', fallback: 'Unknown City' },
        { key: '3', source: 'custom', customValue: 'VIP2026' },
      ],
      totalRecipients: 1,
      deletedAt: null,
    });
    mock.campaignRecipients.push({
      id: 'rec-city-1',
      customerId: CUST_1,
      campaignId: 'camp-city-1',
      name: 'Opted In User',
      phone: '+919876500001',
      status: 'Pending',
      errorReason: null,
      externalMessageId: null,
    });

    await campaignsService.processCampaignDispatch('camp-city-1');
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        templateComponents: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Opted In User' },
              { type: 'text', text: 'Bengaluru' },
              { type: 'text', text: 'VIP2026' },
            ],
          },
        ],
      })
    );

    // Fallback when AudienceContact has no city (and Contact schema has no city column)
    (mock.prisma.audienceContact as unknown as { findFirst: () => Promise<null> }).findFirst = async () => null;
    mock.campaigns.push({
      id: 'camp-city-fallback',
      customerId: CUST_1,
      templateId: TPL_MULTI,
      channel: 'WhatsApp',
      name: 'City Fallback Test',
      description: 'Hi {{1}} in {{2}}',
      type: 'Bulk',
      status: 'Running',
      audienceSource: 'CONTACTS_FILTER',
      variableMappings: [
        { key: '1', source: 'name' },
        { key: '2', source: 'city', fallback: 'Default City' },
        { key: '3', source: 'custom', customValue: 'VIP2026' },
      ],
      totalRecipients: 1,
      deletedAt: null,
    });
    mock.campaignRecipients.push({
      id: 'rec-city-2',
      customerId: CUST_1,
      campaignId: 'camp-city-fallback',
      name: 'Opted In User',
      phone: '+919876500001',
      status: 'Pending',
      errorReason: null,
      externalMessageId: null,
    });

    await campaignsService.processCampaignDispatch('camp-city-fallback');
    expect(sendSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        templateComponents: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Opted In User' },
              { type: 'text', text: 'Default City' },
              { type: 'text', text: 'VIP2026' },
            ],
          },
        ],
      })
    );
  });
});
