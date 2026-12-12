import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { BillingService } from '../../src/modules/billing/billing.service';
import { WalletService } from '../../src/modules/wallet/wallet.service';

const WEBHOOK_SECRET = 'test-wallet-webhook-secret-123456';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  WALLET_WEBHOOK_SECRET: WEBHOOK_SECRET,
});

const UUID_CUST_1 = '11111111-1111-4111-8111-111111111111';
const UUID_CUST_2 = '22222222-2222-4222-8222-222222222222';
const UUID_SUPER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UUID_ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_AGENT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function createMockPrisma() {
  const customers = [
    {
      id: UUID_CUST_1,
      companyName: 'Acme Corp',
      planTier: 'Growth',
      status: 'Active',
      walletBalance: '100.0000',
      reservedBalance: '20.0000',
      monthlySpend: '45.0000',
      autoRechargeEnabled: false,
      autoRechargeThreshold: '100.0000',
      autoRechargeAmount: '250.0000',
      monthlySpendCap: '1000.0000',
      autoPauseOnZero: true,
      createdAt: new Date(),
      deletedAt: null,
    },
  ];

  const pricing = [
    { category: 'Marketing', unitPrice: '0.0450', description: 'Marketing template' },
    { category: 'Service', unitPrice: '0.0080', description: 'Service reply' },
  ];

  const transactions: Array<Record<string, unknown>> = [];
  const auditLogs: Array<Record<string, unknown>> = [];

  const mockPrisma = {
    customer: {
      findFirst: async ({ where }: { where: { id: string; deletedAt: null } }) =>
        customers.find((c) => c.id === where.id && c.deletedAt === null) ?? null,
      findMany: async () => customers.filter((c) => c.deletedAt === null),
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = customers.find((c) => c.id === where.id);
        if (!found) throw new Error('Customer not found');
        Object.assign(found, data);
        return found;
      },
    },
    messagePricing: {
      findMany: async () => pricing,
      findUnique: async ({ where }: { where: { category: string } }) =>
        pricing.find((p) => p.category === where.category) ?? null,
      update: async ({ where, data }: { where: { category: string }; data: Record<string, unknown> }) => {
        const found = pricing.find((p) => p.category === where.category);
        if (!found) throw new Error('Pricing not found');
        Object.assign(found, data);
        return found;
      },
    },
    walletTransaction: {
      findMany: async ({ where }: { where?: { customerId?: string } }) =>
        transactions
          .filter((t) => !where?.customerId || t.customerId === where.customerId)
          .map((t) => ({
            ...t,
            customer: { id: t.customerId, companyName: 'Acme Corp' },
          })),
      count: async ({ where }: { where?: { customerId?: string } }) =>
        transactions.filter((t) => !where?.customerId || t.customerId === where.customerId).length,
      findUnique: async ({ where }: { where: { gatewayReference: string } }) =>
        transactions.find((t) => t.gatewayReference === where.gatewayReference) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `tx-${transactions.length + 1}`,
          unitPrice: null,
          quantity: 1,
          createdAt: new Date(),
          ...data,
        };
        transactions.push(created);
        return created;
      },
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        auditLogs.push(data);
        return data;
      },
    },
    $queryRaw: async (_strings: TemplateStringsArray, customerId: string) => {
      const found = customers.find((c) => c.id === customerId && c.deletedAt === null);
      return found
        ? [
            {
              id: found.id,
              walletBalance: found.walletBalance,
              reservedBalance: found.reservedBalance,
            },
          ]
        : [];
    },
    $transaction: async <T>(arg: (tx: unknown) => Promise<T>) => arg(mockPrisma),
  };

  return { prisma: mockPrisma as unknown as PrismaClient, customers, pricing, transactions, auditLogs };
}

