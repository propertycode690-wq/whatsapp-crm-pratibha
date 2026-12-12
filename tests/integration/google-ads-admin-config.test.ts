import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { decryptSecret } from '../../src/common/utils/crypto';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { IngestService } from '../../src/modules/ingest/ingest.service';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  APP_PUBLIC_URL: 'https://crm.example.com',
  CORS_ORIGINS: 'http://localhost:5173',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
});

const UUID_CUST_1 = '11111111-1111-4111-8111-111111111111';
const UUID_CUST_2 = '22222222-2222-4222-8222-222222222222';
const UUID_ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_ADMIN_2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UUID_AGENT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function createGoogleAdsTestPrisma() {
  const leadSources: Array<Record<string, unknown>> = [];
  const leads: Array<Record<string, unknown>> = [];
  const receipts: Array<Record<string, unknown>> = [];
  const seq = { n: 1 };
  const nextId = (prefix: string) => `${prefix}-${seq.n++}`;

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(prisma),
    leadSource: {
      findMany: async ({ where }: { where: { customerId: string } }) =>
        leadSources.filter((s) => s.customerId === where.customerId),
      findUnique: async ({
        where,
      }: {
        where: { customerId_sourceKey: { customerId: string; sourceKey: string } };
      }) =>
        leadSources.find(
          (s) =>
            s.customerId === where.customerId_sourceKey.customerId &&
            s.sourceKey === where.customerId_sourceKey.sourceKey
        ) ?? null,
      upsert: async ({
        where,
        update,
        create,
      }: {
        where: { customerId_sourceKey: { customerId: string; sourceKey: string } };
        update: Record<string, unknown>;
        create: Record<string, unknown>;
      }) => {
        const existing = leadSources.find(
          (s) =>
            s.customerId === where.customerId_sourceKey.customerId &&
            s.sourceKey === where.customerId_sourceKey.sourceKey
        );
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() });
          return existing;
        }
        const created = {
          id: nextId('ls'),
          externalAccountId: null,
          tokenExpiresAt: null,
          metadata: null,
          receivedCount: 0,
          lastSyncAt: null,
          lastTestStatus: null,
          fieldMapping: null,
          updatedAt: new Date(),
          ...create,
        };
        leadSources.push(created);
        return created;
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const row = leadSources.find((s) => s.id === where.id);
        if (!row) throw new Error('LeadSource not found');
        if (
          data.receivedCount &&
          typeof data.receivedCount === 'object' &&
          'increment' in (data.receivedCount as Record<string, unknown>)
        ) {
          row.receivedCount =
            Number(row.receivedCount || 0) +
            Number((data.receivedCount as { increment: number }).increment);
        }
        Object.assign(row, {
          ...data,
          receivedCount: row.receivedCount,
          updatedAt: new Date(),
        });
        return row;
      },
    },
    inboundEventReceipt: {
      findUnique: async ({
        where,
      }: {
        where: { customerId_externalEventId: { customerId: string; externalEventId: string } };
      }) =>
        receipts.find(
          (r) =>
            r.customerId === where.customerId_externalEventId.customerId &&
            r.externalEventId === where.customerId_externalEventId.externalEventId
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId('rcpt'), ...data, createdAt: new Date() };
        receipts.push(row);
        return row;
      },
    },
    lead: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        leads.find(
          (l) =>
            l.deletedAt === null &&
            (where.phoneNormalized ? l.phoneNormalized === where.phoneNormalized : true) &&
            (where.phone ? l.phone === where.phone : true)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId('lead'), deletedAt: null, ...data, createdAt: new Date(), updatedAt: new Date() };
        leads.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = leads.find((l) => l.id === where.id);
        if (!row) throw new Error('Lead not found');
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      },
    },
    leadActivity: {
      create: async ({ data }: { data: Record<string, unknown> }) => ({ id: nextId('act'), ...data }),
    },
    leadTouchpoint: {
      create: async ({ data }: { data: Record<string, unknown> }) => ({ id: nextId('tp'), ...data }),
    },
    contact: {
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => ({
        id: nextId('contact'),
        deletedAt: null,
        ...data,
      }),
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => ({
        id: where.id,
        ...data,
      }),
    },
    _state: { leadSources, leads },
  };

  return prisma as unknown as PrismaClient & { _state: { leadSources: Array<Record<string, unknown>>; leads: Array<Record<string, unknown>> } };
}

function makeToken(userId: string, customerId: string, role: typeof ACTIVE_ROLES[keyof typeof ACTIVE_ROLES], tier: typeof DASHBOARD_TIERS[keyof typeof DASHBOARD_TIERS]) {
  return signAccessToken(
    { sub: userId, customerId, role, dashboardTier: tier, email: `${userId}@test.local` },
    testEnv
  );
}

