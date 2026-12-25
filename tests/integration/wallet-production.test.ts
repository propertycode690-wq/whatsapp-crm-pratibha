import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import { createWalletRouter } from '../../src/modules/wallet/wallet.routes';
import { WalletService } from '../../src/modules/wallet/wallet.service';

const RZP_KEY_ID = 'rzp_test_12345678';
const RZP_KEY_SECRET = 'rzp_secret_for_tests_123456';
const RZP_WEBHOOK_SECRET = 'rzp_webhook_secret_123456';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  RAZORPAY_KEY_ID: RZP_KEY_ID,
  RAZORPAY_KEY_SECRET: RZP_KEY_SECRET,
  RAZORPAY_WEBHOOK_SECRET: RZP_WEBHOOK_SECRET,
});

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';

function makeToken(customerId: string) {
  return signAccessToken(
    {
      sub: '00000000-0000-4000-8000-000000000099',
      email: 'admin@example.com',
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
      customerId,
    },
    testEnv
  );
}

function createWalletHarness(envOverride = testEnv) {
  const customers = [
    {
      id: CUST_A,
      companyName: 'Acme Corp',
      workspaceCode: 'acme-demo',
      email: 'admin@acme.test',
      adminEmail: 'admin@acme.test',
      status: 'Active',
      walletBalance: '50.0000',
      reservedBalance: '0.0000',
      monthlySpend: '999.9900',
      monthlySpendCap: '1000.0000', // Obsolete cap should NOT block valid wallet balance
      monthlyQuota: 5000,
      autoRechargeEnabled: false,
      autoRechargeThreshold: '100.0000',
      autoRechargeAmount: '250.0000',
      autoPauseOnZero: true,
      deletedAt: null,
    },
    {
      id: CUST_B,
      companyName: 'Beta Ltd',
      workspaceCode: 'beta-demo',
      email: 'admin@beta.test',
      adminEmail: 'admin@beta.test',
      status: 'Active',
      walletBalance: '10.0000',
      reservedBalance: '0.0000',
      monthlySpend: '0.0000',
      monthlySpendCap: '1000.0000',
      monthlyQuota: 1000,
      autoRechargeEnabled: false,
      autoRechargeThreshold: '100.0000',
      autoRechargeAmount: '250.0000',
      autoPauseOnZero: true,
      deletedAt: null,
    },
  ];

  const pricing = [
    { category: 'Marketing', unitPrice: '1.0000', description: 'Marketing template' },
    { category: 'Utility', unitPrice: '0.5000', description: 'Utility template' },
    { category: 'Service', unitPrice: '0.2500', description: 'Service reply' },
  ];

  const txs: Array<Record<string, unknown>> = [];
  let lockQueue = Promise.resolve();

  const matchesWhere = (row: Record<string, unknown>, where: Record<string, unknown> = {}) => {
    if (where.customerId && row.customerId !== where.customerId) return false;
    if (where.type && row.type !== where.type) return false;
    if (where.status && row.status !== where.status) return false;
    if (where.category && row.category !== where.category) return false;
    if (where.createdAt && typeof where.createdAt === 'object') {
      const ca = row.createdAt as Date;
      const range = where.createdAt as { gte?: Date; lte?: Date };
      if (range.gte && ca < range.gte) return false;
      if (range.lte && ca > range.lte) return false;
    }
    if (Array.isArray(where.OR)) {
      const q = (where.OR[0] as { gatewayReference?: { contains?: string } })?.gatewayReference?.contains?.toLowerCase() ?? '';
      const hit =
        String(row.gatewayReference ?? '').toLowerCase().includes(q) ||
        String(row.invoiceNumber ?? '').toLowerCase().includes(q) ||
        String(row.note ?? '').toLowerCase().includes(q);
      if (!hit) return false;
    }
    return true;
  };

  const prismaMock = {
    customer: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        customers.find((c) => c.id === where.id && c.deletedAt === null) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const cust = customers.find((c) => c.id === where.id);
        if (!cust) throw new Error('Customer not found');
        Object.assign(cust, data);
        return cust;
      },
    },
    messagePricing: {
      findMany: async () => pricing,
      findUnique: async ({ where }: { where: { category: string } }) =>
        pricing.find((p) => p.category === where.category) ?? null,
    },
    message: {
      count: async () => 0,
    },
    messageQuotaReservation: {
      count: async () => 0,
    },
    walletTransaction: {
      findMany: async ({
        where = {},
        skip = 0,
        take,
        orderBy,
      }: {
        where?: Record<string, unknown>;
        skip?: number;
        take?: number;
        orderBy?: unknown;
      }) => {
        const filtered = txs.filter((t) => matchesWhere(t, where));
        const desc = Array.isArray(orderBy)
          ? (orderBy[0] as { createdAt?: string })?.createdAt === 'desc'
          : (orderBy as { createdAt?: string } | undefined)?.createdAt === 'desc';
        filtered.sort((a, b) => {
          const diff = (a.createdAt as Date).getTime() - (b.createdAt as Date).getTime();
          return desc ? -diff : diff;
        });
        return take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
      },
      count: async ({ where = {} }: { where?: Record<string, unknown> }) =>
        txs.filter((t) => matchesWhere(t, where)).length,
      findUnique: async ({ where }: { where: { id?: string; gatewayReference?: string } }) =>
        txs.find(
          (t) =>
            (where.id && t.id === where.id) ||
            (where.gatewayReference && t.gatewayReference === where.gatewayReference)
        ) ?? null,
      findFirst: async ({ where }: { where: { customerId?: string; status?: string; note?: { contains?: string } } }) =>
        txs.find(
          (t) =>
            (!where.customerId || t.customerId === where.customerId) &&
            (!where.status || t.status === where.status) &&
            (!where.note?.contains || String(t.note ?? '').includes(where.note.contains))
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `00000000-0000-4000-8000-${String(txs.length + 1).padStart(12, '0')}`,
          quantity: 1,
          unitPrice: null,
          createdAt: data.createdAt instanceof Date ? data.createdAt : new Date(Date.now() + txs.length * 1000),
          ...data,
        };
        txs.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = txs.find((t) => t.id === where.id);
        if (!row) throw new Error('Tx not found');
        Object.assign(row, data);
        return row;
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const prev = lockQueue;
      let release!: () => void;
      lockQueue = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      try {
        return await fn(prismaMock);
      } finally {
        release();
      }
    },
  } as unknown as PrismaClient;

  const fetchMock: typeof fetch = async (input) => {
    const url = String(input);
    if (url === 'https://api.razorpay.com/v1/orders') {
      return new Response(
        JSON.stringify({ id: 'order_rzp_1001', amount: 25000, currency: 'INR' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const walletService = new WalletService(() => prismaMock, envOverride, fetchMock);
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use('/api/v1/wallet', createWalletRouter({ env: envOverride, walletService }));
  app.use(createErrorHandler(pino({ level: 'silent' })));

  return { app, walletService, customers, txs };
}

describe('Wallet & Billing Production Readiness (INR, Razorpay, Pagination, Statement, Concurrency)', () => {
  it('completes Razorpay INR order -> verify -> duplicate webhook idempotency and rejects invalid signatures', async () => {
    const { app, customers } = createWalletHarness();
    const tokenA = makeToken(CUST_A);

    const intentRes = await request(app)
      .post('/api/v1/wallet/recharge-intent')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ amount: 250, paymentMethod: 'Razorpay', currency: 'INR' });
    expect(intentRes.status).toBe(201);
    expect(intentRes.body.data).toMatchObject({
      gateway: 'razorpay',
      orderId: 'order_rzp_1001',
      currency: 'INR',
      amount: 250,
    });

    const badSigRes = await request(app)
      .post('/api/v1/wallet/razorpay-verify')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        razorpayOrderId: 'order_rzp_1001',
        razorpayPaymentId: 'pay_rzp_1001',
        razorpaySignature: 'invalid_signature_hex',
        amount: 250,
        currency: 'INR',
      });
    expect(badSigRes.status).toBe(401);

    const validSig = crypto
      .createHmac('sha256', RZP_KEY_SECRET)
      .update('order_rzp_1001|pay_rzp_1001')
      .digest('hex');
    const verifyRes = await request(app)
      .post('/api/v1/wallet/razorpay-verify')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        razorpayOrderId: 'order_rzp_1001',
        razorpayPaymentId: 'pay_rzp_1001',
        razorpaySignature: validSig,
        amount: 250,
        currency: 'INR',
      });
    expect(verifyRes.status).toBe(200);
    expect(Number(customers[0]!.walletBalance)).toBe(300);

    // Duplicate Razorpay webhook must be idempotent (never double-credit)
    const webhookPayload = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_rzp_1001',
            order_id: 'order_rzp_1001',
            amount: 25000,
            currency: 'INR',
            status: 'captured',
            notes: { customerId: CUST_A },
          },
        },
      },
    });
    const webhookSig = crypto
      .createHmac('sha256', RZP_WEBHOOK_SECRET)
      .update(webhookPayload)
      .digest('hex');

    const dupWebhookRes = await request(app)
      .post('/api/v1/wallet/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', webhookSig)
      .send(webhookPayload);
    expect(dupWebhookRes.status).toBe(200);
    expect(dupWebhookRes.body.data.idempotent).toBe(true);
    expect(Number(customers[0]!.walletBalance)).toBe(300);

    // Invalid webhook signature must be rejected
    const badWebhookRes = await request(app)
      .post('/api/v1/wallet/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', 'deadbeef')
      .send(webhookPayload);
    expect(badWebhookRes.status).toBe(401);
  });

  it('rejects unsigned webhooks when secret is missing in production mode', async () => {
    const prodEnv = parseEnv({
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      API_PREFIX: '/api/v1',
      CORS_ORIGINS: 'http://localhost:3000',
      JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
      JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
    });
    const { app } = createWalletHarness(prodEnv);
    const res = await request(app)
      .post('/api/v1/wallet/webhook')
      .send({
        customerId: CUST_A,
        gatewayReference: 'pay_unauth',
        amount: 100,
        status: 'Success',
      });
    expect(res.status).toBe(403);
  });

  it('handles deductions, idempotent refunds, obsolete monthlySpendCap, concurrency, backend pagination, and CSV statement', async () => {
    const { app, walletService, customers } = createWalletHarness();
    const tokenA = makeToken(CUST_A);
    const tokenB = makeToken(CUST_B);

    // Obsolete monthlySpendCap (1000) with monthlySpend (999.99) must NOT block legitimate deduction of 1.00
    const ded = await walletService.deductForMessage({
      customerId: CUST_A,
      category: 'Marketing',
      quantity: 1,
      idempotencyKey: 'wa_msg_1',
      note: 'Campaign send 1',
    });
    expect(ded.ok).toBe(true);
    expect(Number(customers[0]!.walletBalance)).toBe(49);

    // Duplicate retry with same idempotencyKey must NOT double charge
    const dupDed = await walletService.deductForMessage({
      customerId: CUST_A,
      category: 'Marketing',
      quantity: 1,
      idempotencyKey: 'wa_msg_1',
    });
    expect(dupDed.ok && dupDed.alreadyCharged).toBe(true);
    expect(Number(customers[0]!.walletBalance)).toBe(49);

    // Permanent failure refund + duplicate refund idempotency
    const ref = await walletService.refundMessageDeduction({
      customerId: CUST_A,
      idempotencyKey: 'wa_msg_1',
      amount: 1,
      category: 'Marketing',
      note: 'Permanent Meta failure refund',
    });
    expect(ref.ok).toBe(true);
    expect(Number(customers[0]!.walletBalance)).toBe(50);

    const dupRef = await walletService.refundMessageDeduction({
      customerId: CUST_A,
      idempotencyKey: 'wa_msg_1',
      amount: 1,
      category: 'Marketing',
    });
    expect(dupRef.alreadyRefunded).toBe(true);
    expect(Number(customers[0]!.walletBalance)).toBe(50);

    // Concurrent deductions on CUST_B (balance = 10.00, unitPrice = 1.00) -> 15 concurrent requests -> exactly 10 succeed, 0 overdraft
    const concurrent = await Promise.all(
      Array.from({ length: 15 }, (_, idx) =>
        walletService.deductForMessage({
          customerId: CUST_B,
          category: 'Marketing',
          quantity: 1,
          idempotencyKey: `conc_${idx}`,
        })
      )
    );
    expect(concurrent.filter((r) => r.ok)).toHaveLength(10);
    expect(concurrent.filter((r) => !r.ok && r.reason === 'INSUFFICIENT_BALANCE')).toHaveLength(5);
    expect(Number(customers[1]!.walletBalance)).toBe(0);

    // Summary returns INR + authoritative ledger totals
    const summaryRes = await request(app)
      .get('/api/v1/wallet')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.body.data).toMatchObject({
      currency: 'INR',
      currencySymbol: '₹',
      totalDeductions: 1,
      totalRefunds: 1,
      billedMessages: 1,
    });

    // Backend pagination & date/type/search filters
    const pageRes = await request(app)
      .get('/api/v1/wallet/transactions?page=1&limit=1&type=Credit&search=Permanent')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(pageRes.status).toBe(200);
    expect(pageRes.body.data).toHaveLength(1);
    expect(pageRes.body.meta).toMatchObject({ page: 1, limit: 1, total: 1, totalPages: 1 });

    // Tenant isolation: CUST_B cannot see CUST_A's transactions
    const tenantBRes = await request(app)
      .get('/api/v1/wallet/transactions?search=Campaign')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(tenantBRes.status).toBe(200);
    expect(tenantBRes.body.data).toEqual([]);

    // Statement JSON & CSV download
    const stmtJsonRes = await request(app)
      .get('/api/v1/wallet/statement?format=json')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(stmtJsonRes.status).toBe(200);
    expect(stmtJsonRes.body.data.currency).toBe('INR');
    expect(stmtJsonRes.body.data.summary).toMatchObject({
      openingBalance: 0,
      totalDeductions: 1,
      totalRefunds: 1,
      closingBalance: 50,
    });

    const stmtCsvRes = await request(app)
      .get('/api/v1/wallet/statement?format=csv')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(stmtCsvRes.status).toBe(200);
    expect(stmtCsvRes.headers['content-type']).toContain('text/csv');
    expect(stmtCsvRes.text).toContain('Currency,INR');
    expect(stmtCsvRes.text).toContain('Closing Balance (INR),50.00');
  });
});