describe('Wallet & Billing Modules Integration', () => {
  let app: ReturnType<typeof createApp>;
  let superToken: string;
  let adminToken: string;
  let agentToken: string;
  let mockStore: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    mockStore = createMockPrisma();
    app = createApp({
      env: testEnv,
      walletService: new WalletService(() => mockStore.prisma, testEnv),
      billingService: new BillingService(() => mockStore.prisma),
    });

    superToken = signAccessToken(
      {
        sub: UUID_SUPER,
        customerId: null,
        role: ACTIVE_ROLES.SUPER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.SUPER_ADMIN,
        email: 'super@whatsappcrm.local',
      },
      testEnv
    );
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
    agentToken = signAccessToken(
      {
        sub: UUID_AGENT_1,
        customerId: UUID_CUST_1,
        role: ACTIVE_ROLES.AGENT,
        dashboardTier: DASHBOARD_TIERS.AGENT,
        email: 'agent@acme.com',
      },
      testEnv
    );
  });

  it('enforces RBAC & tenant scope on /wallet endpoints', async () => {
    const agentRes = await request(app)
      .get('/api/v1/wallet')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(agentRes.status).toBe(403);

    const crossRes = await request(app)
      .get(`/api/v1/wallet?customerId=${UUID_CUST_2}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(crossRes.status).toBe(403);

    const okRes = await request(app)
      .get('/api/v1/wallet')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.walletBalance).toBe(100);
    expect(okRes.body.data.reservedBalance).toBe(20);
    expect(okRes.body.data.availableBalance).toBe(80);

    const intentRes = await request(app)
      .post('/api/v1/wallet/recharge-intent')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amount: 250, paymentMethod: 'Stripe' });
    expect(intentRes.status).toBe(201);
    expect(intentRes.body.data.gatewayReference).toMatch(/^rcg_/);
  });

  it('verifies HMAC signature and processes /wallet/webhook idempotently', async () => {
    const webhookBody = {
      customerId: UUID_CUST_1,
      gatewayReference: 'rcg_unique_ref_001',
      amount: 150,
      paymentMethod: 'Stripe',
      status: 'Success',
    };
    const raw = JSON.stringify(webhookBody);
    const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');

    const badSig = await request(app)
      .post('/api/v1/wallet/webhook')
      .set('x-webhook-signature', 'invalid-signature')
      .send(webhookBody);
    expect(badSig.status).toBe(401);

    const first = await request(app)
      .post('/api/v1/wallet/webhook')
      .set('x-webhook-signature', sig)
      .send(webhookBody);
    expect(first.status).toBe(200);
    expect(first.body.data.idempotent).toBe(false);
    expect(first.body.data.transaction.balanceAfter).toBe(250);
    expect(mockStore.customers[0].walletBalance).toBe('250.0000');

    // Replay same gatewayReference -> idempotent, must NOT double-credit!
    const replay = await request(app)
      .post('/api/v1/wallet/webhook')
      .set('x-webhook-signature', sig)
      .send(webhookBody);
    expect(replay.status).toBe(200);
    expect(replay.body.data.idempotent).toBe(true);
    expect(mockStore.customers[0].walletBalance).toBe('250.0000');
  });

  it('enforces SUPER_ADMIN only & available balance checks on /billing/*', async () => {
    const adminDenied = await request(app)
      .get('/api/v1/billing/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminDenied.status).toBe(403);

    const overviewRes = await request(app)
      .get('/api/v1/billing/overview')
      .set('Authorization', `Bearer ${superToken}`);
    expect(overviewRes.status).toBe(200);
    expect(overviewRes.body.data.summary.totalWalletPool).toBe(100);

    // Available balance is 100 - 20 = 80 -> debiting 90 must fail with 400
    const overDebit = await request(app)
      .post('/api/v1/billing/adjust')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        customerId: UUID_CUST_1,
        type: 'Debit',
        amount: 90,
        note: 'Over-debit attempt',
      });
    expect(overDebit.status).toBe(400);

    const creditRes = await request(app)
      .post('/api/v1/billing/adjust')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        customerId: UUID_CUST_1,
        type: 'Credit',
        amount: 50,
        note: 'Promotional credit',
      });
    expect(creditRes.status).toBe(201);
    expect(creditRes.body.data.balanceAfter).toBe(150);

    const pricingRes = await request(app)
      .put('/api/v1/billing/pricing')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ category: 'Marketing', unitPrice: 0.05 });
    expect(pricingRes.status).toBe(200);
    expect(pricingRes.body.data.unitPrice).toBe(0.05);
  });
});
