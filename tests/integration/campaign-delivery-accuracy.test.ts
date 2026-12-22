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

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
});

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';
const ADMIN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TPL_A = '33333333-3333-4333-8333-333333333333';

const actorA = {
  userId: ADMIN_A,
  role: 'CUSTOMER_ADMIN' as const,
  tenantCustomerId: CUST_A,
};

const actorB = {
  userId: ADMIN_B,
  role: 'CUSTOMER_ADMIN' as const,
  tenantCustomerId: CUST_B,
};

function createAccuracyMockPrisma() {
  const customers: Array<Record<string, unknown>> = [
    {
      id: CUST_A,
      walletBalance: 100,
      reservedBalance: 0,
      monthlySpend: 0,
      monthlySpendCap: 500,
      autoPauseOnZero: true,
      brandingConfig: {},
      deletedAt: null,
    },
    {
      id: CUST_B,
      walletBalance: 100,
      reservedBalance: 0,
      monthlySpend: 0,
      monthlySpendCap: 500,
      autoPauseOnZero: true,
      brandingConfig: {},
      deletedAt: null,
    },
  ];

  const channelAccounts = [
    {
      id: 'ch-a',
      customerId: CUST_A,
      channelType: 'WhatsApp',
      status: 'connected',
      phoneNumberId: '1464197753452361',
      wabaId: '1712011047104186',
      accessTokenEncrypted: encryptSecret('test-meta-token-a', testEnv),
    },
  ];

  const contacts = [
    {
      id: 'ct-a1',
      customerId: CUST_A,
      name: 'Alice OptIn',
      phone: '+919876500001',
      email: 'alice@acme.test',
      companyName: 'Acme',
      consentStatus: 'Opted_In',
      deletedAt: null,
    },
    {
      id: 'ct-a2',
      customerId: CUST_A,
      name: 'Bob OptIn',
      phone: '+919876500002',
      email: 'bob@acme.test',
      companyName: 'Acme',
      consentStatus: 'Opted_In',
      deletedAt: null,
    },
    {
      id: 'ct-a-pending',
      customerId: CUST_A,
      name: 'Charlie Pending',
      phone: '+919876500003',
      email: null,
      companyName: null,
      consentStatus: 'Consent_Pending',
      deletedAt: null,
    },
  ];

  const templates = [
    {
      id: TPL_A,
      customerId: CUST_A,
      name: 'test_campaing_2',
      title: 'Test Campaign 2',
      category: 'Marketing',
      language: 'en',
      body: 'Hello {{1}}, welcome!',
      status: 'Approved',
      deletedAt: null,
    },
  ];

  const conversations: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [];
  const walletTransactions: Array<Record<string, unknown>> = [];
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
      findMany: async () => [],
      findFirst: async () => null,
    },
    conversation: {
      findMany: async () => [],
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
      updateMany: async ({
        where,
        data,
      }: {
        where: { externalMessageId: string; status: { in: string[] } };
        data: Record<string, unknown>;
      }) => {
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
      findFirst: async ({ where }: { where: { id: string; customerId?: string } }) =>
        templates.find(
          (t) => t.id === where.id && (!where.customerId || t.customerId === where.customerId)
        ) ?? null,
    },
    campaign: {
      findFirst: async ({
        where,
        include,
      }: {
        where: { id: string; customerId?: string; deletedAt?: null };
        include?: { template?: boolean };
      }) => {
        const c = campaigns.find(
          (x) =>
            x.id === where.id &&
            (!where.customerId || x.customerId === where.customerId) &&
            (where.deletedAt === undefined || x.deletedAt === where.deletedAt)
        );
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
    },
    campaignRecipient: {
      findMany: async ({ where, take }: { where: { campaignId?: string; status?: string }; take?: number }) => {
        const list = campaignRecipients.filter(
          (r) =>
            (!where.campaignId || r.campaignId === where.campaignId) &&
            (!where.status || r.status === where.status)
        );
        return take ? list.slice(0, take) : list;
      },
      findFirst: async ({
        where,
      }: {
        where: { campaignId?: string; status?: string; externalMessageId?: string };
      }) =>
        campaignRecipients.find(
          (r) =>
            (!where.campaignId || r.campaignId === where.campaignId) &&
            (!where.status || r.status === where.status) &&
            (!where.externalMessageId || r.externalMessageId === where.externalMessageId)
        ) ?? null,
      count: async ({ where }: { where: { campaignId: string; status?: string | { in: string[] } } }) =>
        campaignRecipients.filter((r) => {
          if (r.campaignId !== where.campaignId) return false;
          if (!where.status) return true;
          if (typeof where.status === 'string') return r.status === where.status;
          return where.status.in.includes(String(r.status));
        }).length,
      createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
        for (const r of data) {
          campaignRecipients.push({
            id: crypto.randomUUID(),
            errorReason: null,
            externalMessageId: null,
            sentAt: null,
            deliveredAt: null,
            readAt: null,
            ...r,
          });
        }
        return { count: data.length };
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { id?: string; externalMessageId?: string; status: string | { in: string[] }; errorReason?: unknown };
        data: Record<string, unknown>;
      }) => {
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

  return { prisma: prisma as unknown as PrismaClient, campaigns, campaignRecipients, messages, walletTransactions };
}

describe('WhatsApp Campaign Delivery & Telemetry Accuracy', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('1. Rejects creating a campaign when 0 eligible opted-in recipients exist', async () => {
    const mock = createAccuracyMockPrisma();
    const service = new CampaignsService(() => mock.prisma);

    await expect(
      service.create(
        {
          name: 'Zero Recipient Test',
          templateId: TPL_A,
          channel: 'WhatsApp',
          type: 'Bulk',
          audienceSource: 'MANUAL',
          recipients: [
            { name: 'Unknown', phone: '+919999999999' },
            { name: 'Charlie Pending', phone: '+919876500003' },
          ],
        },
        actorA
      )
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('No eligible opted-in recipients'),
    });

    expect(mock.campaigns).toHaveLength(0);
  });

  it('2. Rejects sending/resuming a legacy campaign that has 0 CampaignRecipient rows', async () => {
    const mock = createAccuracyMockPrisma();
    const legacyId = crypto.randomUUID();
    mock.campaigns.push({
      id: legacyId,
      customerId: CUST_A,
      name: 'first kiaan',
      channel: 'WhatsApp',
      templateId: TPL_A,
      status: 'Draft',
      totalRecipients: 0,
      stats: { sent: 0, delivered: 0, read: 0, failed: 0 },
      deletedAt: null,
    });

    const service = new CampaignsService(() => mock.prisma);

    await expect(service.transition(legacyId, 'send', actorA)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('0 recipients'),
    });
  });

  it('3. Keeps campaign in Running (not Completed) while Pending recipients remain', async () => {
    const mock = createAccuracyMockPrisma();
    const campId = crypto.randomUUID();
    mock.campaigns.push({
      id: campId,
      customerId: CUST_A,
      name: 'Batch Pending Test',
      channel: 'WhatsApp',
      templateId: TPL_A,
      status: 'Running',
      totalRecipients: 2,
      stats: { sent: 0, delivered: 0, read: 0, failed: 0 },
      deletedAt: null,
    });
    await mock.prisma.campaignRecipient.createMany({
      data: [
        { campaignId: campId, phone: '+919876500001', contactName: 'Alice', status: 'Pending' },
        { campaignId: campId, phone: '+919876500002', contactName: 'Bob', status: 'Pending' },
      ],
    });

    const origFindMany = mock.prisma.campaignRecipient.findMany;
    mock.prisma.campaignRecipient.findMany = async () => (await origFindMany({ where: { campaignId: campId, status: 'Pending' } })).slice(0, 1);

    const sendSpy = vi.fn().mockResolvedValueOnce({ externalMessageId: 'wamid.pending-1' });
    const metaClient = { sendWhatsAppMessage: sendSpy } as unknown as MetaGraphClient;
    const wallet = new WalletService(() => mock.prisma, testEnv);
    const dispatch = new WhatsAppDispatchService(() => mock.prisma, testEnv, metaClient, wallet);
    const service = new CampaignsService(() => mock.prisma, dispatch);

    await service.processCampaignDispatch(campId);

    const updated = mock.campaigns.find((c) => c.id === campId);
    expect(updated?.status).toBe('Running');
    expect((updated?.stats as Record<string, unknown>).pending).toBe(1);
    expect((updated?.stats as Record<string, unknown>).outcome).toBe('Processing');
  });

  it('4. Marks campaign outcome as Failed (not Completed) when all Meta dispatches fail', async () => {
    const mock = createAccuracyMockPrisma();
    const sendSpy = vi
      .fn()
      .mockRejectedValue(new MetaGraphError('Invalid parameter: template not found', 400, 100));
    const metaClient = { sendWhatsAppMessage: sendSpy } as unknown as MetaGraphClient;
    const wallet = new WalletService(() => mock.prisma, testEnv);
    const dispatch = new WhatsAppDispatchService(() => mock.prisma, testEnv, metaClient, wallet);
    const service = new CampaignsService(() => mock.prisma, dispatch);

    const camp = await service.create(
      {
        name: 'All Fail Test',
        templateId: TPL_A,
        channel: 'WhatsApp',
        type: 'Bulk',
        audienceSource: 'MANUAL',
        recipients: [{ name: 'Alice OptIn', phone: '+919876500001' }],
      },
      actorA
    );
    await service.transition(camp.id, 'send', actorA);
    await service.processCampaignDispatch(camp.id);

    const updated = mock.campaigns.find((c) => c.id === camp.id);
    expect(updated?.stats).toEqual({
      sent: 0,
      delivered: 0,
      read: 0,
      failed: 1,
      pending: 0,
      outcome: 'Failed',
    });
  });

  it('5, 6, 7, 10. Distinguishes Meta Sent vs Delivered vs Read webhooks and prevents duplicate webhook inflation', async () => {
    const mock = createAccuracyMockPrisma();
    const sendSpy = vi.fn().mockResolvedValueOnce({ externalMessageId: 'wamid.lifecycle-1' });
    const metaClient = { sendWhatsAppMessage: sendSpy } as unknown as MetaGraphClient;
    const wallet = new WalletService(() => mock.prisma, testEnv);
    const dispatch = new WhatsAppDispatchService(() => mock.prisma, testEnv, metaClient, wallet);
    const service = new CampaignsService(() => mock.prisma, dispatch);
    const webhooksService = new WebhooksService(() => mock.prisma, testEnv);

    const camp = await service.create(
      {
        name: 'Lifecycle Test',
        templateId: TPL_A,
        channel: 'WhatsApp',
        type: 'Bulk',
        audienceSource: 'MANUAL',
        recipients: [{ name: 'Alice OptIn', phone: '+919876500001' }],
      },
      actorA
    );
    await service.transition(camp.id, 'send', actorA);
    await service.processCampaignDispatch(camp.id);

    // 5. After Meta acceptance only: sent=1, delivered=0, read=0
    let updated = mock.campaigns.find((c) => c.id === camp.id);
    expect(updated?.stats).toEqual({
      sent: 1,
      delivered: 0,
      read: 0,
      failed: 0,
      pending: 0,
      outcome: 'Completed',
    });

    // 6 & 10. Delivered webhook + duplicate delivered webhook
    const deliveredPayload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '1464197753452361' },
                statuses: [{ id: 'wamid.lifecycle-1', status: 'delivered', timestamp: '1700000001' }],
              },
            },
          ],
        },
      ],
    };
    await webhooksService.processMetaWebhook(deliveredPayload);
    await webhooksService.processMetaWebhook(deliveredPayload);

    updated = mock.campaigns.find((c) => c.id === camp.id);
    expect(updated?.stats).toEqual({
      sent: 1,
      delivered: 1,
      read: 0,
      failed: 0,
      pending: 0,
      outcome: 'Completed',
    });

    // 7 & 10. Read webhook + duplicate read webhook
    const readPayload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '1464197753452361' },
                statuses: [{ id: 'wamid.lifecycle-1', status: 'read', timestamp: '1700000002' }],
              },
            },
          ],
        },
      ],
    };
    await webhooksService.processMetaWebhook(readPayload);
    await webhooksService.processMetaWebhook(readPayload);

    updated = mock.campaigns.find((c) => c.id === camp.id);
    expect(updated?.stats).toEqual({
      sent: 1,
      delivered: 1,
      read: 1,
      failed: 0,
      pending: 0,
      outcome: 'Completed',
    });
  });

  it('8. Failed delivery webhook updates recipient to Failed and sets campaign outcome to Failed', async () => {
    const mock = createAccuracyMockPrisma();
    const sendSpy = vi.fn().mockResolvedValueOnce({ externalMessageId: 'wamid.fail-hook-1' });
    const metaClient = { sendWhatsAppMessage: sendSpy } as unknown as MetaGraphClient;
    const wallet = new WalletService(() => mock.prisma, testEnv);
    const dispatch = new WhatsAppDispatchService(() => mock.prisma, testEnv, metaClient, wallet);
    const service = new CampaignsService(() => mock.prisma, dispatch);
    const webhooksService = new WebhooksService(() => mock.prisma, testEnv);

    const camp = await service.create(
      {
        name: 'Async Fail Webhook Test',
        templateId: TPL_A,
        channel: 'WhatsApp',
        type: 'Bulk',
        audienceSource: 'MANUAL',
        recipients: [{ name: 'Alice OptIn', phone: '+919876500001' }],
      },
      actorA
    );
    await service.transition(camp.id, 'send', actorA);
    await service.processCampaignDispatch(camp.id);

    await webhooksService.processMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '1464197753452361' },
                statuses: [
                  {
                    id: 'wamid.fail-hook-1',
                    status: 'failed',
                    timestamp: '1700000003',
                    errors: [{ code: 131026, message: 'Message undeliverable' }],
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    const updated = mock.campaigns.find((c) => c.id === camp.id);
    expect(updated?.stats).toEqual({
      sent: 0,
      delivered: 0,
      read: 0,
      failed: 1,
      pending: 0,
      outcome: 'Failed',
    });
  });

  it('9. Mixed results (1 Sent + 1 Failed) produce Partially Completed outcome', async () => {
    const mock = createAccuracyMockPrisma();
    const sendSpy = vi
      .fn()
      .mockResolvedValueOnce({ externalMessageId: 'wamid.partial-1' })
      .mockRejectedValueOnce(new MetaGraphError('Recipient not on WhatsApp', 400, 131026));
    const metaClient = { sendWhatsAppMessage: sendSpy } as unknown as MetaGraphClient;
    const wallet = new WalletService(() => mock.prisma, testEnv);
    const dispatch = new WhatsAppDispatchService(() => mock.prisma, testEnv, metaClient, wallet);
    const service = new CampaignsService(() => mock.prisma, dispatch);

    const camp = await service.create(
      {
        name: 'Partial Test',
        templateId: TPL_A,
        channel: 'WhatsApp',
        type: 'Bulk',
        audienceSource: 'MANUAL',
        recipients: [
          { name: 'Alice OptIn', phone: '+919876500001' },
          { name: 'Bob OptIn', phone: '+919876500002' },
        ],
      },
      actorA
    );
    await service.transition(camp.id, 'send', actorA);
    await service.processCampaignDispatch(camp.id);

    const updated = mock.campaigns.find((c) => c.id === camp.id);
    expect(updated?.stats).toEqual({
      sent: 1,
      delivered: 0,
      read: 0,
      failed: 1,
      pending: 0,
      outcome: 'Partially Completed',
    });
  });

  it('11. Prevents duplicate sends under concurrent workers and enforces cross-workspace isolation', async () => {
    const mock = createAccuracyMockPrisma();
    const sendSpy = vi.fn().mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { externalMessageId: 'wamid.conc-1' };
    });
    const metaClient = { sendWhatsAppMessage: sendSpy } as unknown as MetaGraphClient;
    const wallet = new WalletService(() => mock.prisma, testEnv);
    const dispatch = new WhatsAppDispatchService(() => mock.prisma, testEnv, metaClient, wallet);
    const service = new CampaignsService(() => mock.prisma, dispatch);

    const camp = await service.create(
      {
        name: 'Isolation & Concurrency Test',
        templateId: TPL_A,
        channel: 'WhatsApp',
        type: 'Bulk',
        audienceSource: 'MANUAL',
        recipients: [{ name: 'Alice OptIn', phone: '+919876500001' }],
      },
      actorA
    );

    // Cross-workspace isolation: actorB cannot view or transition actorA's campaign
    await expect(service.getById(camp.id, actorB)).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.transition(camp.id, 'send', actorB)).rejects.toMatchObject({ statusCode: 404 });

    await service.transition(camp.id, 'send', actorA);

    await Promise.all([
      service.processCampaignDispatch(camp.id),
      service.processCampaignDispatch(camp.id),
    ]);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(mock.messages).toHaveLength(1);
  });
});
