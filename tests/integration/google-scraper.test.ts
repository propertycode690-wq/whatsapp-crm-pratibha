import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { GoScraperClient } from '../../src/modules/google/goScraper.client';
import { GoogleService, parseGoScraperCsv } from '../../src/modules/google/google.service';
import { WalletService } from '../../src/modules/wallet/wallet.service';
import { clearQueueHandlers, registerQueueHandlers } from '../../src/queues';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  GOOGLE_SCRAPER_URL: 'http://127.0.0.1:8080',
});

const CUST_1 = '11111111-1111-4111-8111-111111111111';
const CUST_2 = '22222222-2222-4222-8222-222222222222';
const ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const AGENT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SUPER_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const SAMPLE_GO_CSV = [
  'input_id,link,title,category,address,website,phone,review_count,review_rating,place_id,complete_address,emails',
  'id1,https://maps.google.com/?cid=1,"Smile Dental, Clinic",Dentist,"123 Main St, Mumbai",https://smiledental.in,+91 98765 43210,42,4.8,ChIJ_1,"{""city"":""Mumbai"",""country"":""India""}","info@smiledental.in, care@smiledental.in"',
  'id2,https://maps.google.com/?cid=2,=SUM(A1),Clinic,"456 Park Ave",https://no-phone.in,,5,4.1,ChIJ_2,"{""city"":""Delhi"",""country"":""India""}",',
].join('\r\n');

function createMockPrisma() {
  const customers: Record<string, { id: string; walletBalance: number; reservedBalance: number; monthlySpend: number; monthlySpendCap: number; autoPauseOnZero: boolean; deletedAt: null }> = {
    [CUST_1]: { id: CUST_1, walletBalance: 10, reservedBalance: 0, monthlySpend: 0, monthlySpendCap: 100, autoPauseOnZero: true, deletedAt: null },
    [CUST_2]: { id: CUST_2, walletBalance: 10, reservedBalance: 0, monthlySpend: 0, monthlySpendCap: 100, autoPauseOnZero: true, deletedAt: null },
  };
  const walletTransactions: Array<Record<string, unknown>> = [];
  const searches: Array<Record<string, unknown>> = [];
  const businesses: Array<Record<string, unknown>> = [];
  const leads: Array<Record<string, unknown>> = [];
  let seq = 1;
  const nextUuid = () => `99999999-9999-4999-8999-${String(seq++).padStart(12, '0')}`;

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    messagePricing: {
      findUnique: async ({ where }: { where: { category: string } }) =>
        where.category === 'LeadFinder_Search' ? { category: 'LeadFinder_Search', unitPrice: '0.5000' } : null,
    },
    customer: {
      findFirst: async ({ where }: { where: { id: string } }) => customers[where.id] ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const cust = customers[where.id]!;
        if (data.walletBalance !== undefined) cust.walletBalance = Number(data.walletBalance);
        if (data.monthlySpend !== undefined) cust.monthlySpend = Number(data.monthlySpend);
        return cust;
      },
    },
    walletTransaction: {
      findUnique: async ({ where }: { where: { gatewayReference: string } }) =>
        walletTransactions.find((t) => t.gatewayReference === where.gatewayReference) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextUuid(), ...data, createdAt: new Date() };
        walletTransactions.push(row);
        return row;
      },
    },
    googlePlacesSearch: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        searches.find((s) => {
          if (where.id && s.id !== where.id) return false;
          if (where.customerId && s.customerId !== where.customerId) return false;
          if (where.status && typeof where.status === 'object' && 'in' in (where.status as Record<string, unknown>)) {
            const list = (where.status as { in: string[] }).in;
            if (!list.includes(String(s.status))) return false;
          }
          return true;
        }) ?? null,
      findMany: async ({ where }: { where: { customerId: string } }) =>
        searches.filter((s) => s.customerId === where.customerId),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextUuid(), ...data, createdAt: new Date() };
        searches.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = searches.find((s) => s.id === where.id)!;
        Object.assign(found, data);
        return found;
      },
      updateMany: async ({ where, data }: { where: { id: string; customerId: string }; data: Record<string, unknown> }) => {
        let count = 0;
        for (const s of searches) {
          if (s.id === where.id && s.customerId === where.customerId) {
            Object.assign(s, data);
            count += 1;
          }
        }
        return { count };
      },
      delete: async ({ where }: { where: { id: string } }) => {
        const idx = searches.findIndex((s) => s.id === where.id);
        if (idx >= 0) searches.splice(idx, 1);
      },
    },
    googleExtractedBusiness: {
      upsert: async ({ where, create, update }: { where: { customerId_placeId: { customerId: string; placeId: string } }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const existing = businesses.find(
          (b) => b.customerId === where.customerId_placeId.customerId && b.placeId === where.customerId_placeId.placeId
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { id: nextUuid(), ...create, extractedAt: new Date() };
        businesses.push(row);
        return row;
      },
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        businesses.find((b) => b.customerId === where.customerId && b.name === where.name && b.address === where.address) ?? null,
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        businesses.filter((b) => {
          if (where.customerId && b.customerId !== where.customerId) return false;
          if (where.id && typeof where.id === 'object' && 'in' in (where.id as Record<string, unknown>)) {
            if (!(where.id as { in: string[] }).in.includes(String(b.id))) return false;
          }
          if (where.status && b.status !== where.status) return false;
          return true;
        }),
      count: async ({ where }: { where: Record<string, unknown> }) =>
        businesses.filter((b) => b.customerId === where.customerId).length,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextUuid(), ...data, extractedAt: new Date() };
        businesses.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = businesses.find((b) => b.id === where.id)!;
        Object.assign(found, data);
        return found;
      },
      deleteMany: async ({ where }: { where: { customerId: string; id: { in: string[] } } }) => {
        let deleted = 0;
        for (let i = businesses.length - 1; i >= 0; i -= 1) {
          if (businesses[i]!.customerId === where.customerId && where.id.in.includes(String(businesses[i]!.id))) {
            businesses.splice(i, 1);
            deleted += 1;
          }
        }
        return { count: deleted };
      },
    },
    lead: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        leads.find((l) => l.phoneNormalized === where.phoneNormalized && l.deletedAt === null) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextUuid(), ...data, deletedAt: null, createdAt: new Date() };
        leads.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = leads.find((l) => l.id === where.id)!;
        Object.assign(found, data);
        return found;
      },
    },
  };

  return {
    prisma: prisma as unknown as PrismaClient,
    customers,
    walletTransactions,
    searches,
    businesses,
    leads,
  };
}

