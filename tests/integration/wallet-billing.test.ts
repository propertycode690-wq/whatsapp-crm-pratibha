import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
      findUnique: async ({ where }: { where: { id?: string; gatewayReference?: string } }) =>
        transactions.find(
          (t) =>
            (where.id ? t.id === where.id : false) ||
            (where.gatewayReference ? t.gatewayReference === where.gatewayReference : false)
        ) ?? null,
      findFirst: async ({
        where,
      }: {
        where: { customerId?: string; status?: string; note?: { contains?: string } };
      }) =>
        transactions.find(
          (t) =>
            (!where.customerId || t.customerId === where.customerId) &&
            (!where.status || t.status === where.status) &&
            (!where.note?.contains ||
              (typeof t.note === 'string' && t.note.includes(where.note.contains)))
        ) ?? null,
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
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = transactions.find((t) => t.id === where.id);
        if (!row) throw new Error('Transaction not found');
        Object.assign(row, data);
        return row;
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
    $transaction: (() => {
      let txQueue = Promise.resolve();
      return async <T>(arg: (tx: unknown) => Promise<T>): Promise<T> => {
        const run = txQueue.then(() => arg(mockPrisma));
        txQueue = run.then(
          () => undefined,
          () => undefined
        );
        return run;
      };
    })(),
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

  it('persists pending Razorpay recharge orders, rejects amount/currency/signature mismatches & cross-tenant access, and handles payment.failed & duplicate webhooks idempotently', async () => {
    const rzpKeySecret = 'rzp_test_secret_1234567890';
    const rzpWebhookSecret = 'rzp_webhook_secret_123456';
    const rzpEnv = parseEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      API_PREFIX: '/api/v1',
      CORS_ORIGINS: 'http://localhost:3000',
      JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
      JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
      RAZORPAY_KEY_ID: 'rzp_test_key_123',
      RAZORPAY_KEY_SECRET: rzpKeySecret,
      RAZORPAY_WEBHOOK_SECRET: rzpWebhookSecret,
    });

    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: 'order_rzp_1001', amount: 50000, currency: 'INR' }),
    });
    const rzpWalletService = new WalletService(
      () => mockStore.prisma,
      rzpEnv,
      fetchMock as unknown as typeof fetch
    );
    const rzpApp = createApp({ env: rzpEnv, walletService: rzpWalletService });

    const cust1AdminToken = signAccessToken(
      {
        sub: UUID_ADMIN_1,
        customerId: UUID_CUST_1,
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        email: 'admin1@acme.com',
      },
      rzpEnv
    );
    const cust2AdminToken = signAccessToken(
      {
        sub: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        customerId: UUID_CUST_2,
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        email: 'admin2@beta.com',
      },
      rzpEnv
    );

    // 1. Create recharge intent -> persists Pending order in WalletTransaction
    const intentRes = await request(rzpApp)
      .post('/api/v1/wallet/recharge-intent')
      .set('Authorization', `Bearer ${cust1AdminToken}`)
      .send({ amount: 500, paymentMethod: 'Razorpay', currency: 'INR' });
    expect(intentRes.status).toBe(201);
    expect(intentRes.body.data.orderId).toBe('order_rzp_1001');
    const pendingRow = mockStore.transactions.find((t) => t.gatewayReference === 'order_rzp_1001');
    expect(pendingRow).toBeDefined();
    expect(pendingRow?.status).toBe('Held');
    expect(pendingRow?.amount).toBe('500.0000');

    const paymentId = 'pay_rzp_9001';
    const validSig = crypto
      .createHmac('sha256', rzpKeySecret)
      .update(`order_rzp_1001|${paymentId}`)
      .digest('hex');

    // 2. Invalid signature -> 401
    const badSigRes = await request(rzpApp)
      .post('/api/v1/wallet/razorpay-verify')
      .set('Authorization', `Bearer ${cust1AdminToken}`)
      .send({
        razorpayOrderId: 'order_rzp_1001',
        razorpayPaymentId: paymentId,
        razorpaySignature: 'invalid_signature_value',
        amount: 500,
        currency: 'INR',
      });
    expect(badSigRes.status).toBe(401);
    expect(mockStore.customers[0].walletBalance).toBe('100.0000');

    // 3. Cross-tenant verify -> 403
    const crossTenantRes = await request(rzpApp)
      .post('/api/v1/wallet/razorpay-verify')
      .set('Authorization', `Bearer ${cust2AdminToken}`)
      .send({
        razorpayOrderId: 'order_rzp_1001',
        razorpayPaymentId: paymentId,
        razorpaySignature: validSig,
        amount: 500,
        currency: 'INR',
      });
    expect(crossTenantRes.status).toBe(403);
    expect(mockStore.customers[0].walletBalance).toBe('100.0000');

    // 4. Amount mismatch (client sends 5000 instead of persisted 500) -> 400
    const amountMismatchRes = await request(rzpApp)
      .post('/api/v1/wallet/razorpay-verify')
      .set('Authorization', `Bearer ${cust1AdminToken}`)
      .send({
        razorpayOrderId: 'order_rzp_1001',
        razorpayPaymentId: paymentId,
        razorpaySignature: validSig,
        amount: 5000,
        currency: 'INR',
      });
    expect(amountMismatchRes.status).toBe(400);
    expect(mockStore.customers[0].walletBalance).toBe('100.0000');

    // 5. Currency mismatch -> 400
    const currencyMismatchRes = await request(rzpApp)
      .post('/api/v1/wallet/razorpay-verify')
      .set('Authorization', `Bearer ${cust1AdminToken}`)
      .send({
        razorpayOrderId: 'order_rzp_1001',
        razorpayPaymentId: paymentId,
        razorpaySignature: validSig,
        amount: 500,
        currency: 'USD',
      });
    expect(currencyMismatchRes.status).toBe(400);

    // 6. Valid verify -> credits 500 once (100 -> 600) and transitions Pending -> Success
    const verifyRes = await request(rzpApp)
      .post('/api/v1/wallet/razorpay-verify')
      .set('Authorization', `Bearer ${cust1AdminToken}`)
      .send({
        razorpayOrderId: 'order_rzp_1001',
        razorpayPaymentId: paymentId,
        razorpaySignature: validSig,
        amount: 500,
        currency: 'INR',
      });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.data.idempotent).toBe(false);
    expect(mockStore.customers[0].walletBalance).toBe('600.0000');
    expect(pendingRow?.status).toBe('Success');

    // 7. Duplicate Razorpay payment.captured webhook -> idempotent, no duplicate credit
    const capturedPayload = {
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: paymentId,
            order_id: 'order_rzp_1001',
            amount: 50000,
            currency: 'INR',
            status: 'captured',
            notes: { customerId: UUID_CUST_1 },
          },
        },
      },
    };
    const capturedSig = crypto
      .createHmac('sha256', rzpWebhookSecret)
      .update(JSON.stringify(capturedPayload))
      .digest('hex');

    const dupWebhookRes = await request(rzpApp)
      .post('/api/v1/wallet/webhook')
      .set('x-razorpay-signature', capturedSig)
      .send(capturedPayload);
    expect(dupWebhookRes.status).toBe(200);
    expect(dupWebhookRes.body.data.idempotent).toBe(true);
    expect(mockStore.customers[0].walletBalance).toBe('600.0000');

    // 8. payment.failed webhook -> marks Failed and does NOT credit balance
    const failFetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'order_rzp_fail_1', amount: 20000, currency: 'INR' }),
    });
    const failWalletService = new WalletService(
      () => mockStore.prisma,
      rzpEnv,
      failFetchMock as unknown as typeof fetch
    );
    const failApp = createApp({ env: rzpEnv, walletService: failWalletService });

    await request(failApp)
      .post('/api/v1/wallet/recharge-intent')
      .set('Authorization', `Bearer ${cust1AdminToken}`)
      .send({ amount: 200, paymentMethod: 'Razorpay', currency: 'INR' });

    const failedPayload = {
      event: 'payment.failed',
      payload: {
        payment: {
          entity: {
            id: 'pay_rzp_failed_1',
            order_id: 'order_rzp_fail_1',
            amount: 20000,
            currency: 'INR',
            status: 'failed',
            error_description: 'Insufficient funds in card',
            notes: { customerId: UUID_CUST_1 },
          },
        },
      },
    };
    const failedSig = crypto
      .createHmac('sha256', rzpWebhookSecret)
      .update(JSON.stringify(failedPayload))
      .digest('hex');

    const failWebhookRes = await request(failApp)
      .post('/api/v1/wallet/webhook')
      .set('x-razorpay-signature', failedSig)
      .send(failedPayload);
    expect(failWebhookRes.status).toBe(200);
    expect(failWebhookRes.body.data.transaction.status).toBe('Failed');
    expect(mockStore.customers[0].walletBalance).toBe('600.0000');

    // 7. Concurrent payment.captured + order.paid webhooks for same order credit balance only once
    await request(failApp)
      .post('/api/v1/wallet/recharge-intent')
      .set('Authorization', `Bearer ${cust1AdminToken}`)
      .send({ amount: 200, paymentMethod: 'Razorpay', currency: 'INR' });
    // Adjust gatewayReference of second order to distinct ID
    const secondHeld = mockStore.transactions.filter((t) => t.status === 'Held').slice(-1)[0];
    if (secondHeld) {
      secondHeld.gatewayReference = 'order_rzp_conc_1';
    }

    const concCapturedPayload = {
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_rzp_conc_1',
            order_id: 'order_rzp_conc_1',
            amount: 20000,
            currency: 'INR',
            status: 'captured',
            notes: { customerId: UUID_CUST_1 },
          },
        },
      },
    };
    const concOrderPaidPayload = {
      event: 'order.paid',
      payload: {
        payment: {
          entity: {
            id: 'pay_rzp_conc_2',
            order_id: 'order_rzp_conc_1',
            amount: 20000,
            currency: 'INR',
            status: 'captured',
          },
        },
        order: {
          entity: {
            id: 'order_rzp_conc_1',
            notes: { customerId: UUID_CUST_1 },
          },
        },
      },
    };
    const capSig = crypto
      .createHmac('sha256', rzpWebhookSecret)
      .update(JSON.stringify(concCapturedPayload))
      .digest('hex');
    const orderSig = crypto
      .createHmac('sha256', rzpWebhookSecret)
      .update(JSON.stringify(concOrderPaidPayload))
      .digest('hex');

    const [capRes, ordRes] = await Promise.all([
      request(failApp)
        .post('/api/v1/wallet/webhook')
        .set('x-razorpay-signature', capSig)
        .send(concCapturedPayload),
      request(failApp)
        .post('/api/v1/wallet/webhook')
        .set('x-razorpay-signature', orderSig)
        .send(concOrderPaidPayload),
    ]);
    expect(capRes.status).toBe(200);
    expect(ordRes.status).toBe(200);
    expect(mockStore.customers[0].walletBalance).toBe('800.0000');
    expect([capRes.body.data.idempotent, ordRes.body.data.idempotent].sort()).toEqual([false, true]);
  });
});
