import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { MetaGraphClient, MetaGraphError } from '../../src/common/services/metaGraphClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import { sanitizeUrlForLog } from '../../src/config/logger';
import { createRateLimiter, resetInMemoryRateLimiters } from '../../src/middleware/rateLimit';
import { WalletService } from '../../src/modules/wallet/wallet.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';
import {
  isRetryableMetaError,
  WhatsAppDispatchService,
} from '../../src/modules/whatsapp/whatsappDispatch.service';
import { clearQueueHandlers, registerQueueHandlers } from '../../src/queues';

const META_SECRET = 'meta-phase1-secret-for-tests-123456';
const VERIFY_TOKEN = 'meta-phase1-verify-token-12345';

const UUID_CUST_A = '11111111-1111-4111-8111-111111111111';
const UUID_CUST_B = '22222222-2222-4222-8222-222222222222';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  META_APP_SECRET: META_SECRET,
  META_WEBHOOK_VERIFY_TOKEN: VERIFY_TOKEN,
});

function signPayload(raw: string, secret = META_SECRET): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
}

function createPhase1MockPrisma(options: { failWebhookPersist?: boolean; forceMessageP2002?: boolean } = {}) {
  const customers = [
    {
      id: UUID_CUST_A,
      companyName: 'Tenant A',
      status: 'Active',
      walletBalance: '10.0000',
      reservedBalance: '0.0000',
      monthlySpend: '0.0000',
      monthlySpendCap: '1000.0000',
      autoPauseOnZero: true,
      deletedAt: null,
    },
    {
      id: UUID_CUST_B,
      companyName: 'Tenant B',
      status: 'Active',
      walletBalance: '10.0000',
      reservedBalance: '0.0000',
      monthlySpend: '0.0000',
      monthlySpendCap: '1000.0000',
      autoPauseOnZero: true,
      deletedAt: null,
    },
  ];

  const messagePricing = [
    { category: 'Service', unitPrice: '1.0000', description: 'Service' },
    { category: 'Utility', unitPrice: '0.5000', description: 'Utility' },
    { category: 'Marketing', unitPrice: '2.0000', description: 'Marketing' },
  ];

  const channelAccounts: Array<Record<string, unknown>> = [
    {
      id: 'chan-a',
      customerId: UUID_CUST_A,
      channelType: 'WhatsApp',
      status: 'connected',
      businessName: 'Tenant A WA',
      phoneOrUsername: '+15550001111',
      phoneNumberId: 'pn-tenant-a',
      wabaId: 'waba-tenant-a',
      accessTokenEncrypted: encryptSecret('token-tenant-a', testEnv),
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      id: 'chan-b',
      customerId: UUID_CUST_B,
      channelType: 'WhatsApp',
      status: 'connected',
      businessName: 'Tenant B WA',
      phoneOrUsername: '+15550002222',
      phoneNumberId: 'pn-tenant-b',
      wabaId: 'waba-tenant-b',
      accessTokenEncrypted: encryptSecret('token-tenant-b', testEnv),
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ];

  const metaWebhookEvents: Array<Record<string, unknown>> = [];
  const conversations: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [];
  const campaignRecipients: Array<Record<string, unknown>> = [];
  const walletTransactions: Array<Record<string, unknown>> = [];
  const notifications: Array<Record<string, unknown>> = [];

  const mockPrisma = {
    customer: {
      findFirst: async ({ where }: { where: { id: string; deletedAt?: null } }) =>
        customers.find((c) => c.id === where.id && c.deletedAt === null) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const cust = customers.find((c) => c.id === where.id);
        if (!cust) throw new Error('Customer not found');
        Object.assign(cust, data);
        return cust;
      },
    },
    messagePricing: {
      findUnique: async ({ where }: { where: { category: string } }) =>
        messagePricing.find((p) => p.category === where.category) ?? null,
    },
    walletTransaction: {
      findUnique: async ({ where }: { where: { gatewayReference: string } }) =>
        walletTransactions.find((t) => t.gatewayReference === where.gatewayReference) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (
          data.gatewayReference &&
          walletTransactions.some((t) => t.gatewayReference === data.gatewayReference)
        ) {
          const err = new Error('Unique constraint failed') as Error & { code?: string };
          err.code = 'P2002';
          throw err;
        }
        const created = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        walletTransactions.push(created);
        return created;
      },
    },
    channelAccount: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        channelAccounts.find((c) => {
          if (where.id && c.id !== where.id) return false;
          if (where.customerId && c.customerId !== where.customerId) return false;
          if (where.channelType && c.channelType !== where.channelType) return false;
          if (where.phoneNumberId && c.phoneNumberId !== where.phoneNumberId) return false;
          if (where.status && c.status !== where.status) return false;
          return true;
        }) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = channelAccounts.find((c) => c.id === where.id);
        if (!found) throw new Error('ChannelAccount not found');
        Object.assign(found, data);
        return found;
      },
    },
    metaWebhookEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (options.failWebhookPersist) {
          throw new Error('Simulated DB outage');
        }
        if (metaWebhookEvents.some((e) => e.idempotencyKey === data.idempotencyKey)) {
          const err = new Error('Unique constraint failed') as Error & { code?: string };
          err.code = 'P2002';
          throw err;
        }
        const created = {
          id: crypto.randomUUID(),
          attempts: 0,
          lastError: null,
          processedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        metaWebhookEvents.push(created);
        return created;
      },
      findUnique: async ({
        where,
      }: {
        where: { id?: string; idempotencyKey?: string };
      }) =>
        metaWebhookEvents.find(
          (e) =>
            (where.id && e.id === where.id) ||
            (where.idempotencyKey && e.idempotencyKey === where.idempotencyKey)
        ) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = metaWebhookEvents.find((e) => e.id === where.id);
        if (!found) throw new Error('MetaWebhookEvent not found');
        const nextData = { ...data };
        if (
          nextData.attempts &&
          typeof nextData.attempts === 'object' &&
          'increment' in (nextData.attempts as Record<string, unknown>)
        ) {
          found.attempts =
            Number(found.attempts ?? 0) +
            Number((nextData.attempts as { increment: number }).increment);
          delete nextData.attempts;
        }
        Object.assign(found, nextData, { updatedAt: new Date() });
        return found;
      },
    },
    conversation: {
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: {
          customerId_channel_externalContactId: {
            customerId: string;
            channel: string;
            externalContactId: string;
          };
        };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const key = where.customerId_channel_externalContactId;
        const existing = conversations.find(
          (c) =>
            c.customerId === key.customerId &&
            c.channel === key.channel &&
            c.externalContactId === key.externalContactId
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const created = { id: crypto.randomUUID(), optedOut: false, ...create };
        conversations.push(created);
        return created;
      },
    },
    message: {
      findUnique: async ({
        where,
      }: {
        where: { id?: string; externalMessageId?: string };
      }) =>
        messages.find(
          (m) =>
            (where.id && m.id === where.id) ||
            (where.externalMessageId && m.externalMessageId === where.externalMessageId)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (options.forceMessageP2002) {
          const err = new Error('Unique constraint failed on externalMessageId') as Error & {
            code?: string;
          };
          err.code = 'P2002';
          throw err;
        }
        const created = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        messages.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = messages.find((m) => m.id === where.id);
        if (!found) throw new Error('Message not found');
        Object.assign(found, data);
        return found;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: {
          customerId?: string;
          externalMessageId?: string;
          status?: { in?: string[] } | string;
        };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const m of messages) {
          if (where.customerId && m.customerId !== where.customerId) continue;
          if (where.externalMessageId && m.externalMessageId !== where.externalMessageId) continue;
          if (where.status) {
            if (typeof where.status === 'string' && m.status !== where.status) continue;
            if (
              typeof where.status === 'object' &&
              Array.isArray(where.status.in) &&
              !where.status.in.includes(String(m.status))
            ) {
              continue;
            }
          }
          Object.assign(m, data);
          count += 1;
        }
        return { count };
      },
    },
    campaignRecipient: {
      updateMany: async ({
        where,
        data,
      }: {
        where: {
          customerId?: string;
          externalMessageId?: string;
          status?: { in?: string[] } | string;
        };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const r of campaignRecipients) {
          if (where.customerId && r.customerId !== where.customerId) continue;
          if (where.externalMessageId && r.externalMessageId !== where.externalMessageId) continue;
          if (where.status) {
            if (typeof where.status === 'string' && r.status !== where.status) continue;
            if (
              typeof where.status === 'object' &&
              Array.isArray(where.status.in) &&
              !where.status.in.includes(String(r.status))
            ) {
              continue;
            }
          }
          Object.assign(r, data);
          count += 1;
        }
        return { count };
      },
    },
    notification: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), ...data };
        notifications.push(created);
        return created;
      },
    },
    $transaction: async <T>(arg: (tx: unknown) => Promise<T>) => arg(mockPrisma),
  };

  return {
    prisma: mockPrisma as unknown as PrismaClient,
    customers,
    channelAccounts,
    metaWebhookEvents,
    conversations,
    messages,
    campaignRecipients,
    walletTransactions,
    notifications,
  };
}