describe('Google Scraper Sidecar Backend Integration (Mocked Go HTTP)', () => {
  beforeEach(() => {
    clearQueueHandlers();
  });

  it('parses RFC-4180 Go CSV with quoted commas, complete_address JSON, and emails', () => {
    const parsed = parseGoScraperCsv(SAMPLE_GO_CSV);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      name: 'Smile Dental, Clinic',
      category: 'Dentist',
      phone: '+919876543210',
      email: 'info@smiledental.in',
      city: 'Mumbai',
      country: 'India',
      rating: 4.8,
      reviewCount: 42,
    });
    expect(parsed[1]?.phone).toBeNull();
  });

  it('enforces RBAC, tenant isolation, wallet deduction, Go polling, DB save, Lead import, and safe CSV export', async () => {
    const mockDb = createMockPrisma();
    let statusStep = 0;
    let deletedGoJobId: string | null = null;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v1/jobs') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'go-job-123' }), { status: 201 });
      }
      if (url.endsWith('/api/v1/jobs/go-job-123') && init?.method === 'GET') {
        statusStep += 1;
        const Status = statusStep === 1 ? 'working' : 'ok';
        return new Response(JSON.stringify({ ID: 'go-job-123', Status }), { status: 200 });
      }
      if (url.endsWith('/api/v1/jobs/go-job-123/download')) {
        return new Response(SAMPLE_GO_CSV, { status: 200 });
      }
      if (url.endsWith('/api/v1/jobs/go-job-123') && init?.method === 'DELETE') {
        deletedGoJobId = 'go-job-123';
        return new Response('', { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    };

    const walletService = new WalletService(() => mockDb.prisma, testEnv);
    const goClient = new GoScraperClient('http://127.0.0.1:8080', mockFetch);
    const googleService = new GoogleService(() => mockDb.prisma, testEnv, {
      goScraperClient: goClient,
      walletService,
      pollIntervalMs: 1,
      maxPollAttempts: 5,
    });

    registerQueueHandlers({
      onGoogleSearchJob: async (data) => {
        await googleService.processSearchJob(data);
      },
    });

    const app = createApp({ env: testEnv, walletService, googleService });
    const adminToken = signAccessToken(
      { sub: ADMIN_1, email: 'admin@test.local', role: ACTIVE_ROLES.CUSTOMER_ADMIN, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN, customerId: CUST_1 },
      testEnv
    );
    const agentToken = signAccessToken(
      { sub: AGENT_1, email: 'agent@test.local', role: ACTIVE_ROLES.AGENT, dashboardTier: DASHBOARD_TIERS.AGENT, customerId: CUST_1 },
      testEnv
    );
    const superToken = signAccessToken(
      { sub: SUPER_1, email: 'super@test.local', role: ACTIVE_ROLES.SUPER_ADMIN, dashboardTier: DASHBOARD_TIERS.SUPER_ADMIN, customerId: null },
      testEnv
    );

    // 1. RBAC & Cross-Tenant Checks
    const agentRes = await request(app)
      .get('/api/v1/google-places/businesses')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(agentRes.status).toBe(403);

    const crossTenantRes = await request(app)
      .post('/api/v1/google-places/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ customerId: CUST_2, keyword: 'Dentist', location: 'Mumbai' });
    expect(crossTenantRes.status).toBe(403);

    // 2. Start Search (deducts $0.50 -> balance $9.50)
    const startRes = await request(app)
      .post('/api/v1/google-places/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ keyword: 'Dentist', location: 'Mumbai', depth: 5 });
    expect(startRes.status).toBe(201);
    expect(startRes.body.data.search.status).toBe('Queued');
    expect(startRes.body.data.search.externalJobId).toBe('go-job-123');
    expect(mockDb.customers[CUST_1]!.walletBalance).toBe(9.5);

    // Wait briefly for setImmediate worker
    await new Promise((r) => setTimeout(r, 40));

    // 3. Verify Completed Search & Persisted Businesses
    const statusRes = await request(app)
      .get(`/api/v1/google-places/searches/${startRes.body.data.search.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.status).toBe('Completed');
    expect(statusRes.body.data.totalFound).toBe(2);
    expect(deletedGoJobId).toBe('go-job-123');

    const bizRes = await request(app)
      .get('/api/v1/google-places/businesses')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(bizRes.status).toBe(200);
    expect(bizRes.body.data.total).toBe(2);

    // 4. Import Selected to CRM Leads (1 imported, 1 skipped due to missing phone)
    const ids = bizRes.body.data.items.map((b: { id: string }) => b.id);
    const importRes = await request(app)
      .post('/api/v1/google-places/businesses/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ businessIds: ids, duplicateStrategy: 'skip' });
    expect(importRes.status).toBe(200);
    expect(importRes.body.data).toMatchObject({ imported: 1, skippedNoPhone: 1, duplicates: 0 });
    expect(mockDb.leads).toHaveLength(1);

    // 5. Export CSV Escapes Formula Injection (=SUM(A1) -> '=SUM(A1))
    const exportRes = await request(app)
      .get(`/api/v1/google-places/businesses/export?customerId=${CUST_1}`)
      .set('Authorization', `Bearer ${superToken}`);
    expect(exportRes.status).toBe(200);
    expect(exportRes.text).toContain("'=SUM(A1)");
  });

  it('refunds wallet idempotently when Go scraper fails and blocks deleting active jobs', async () => {
    const mockDb = createMockPrisma();
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v1/jobs') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'go-job-fail' }), { status: 201 });
      }
      if (url.endsWith('/api/v1/jobs/go-job-fail') && init?.method === 'GET') {
        return new Response(JSON.stringify({ ID: 'go-job-fail', Status: 'failed' }), { status: 200 });
      }
      return new Response('', { status: 404 });
    };

    const walletService = new WalletService(() => mockDb.prisma, testEnv);
    const goClient = new GoScraperClient('http://127.0.0.1:8080', mockFetch);
    const googleService = new GoogleService(() => mockDb.prisma, testEnv, {
      goScraperClient: goClient,
      walletService,
      pollIntervalMs: 1,
      maxPollAttempts: 3,
    });

    const app = createApp({ env: testEnv, walletService, googleService });
    const adminToken = signAccessToken(
      { sub: ADMIN_1, email: 'admin@test.local', role: ACTIVE_ROLES.CUSTOMER_ADMIN, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN, customerId: CUST_1 },
      testEnv
    );

    const startRes = await request(app)
      .post('/api/v1/google-places/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ keyword: 'Bakery', location: 'Pune' });
    expect(startRes.status).toBe(201);
    const searchId = startRes.body.data.search.id;
    expect(mockDb.customers[CUST_1]!.walletBalance).toBe(9.5);

    // Deleting active Queued job must return 409 Conflict
    const delActiveRes = await request(app)
      .delete(`/api/v1/google-places/searches/${searchId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delActiveRes.status).toBe(409);

    // Run worker -> marks Failed and refunds $0.50 -> balance $10.00
    await googleService.processSearchJob({
      customerId: CUST_1,
      searchId,
      externalJobId: 'go-job-fail',
      chargedAmount: 0.5,
    });
    expect(mockDb.customers[CUST_1]!.walletBalance).toBe(10);

    // Second refund call must be idempotent
    const secondRefund = await walletService.refundSearchDeduction({
      customerId: CUST_1,
      searchId,
      amount: 0.5,
    });
    expect(secondRefund.idempotent).toBe(true);
    expect(mockDb.customers[CUST_1]!.walletBalance).toBe(10);

    // Deleting Failed job now succeeds
    const delDoneRes = await request(app)
      .delete(`/api/v1/google-places/searches/${searchId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delDoneRes.status).toBe(200);
  });
});