describe('Google Ads Lead Forms — Admin Configuration Flow', () => {
  it('generates & encrypts tenant-specific webhook URL and key, never leaks secret on GET /lead-sources, and supports key regeneration', async () => {
    const prisma = createGoogleAdsTestPrisma();
    const integrationsService = new IntegrationsService(() => prisma, testEnv);
    const ingestService = new IngestService(() => prisma, testEnv);
    const app = createApp({
      env: testEnv,
      getPrisma: () => prisma,
      integrationsService,
      ingestService,
    });

    const admin1Token = makeToken(UUID_ADMIN_1, UUID_CUST_1, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);
    const admin2Token = makeToken(UUID_ADMIN_2, UUID_CUST_2, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);
    const agent1Token = makeToken(UUID_AGENT_1, UUID_CUST_1, ACTIVE_ROLES.AGENT, DASHBOARD_TIERS.AGENT);

    // 1. AGENT cannot access admin Google Ads webhook config
    const agentRes = await request(app)
      .get('/api/v1/lead-sources/google-ads/webhook-config')
      .set('Authorization', `Bearer ${agent1Token}`);
    expect(agentRes.status).toBe(403);

    // 2. Customer Admin A retrieves/generates config
    const resA1 = await request(app)
      .get('/api/v1/lead-sources/google-ads/webhook-config')
      .set('Authorization', `Bearer ${admin1Token}`);
    expect(resA1.status).toBe(200);
    expect(resA1.body.data.generated).toBe(true);
    expect(resA1.body.data.webhookUrl).toBe(`https://crm.example.com/api/v1/ingest/google-ads/${UUID_CUST_1}`);
    expect(resA1.body.data.googleKey).toMatch(/^gads_[A-Za-z0-9_-]{20,}$/);

    const firstKeyA = resA1.body.data.googleKey as string;

    // Verify stored encrypted with AES-256-GCM
    const storedA = prisma._state.leadSources.find((s) => s.customerId === UUID_CUST_1 && s.sourceKey === 'google_ads');
    expect(storedA).toBeTruthy();
    const cipher = (storedA?.credentialsEncrypted as { encrypted: string })?.encrypted;
    expect(typeof cipher).toBe('string');
    expect(cipher).not.toContain(firstKeyA);
    expect(JSON.parse(decryptSecret(cipher, testEnv))).toEqual({ webhookKey: firstKeyA });

    // 3. Subsequent GET returns same key without regenerating
    const resA2 = await request(app)
      .get('/api/v1/lead-sources/google-ads/webhook-config')
      .set('Authorization', `Bearer ${admin1Token}`);
    expect(resA2.status).toBe(200);
    expect(resA2.body.data.generated).toBe(false);
    expect(resA2.body.data.googleKey).toBe(firstKeyA);

    // 4. Ordinary GET /lead-sources never exposes encrypted credentials or googleKey
    const listRes = await request(app)
      .get('/api/v1/lead-sources')
      .set('Authorization', `Bearer ${admin1Token}`);
    expect(listRes.status).toBe(200);
    const gadsItem = listRes.body.data.find((s: Record<string, unknown>) => s.sourceKey === 'google_ads');
    expect(gadsItem.hasCredentials).toBe(true);
    expect(gadsItem.credentialsEncrypted).toBeUndefined();
    expect(gadsItem.googleKey).toBeUndefined();
    expect(JSON.stringify(listRes.body)).not.toContain(firstKeyA);

    // 5. Customer Admin B receives a distinct tenant key & URL
    const resB = await request(app)
      .get('/api/v1/lead-sources/google-ads/webhook-config')
      .set('Authorization', `Bearer ${admin2Token}`);
    expect(resB.status).toBe(200);
    expect(resB.body.data.webhookUrl).toBe(`https://crm.example.com/api/v1/ingest/google-ads/${UUID_CUST_2}`);
    expect(resB.body.data.googleKey).not.toBe(firstKeyA);

    // 6. Regenerating key invalidates old key and activates new key on webhook endpoint
    const regenRes = await request(app)
      .post('/api/v1/lead-sources/google-ads/regenerate-key')
      .set('Authorization', `Bearer ${admin1Token}`)
      .send({});
    expect(regenRes.status).toBe(200);
    expect(regenRes.body.data.regenerated).toBe(true);
    const rotatedKeyA = regenRes.body.data.googleKey as string;
    expect(rotatedKeyA).not.toBe(firstKeyA);

    // Old key rejected on webhook
    const oldWebhookRes = await request(app)
      .post(`/api/v1/ingest/google-ads/${UUID_CUST_1}`)
      .send({
        lead_id: 'gads-evt-old',
        google_key: firstKeyA,
        user_column_data: [
          { column_id: 'FULL_NAME', string_value: 'Old Key Lead' },
          { column_id: 'PHONE_NUMBER', string_value: '+15550001111' },
        ],
      });
    expect(oldWebhookRes.status).toBe(401);

    // New key accepted on webhook and saved to Shared Leads with Google Ads attribution
    const newWebhookRes = await request(app)
      .post(`/api/v1/ingest/google-ads/${UUID_CUST_1}`)
      .send({
        lead_id: 'gads-evt-new',
        google_key: rotatedKeyA,
        campaign_id: 987654,
        form_id: 123456,
        user_column_data: [
          { column_id: 'FULL_NAME', string_value: 'Rotated Key Lead' },
          { column_id: 'PHONE_NUMBER', string_value: '+15550002222' },
        ],
      });
    expect(newWebhookRes.status).toBe(201);
    expect(prisma._state.leads.some((l) => l.name === 'Rotated Key Lead' && l.source === 'Google Ads')).toBe(true);
  });
});