describe('Phase 1 — Reliable Webhook Ingestion, Tenant Isolation, Retry/Billing Safety & Security', () => {
  beforeEach(() => {
    clearQueueHandlers();
    resetInMemoryRateLimiters();
  });

  afterEach(() => {
    clearQueueHandlers();
    resetInMemoryRateLimiters();
  });

  it('persists Meta webhook events before enqueueing, deduplicates replays, and never returns 200 on DB failure', async () => {
    const db = createPhase1MockPrisma();
    const webhooksService = new WebhooksService(() => db.prisma, testEnv);
    const enqueuedIds: string[] = [];

    registerQueueHandlers({
      onMetaWebhookEventJob: async ({ eventId }) => {
        enqueuedIds.push(eventId);
        await webhooksService.processPersistedWebhookEvent(eventId);
      },
    });

    const app = createApp({ env: testEnv, webhooksService });
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-tenant-a',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'pn-tenant-a' },
                messages: [
                  {
                    id: 'wamid.phase1.001',
                    from: '15559990000',
                    type: 'text',
                    text: { body: 'Hello Phase 1' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(payload);
    const sig = signPayload(raw);

    // 1. First delivery persists & returns 200 promptly
    const res1 = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sig)
      .send(raw);

    expect(res1.status).toBe(200);
    expect(res1.body.data.received).toBe(true);
    expect(res1.body.data.duplicate).toBe(false);
    expect(res1.body.data.queued).toBe(true);
    expect(res1.body.data.eventId).toBeTruthy();
    expect(db.metaWebhookEvents).toHaveLength(1);

    // Wait one tick for in-process async handler
    await new Promise((r) => setImmediate(r));
    expect(enqueuedIds).toHaveLength(1);
    expect(db.metaWebhookEvents[0].status).toBe('processed');
    expect(db.messages).toHaveLength(1);

    // 2. Exact replay is deduplicated at persistence layer
    const res2 = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sig)
      .send(raw);

    expect(res2.status).toBe(200);
    expect(res2.body.data.duplicate).toBe(true);
    expect(res2.body.data.queued).toBe(false);
    expect(db.metaWebhookEvents).toHaveLength(1);
    expect(db.messages).toHaveLength(1);

    // 3. Invalid envelope returns 400
    const badEnvelopeRaw = JSON.stringify({ notObject: true });
    const badEnvRes = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signPayload(badEnvelopeRaw))
      .send(badEnvelopeRaw);
    expect(badEnvRes.status).toBe(400);

    // 4. Persistence failure returns 500 (never 200)
    const failingDb = createPhase1MockPrisma({ failWebhookPersist: true });
    const failingApp = createApp({
      env: testEnv,
      webhooksService: new WebhooksService(() => failingDb.prisma, testEnv),
    });
    const failRes = await request(failingApp)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sig)
      .send(raw);
    expect(failRes.status).toBe(500);
  });

  it('refuses webhook signature bypass in production when META_APP_SECRET is missing', async () => {
    const prodEnv = parseEnv({
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      API_PREFIX: '/api/v1',
      CORS_ORIGINS: 'http://localhost:3000',
      JWT_ACCESS_SECRET: 'prod-access-secret-with-at-least-32-characters',
      JWT_REFRESH_SECRET: 'prod-refresh-secret-with-at-least-32-characters',
      ENCRYPTION_KEY: 'prod-encryption-key-with-at-least-32-chars',
    });
    const db = createPhase1MockPrisma();
    const svc = new WebhooksService(() => db.prisma, prodEnv);
    expect(() => svc.verifySignature(Buffer.from('{}'), 'sha256=abc')).toThrow(
      /META_APP_SECRET is not configured/
    );
  });

  it('enforces tenant isolation on status webhooks, monotonic status transitions, and P2002 duplicate message safety', async () => {
    const db = createPhase1MockPrisma();
    db.messages.push(
      {
        id: 'msg-a',
        customerId: UUID_CUST_A,
        externalMessageId: 'wamid.shared.1',
        status: 'sent',
      },
      {
        id: 'msg-b',
        customerId: UUID_CUST_B,
        externalMessageId: 'wamid.tenantb.1',
        status: 'sent',
      }
    );
    db.campaignRecipients.push(
      {
        id: 'rec-a',
        customerId: UUID_CUST_A,
        externalMessageId: 'wamid.shared.1',
        status: 'Sent',
      },
      {
        id: 'rec-b',
        customerId: UUID_CUST_B,
        externalMessageId: 'wamid.tenantb.1',
        status: 'Sent',
      }
    );

    const svc = new WebhooksService(() => db.prisma, testEnv);

    // Tenant A webhook tries to update Tenant B's externalMessageId -> MUST NOT update Tenant B
    await svc.processMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'pn-tenant-a' },
                statuses: [
                  { id: 'wamid.tenantb.1', status: 'read' },
                  { id: 'wamid.shared.1', status: 'delivered' },
                ],
              },
            },
          ],
        },
      ],
    });

    expect(db.messages.find((m) => m.id === 'msg-b')?.status).toBe('sent');
    expect(db.campaignRecipients.find((r) => r.id === 'rec-b')?.status).toBe('Sent');
    expect(db.messages.find((m) => m.id === 'msg-a')?.status).toBe('delivered');
    expect(db.campaignRecipients.find((r) => r.id === 'rec-a')?.status).toBe('Delivered');

    // Out-of-order older status ('sent' or 'failed') MUST NOT overwrite 'delivered'
    await svc.processMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'pn-tenant-a' },
                statuses: [
                  { id: 'wamid.shared.1', status: 'sent' },
                  { id: 'wamid.shared.1', status: 'failed' },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(db.messages.find((m) => m.id === 'msg-a')?.status).toBe('delivered');
    expect(db.campaignRecipients.find((r) => r.id === 'rec-a')?.status).toBe('Delivered');

    // Forward transition delivered -> read succeeds, then delivered cannot overwrite read
    await svc.processMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'pn-tenant-a' },
                statuses: [
                  { id: 'wamid.shared.1', status: 'read' },
                  { id: 'wamid.shared.1', status: 'delivered' },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(db.messages.find((m) => m.id === 'msg-a')?.status).toBe('read');
    expect(db.campaignRecipients.find((r) => r.id === 'rec-a')?.status).toBe('Read');

    // Concurrent P2002 on message.create is handled safely without throwing
    const raceDb = createPhase1MockPrisma({ forceMessageP2002: true });
    const raceSvc = new WebhooksService(() => raceDb.prisma, testEnv);
    const raceRes = await raceSvc.processMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'pn-tenant-a' },
                messages: [
                  { id: 'wamid.race.1', from: '15551112222', type: 'text', text: { body: 'Hi' } },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(raceRes.processedMessages).toBe(0);
  });

  it('retries retryable Meta errors without double-charging and refunds wallet on permanent or exhausted failures', async () => {
    expect(isRetryableMetaError(new MetaGraphError('Rate limited', 429, 130429))).toBe(true);
    expect(isRetryableMetaError(new MetaGraphError('Server error', 503))).toBe(true);
    expect(isRetryableMetaError(new TypeError('fetch failed'))).toBe(true);
    expect(isRetryableMetaError(new MetaGraphError('Invalid recipient', 400, 131026))).toBe(false);
    expect(isRetryableMetaError(new MetaGraphError('Token expired', 401, 190))).toBe(false);

    const db = createPhase1MockPrisma();
    db.messages.push({
      id: 'msg-retry-1',
      customerId: UUID_CUST_A,
      conversationId: 'conv-1',
      isInternalNote: false,
      status: 'queued',
      messageType: 'text',
      body: 'Retry test',
      conversation: {
        id: 'conv-1',
        customerId: UUID_CUST_A,
        channel: 'WhatsApp',
        externalContactId: '+15553334444',
        optedOut: false,
      },
    });

    const walletService = new WalletService(() => db.prisma, testEnv);
    const sendMock = vi
      .fn()
      .mockRejectedValueOnce(new MetaGraphError('Temporary outage', 503))
      .mockResolvedValueOnce({ externalMessageId: 'wamid.retry.ok', raw: {} });
    const metaClient = { sendWhatsAppMessage: sendMock } as unknown as MetaGraphClient;
    const dispatch = new WhatsAppDispatchService(() => db.prisma, testEnv, metaClient, walletService);

    // Attempt 1: 503 -> rethrows for BullMQ retry, keeps status 'queued', charges once (10 -> 9)
    await expect(dispatch.dispatchQueuedMessage('msg-retry-1', { isFinalAttempt: false })).rejects.toThrow(
      'Temporary outage'
    );
    expect(db.messages[0].status).toBe('queued');
    expect(Number(db.customers[0].walletBalance)).toBe(9);
    expect(db.walletTransactions).toHaveLength(1);

    // Attempt 2: succeeds -> idempotent wallet charge (still 9, NOT 8!)
    await dispatch.dispatchQueuedMessage('msg-retry-1', { isFinalAttempt: false });
    expect(db.messages[0].status).toBe('sent');
    expect(db.messages[0].externalMessageId).toBe('wamid.retry.ok');
    expect(Number(db.customers[0].walletBalance)).toBe(9);
    expect(db.walletTransactions).toHaveLength(1);

    // Permanent 400 failure -> marks failed AND refunds wallet (9 -> 8 -> 9)
    db.messages.push({
      id: 'msg-perm-fail',
      customerId: UUID_CUST_A,
      conversationId: 'conv-1',
      isInternalNote: false,
      status: 'queued',
      messageType: 'text',
      body: 'Permanent fail test',
      conversation: {
        id: 'conv-1',
        customerId: UUID_CUST_A,
        channel: 'WhatsApp',
        externalContactId: '+15553334444',
        optedOut: false,
      },
    });
    const permMetaClient = {
      sendWhatsAppMessage: vi.fn().mockRejectedValue(new MetaGraphError('Invalid number', 400, 131026)),
    } as unknown as MetaGraphClient;
    const permDispatch = new WhatsAppDispatchService(
      () => db.prisma,
      testEnv,
      permMetaClient,
      walletService
    );

    await permDispatch.dispatchQueuedMessage('msg-perm-fail', { isFinalAttempt: false });
    expect(db.messages[1].status).toBe('failed');
    expect(Number(db.customers[0].walletBalance)).toBe(9);
    expect(Number(db.customers[0].monthlySpend)).toBe(1);

    // Final retry exhausted on 503 -> marks failed AND refunds wallet
    db.messages.push({
      id: 'msg-exhausted',
      customerId: UUID_CUST_A,
      conversationId: 'conv-1',
      isInternalNote: false,
      status: 'queued',
      messageType: 'text',
      body: 'Exhausted retry test',
      conversation: {
        id: 'conv-1',
        customerId: UUID_CUST_A,
        channel: 'WhatsApp',
        externalContactId: '+15553334444',
        optedOut: false,
      },
    });
    const exhaustedMetaClient = {
      sendWhatsAppMessage: vi.fn().mockRejectedValue(new MetaGraphError('Still down', 503)),
    } as unknown as MetaGraphClient;
    const exhaustedDispatch = new WhatsAppDispatchService(
      () => db.prisma,
      testEnv,
      exhaustedMetaClient,
      walletService
    );

    await exhaustedDispatch.dispatchQueuedMessage('msg-exhausted', { isFinalAttempt: true });
    expect(db.messages[2].status).toBe('failed');
    expect(Number(db.customers[0].walletBalance)).toBe(9);
  });

  it('enforces rate limiting with 429 headers and redacts sensitive OAuth/webhook query params in logs', async () => {
    const miniApp = express();
    miniApp.get(
      '/limited',
      createRateLimiter({ name: 'test-rl', windowMs: 60_000, max: 2, env: testEnv }),
      (_req, res) => {
        res.status(200).json({ ok: true });
      }
    );

    const r1 = await request(miniApp).get('/limited');
    const r2 = await request(miniApp).get('/limited');
    const r3 = await request(miniApp).get('/limited');

    expect(r1.status).toBe(200);
    expect(r1.headers['x-ratelimit-limit']).toBe('2');
    expect(r1.headers['x-ratelimit-remaining']).toBe('1');
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.headers['retry-after']).toBeTruthy();
    expect(r3.body.error.code).toBe('RATE_LIMIT_EXCEEDED');

    expect(
      sanitizeUrlForLog(
        '/api/v1/webhooks/meta?hub.mode=subscribe&hub.verify_token=super-secret-123&hub.challenge=999'
      )
    ).toBe('/api/v1/webhooks/meta?hub.mode=subscribe&hub.verify_token=[REDACTED]&hub.challenge=999');

    expect(
      sanitizeUrlForLog('/api/v1/oauth/callback?code=AQB_secret_oauth_code&state=hmac-state-123')
    ).toBe('/api/v1/oauth/callback?code=[REDACTED]&state=[REDACTED]');
  });
});
