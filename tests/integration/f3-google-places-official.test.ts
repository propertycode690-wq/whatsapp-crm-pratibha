import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { GoogleService } from '../../src/modules/google/google.service';
import { WalletService } from '../../src/modules/wallet/wallet.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  GOOGLE_PLACES_API_KEY: 'AIzaTestOfficialKey123456',
});

const CUST_1 = '11111111-1111-4111-8111-111111111111';
const ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function createF3MockPrisma() {
  const customers: Record<string, { id: string; walletBalance: number; reservedBalance: number; monthlySpend: number; monthlySpendCap: number; autoPauseOnZero: boolean; deletedAt: null }> = {
    [CUST_1]: { id: CUST_1, walletBalance: 5, reservedBalance: 0, monthlySpend: 0, monthlySpendCap: 100, autoPauseOnZero: true, deletedAt: null },
  };
  const walletTransactions: Array<Record<string, unknown>> = [];
  const searches: Array<Record<string, unknown>> = [];
  const businesses: Array<Record<string, unknown>> = [];
  const leads: Array<Record<string, unknown>> = [];
  let seq = 1;
  const nextUuid = () => `88888888-8888-4888-8888-${String(seq++).padStart(12, '0')}`;

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    messagePricing: {
      findUnique: async ({ where }: { where: { category: string } }) =>
        where.category === 'LeadFinder_Search' ? { category: 'LeadFinder_Search', unitPrice: '0.2500' } : null,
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
      findUnique: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextUuid(), ...data, createdAt: new Date() };
        walletTransactions.push(row);
        return row;
      },
    },
    googlePlacesSearch: {
      findMany: async ({ where }: { where: { customerId: string } }) =>
        searches.filter((s) => s.customerId === where.customerId),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextUuid(), ...data, createdAt: new Date() };
        searches.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = searches.find((s) => s.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    googleExtractedBusiness: {
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        businesses.filter((b) => {
          if (where.customerId && b.customerId !== where.customerId) return false;
          if (where.id && typeof where.id === 'object' && 'in' in (where.id as Record<string, unknown>)) {
            if (!(where.id as { in: string[] }).in.includes(String(b.id))) return false;
          }
          return true;
        }),
      findFirst: async ({ where }: { where: { id: string; customerId: string } }) =>
        businesses.find((b) => b.id === where.id && b.customerId === where.customerId) ?? null,
      count: async ({ where }: { where: { customerId: string } }) =>
        businesses.filter((b) => b.customerId === where.customerId).length,
      upsert: async ({ where, create, update }: { where: { customerId_placeId: { customerId: string; placeId: string } }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const existing = businesses.find(
          (b) => b.customerId === where.customerId_placeId.customerId && b.placeId === where.customerId_placeId.placeId
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const created = { id: nextUuid(), ...create, extractedAt: new Date() };
        businesses.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = businesses.find((b) => b.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    lead: {
      findFirst: async ({ where }: { where: { customerId: string; phone: string } }) =>
        leads.find((l) => l.customerId === where.customerId && l.phone === where.phone) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextUuid(), ...data, createdAt: new Date(), updatedAt: new Date(), deletedAt: null };
        leads.push(row);
        return row;
      },
    },
  };

  return { prisma: prisma as unknown as PrismaClient, customers, searches, businesses, leads };
}

describe('Module F3: Official Google Places API (LF-1 to LF-4)', () => {
  it('supports official Places API search, Place ID-only storage, live detail fetch, compliance export/import, and daily quota', async () => {
    const mockDb = createF3MockPrisma();
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('places.googleapis.com/v1/places:searchText')) {
        return new Response(
          JSON.stringify({
            places: [
              {
                id: 'ChIJ_OFFICIAL_1',
                displayName: { text: 'Apex Dental Studio' },
                formattedAddress: '100 MG Road, Pune',
                internationalPhoneNumber: '+91 98765 11111',
                websiteUri: 'https://apexdental.example.com',
                rating: 4.9,
                userRatingCount: 120,
                googleMapsUri: 'https://maps.google.com/?cid=999',
                primaryTypeDisplayName: { text: 'Dentist' },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes('places.googleapis.com/v1/places/ChIJ_OFFICIAL_1')) {
        return new Response(
          JSON.stringify({
            id: 'ChIJ_OFFICIAL_1',
            displayName: { text: 'Apex Dental Studio' },
            formattedAddress: '100 MG Road, Pune',
            internationalPhoneNumber: '+91 98765 11111',
            websiteUri: 'https://apexdental.example.com',
            rating: 4.9,
            userRatingCount: 120,
            googleMapsUri: 'https://maps.google.com/?cid=999',
          }),
          { status: 200 }
        );
      }
      return new Response('', { status: 404 });
    };

    const walletService = new WalletService(() => mockDb.prisma, testEnv);
    const googleService = new GoogleService(() => mockDb.prisma, testEnv, {
      walletService,
      fetchImpl: mockFetch,
      dailySearchLimit: 2,
    });
    const app = createApp({ env: testEnv, walletService, googleService });
    const adminToken = signAccessToken(
      { sub: ADMIN_1, email: 'admin@test.local', role: ACTIVE_ROLES.CUSTOMER_ADMIN, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN, customerId: CUST_1 },
      testEnv
    );

    // LF-4: Quota check before search
    const quotaBefore = await request(app)
      .get('/api/v1/google-places/quota')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(quotaBefore.status).toBe(200);
    expect(quotaBefore.body.data).toMatchObject({
      dailyUsed: 0,
      dailyLimit: 2,
      remainingToday: 2,
      unitCost: 0.25,
      googlePlacesConfigured: true,
    });

    // LF-1 & LF-2: Official search stores Place ID only (no phone/address/website in DB)
    const searchRes = await request(app)
      .post('/api/v1/google-places/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ keyword: 'Dentist', location: 'Pune', provider: 'official' });
    expect(searchRes.status).toBe(201);
    expect(searchRes.body.data.provider).toBe('official_places_api');
    expect(searchRes.body.data.attribution).toBe('Powered by Google');
    expect(searchRes.body.data.results[0].name).toBe('Apex Dental Studio');
    expect(mockDb.customers[CUST_1]!.walletBalance).toBe(4.75);
    expect(mockDb.businesses[0]).toMatchObject({
      placeId: 'ChIJ_OFFICIAL_1',
      phone: null,
      address: null,
      website: null,
      source: 'Google Places API',
    });

    const bizId = String(mockDb.businesses[0]!.id);

    // LF-2: Live details fetched on demand + status update
    const detailRes = await request(app)
      .get(`/api/v1/google-places/businesses/${bizId}/details`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.liveDetails.phone).toBe('+91 98765 11111');
    expect(detailRes.body.data.attribution).toBe('Powered by Google');

    const patchRes = await request(app)
      .patch(`/api/v1/google-places/businesses/${bizId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'Qualified' });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.data.status).toBe('Qualified');

    // LF-3: Block bulk CSV export of Google Places API records
    const exportRes = await request(app)
      .get('/api/v1/google-places/businesses/export')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(exportRes.status).toBe(403);

    // LF-3: Block Lead import without recorded opt-in OR without consent evidence (optInText)
    const blockedImport = await request(app)
      .post('/api/v1/google-places/businesses/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ businessIds: [bizId] });
    expect(blockedImport.status).toBe(400);

    const blockedNoEvidence = await request(app)
      .post('/api/v1/google-places/businesses/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ businessIds: [bizId], optInRecorded: true });
    expect(blockedNoEvidence.status).toBe(400);

    const allowedImport = await request(app)
      .post('/api/v1/google-places/businesses/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ businessIds: [bizId], optInRecorded: true, optInText: 'Signed form #42' });
    expect(allowedImport.status).toBe(200);
    expect(allowedImport.body.data.imported).toBe(1);
    expect(mockDb.leads[0]).toMatchObject({
      consentStatus: 'Opted_In',
      phone: '+919876511111',
      customerId: CUST_1,
      createdByUserId: ADMIN_1,
    });
    expect(mockDb.leads[0]!.attributionMeta).toMatchObject({
      latestMeta: {
        optInRecorded: true,
        optInText: 'Signed form #42',
        optInRecordedBy: ADMIN_1,
        optInCustomerId: CUST_1,
        optInSource: 'Google Places API',
      },
    });

    // LF-4: Block official search if LeadFinder_Search rate card is missing/zero
    const zeroRateDb = createF3MockPrisma();
    (zeroRateDb.prisma as unknown as { messagePricing: { findUnique: () => Promise<null> } }).messagePricing.findUnique = async () => null;
    const zeroRateApp = createApp({
      env: testEnv,
      walletService: new WalletService(() => zeroRateDb.prisma, testEnv),
      googleService: new GoogleService(() => zeroRateDb.prisma, testEnv, { fetchImpl: mockFetch }),
    });
    const zeroRateRes = await request(zeroRateApp)
      .post('/api/v1/google-places/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ keyword: 'Dentist', location: 'Pune', provider: 'official' });
    expect(zeroRateRes.status).toBe(400);
    expect(zeroRateRes.body.error?.message).toContain('LeadFinder_Search');

    // LF-4: Enforce daily search limit (limit = 2)
    await request(app)
      .post('/api/v1/google-places/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ keyword: 'Clinic', location: 'Pune', provider: 'official' });

    const quotaExceeded = await request(app)
      .post('/api/v1/google-places/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ keyword: 'Hospital', location: 'Pune', provider: 'official' });
    expect(quotaExceeded.status).toBe(400);
  });
});
