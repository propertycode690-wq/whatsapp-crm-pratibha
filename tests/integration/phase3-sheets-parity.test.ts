import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { encryptSecret } from '../../src/common/utils/crypto';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  GOOGLE_CLIENT_ID: 'google-client-id-12345',
  GOOGLE_CLIENT_SECRET: 'google-client-secret-12345',
  GOOGLE_REDIRECT_URI: 'http://localhost:4000/api/v1/lead-sources/google-sheets/oauth/callback',
});

const UUID_CUST_1 = '11111111-1111-4111-8111-111111111111';
const UUID_CUST_2 = '22222222-2222-4222-8222-222222222222';
const UUID_ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_ADMIN_2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UUID_CAMP_1 = '50000000-0000-4000-8000-000000000001';
const UUID_CONV_1 = '70000000-0000-4000-8000-000000000001';

function createPhase3MockPrisma() {
  const leadSources: Array<Record<string, unknown>> = [];
  const leads: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [];
  const campaigns: Array<Record<string, unknown>> = [
    { id: UUID_CAMP_1, customerId: UUID_CUST_1, status: 'Completed', deletedAt: null },
  ];
  const campaignRecipients: Array<Record<string, unknown>> = [
    { id: 'rec-1', campaignId: UUID_CAMP_1, customerId: UUID_CUST_1, status: 'Failed', errorReason: 'Timeout' },
    { id: 'rec-2', campaignId: UUID_CAMP_1, customerId: UUID_CUST_1, status: 'Sent', errorReason: null },
  ];
  const conversations: Array<Record<string, unknown>> = [
    { id: UUID_CONV_1, customerId: UUID_CUST_1, channel: 'WhatsApp', tags: [] },
  ];

  const prisma = {
    leadSource: {
      findMany: async ({ where }: { where?: Record<string, unknown> }) =>
        leadSources.filter((ls) => {
          if (where?.customerId && ls.customerId !== where.customerId) return false;
          if (where?.sourceKey && ls.sourceKey !== where.sourceKey) return false;
          if (where?.enabled !== undefined && ls.enabled !== where.enabled) return false;
          if (where?.connected !== undefined && ls.connected !== where.connected) return false;
          return true;
        }),
      findUnique: async ({
        where,
      }: {
        where: { customerId_sourceKey?: { customerId: string; sourceKey: string } };
      }) =>
        leadSources.find(
          (ls) =>
            ls.customerId === where.customerId_sourceKey?.customerId &&
            ls.sourceKey === where.customerId_sourceKey?.sourceKey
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
          (ls) =>
            ls.customerId === where.customerId_sourceKey.customerId &&
            ls.sourceKey === where.customerId_sourceKey.sourceKey
        );
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() });
          return existing;
        }
        const created = { id: crypto.randomUUID(), receivedCount: 0, ...create, updatedAt: new Date() };
        leadSources.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = leadSources.findIndex((ls) => ls.id === where.id);
        if (idx === -1) throw new Error('LeadSource not found');
        const next = { ...leadSources[idx], ...data };
        if (data.receivedCount && typeof data.receivedCount === 'object' && 'increment' in data.receivedCount) {
          next.receivedCount = Number(leadSources[idx].receivedCount || 0) + Number((data.receivedCount as { increment: number }).increment);
        }
        leadSources[idx] = next;
        return next;
      },
    },
    lead: {
      findFirst: async ({ where }: { where?: Record<string, unknown> }) =>
        leads.find((l) => {
          if (where?.deletedAt === null && l.deletedAt !== null) return false;
          if (Array.isArray(where?.OR)) {
            return (where.OR as Array<Record<string, unknown>>).some(
              (c) => (c.phoneNormalized && l.phoneNormalized === c.phoneNormalized) || (c.phone && l.phone === c.phone)
            );
          }
          return false;
        }) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), ...data, deletedAt: null, createdAt: new Date(), updatedAt: new Date() };
        leads.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = leads.findIndex((l) => l.id === where.id);
        if (idx === -1) throw new Error('Lead not found');
        leads[idx] = { ...leads[idx], ...data };
        return leads[idx];
      },
    },
    conversation: {
      findFirst: async ({ where }: { where?: Record<string, unknown> }) =>
        conversations.find((c) => c.id === where?.id && (!where?.customerId || c.customerId === where.customerId)) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = conversations.findIndex((c) => c.id === where.id);
        conversations[idx] = { ...conversations[idx], ...data };
        return conversations[idx];
      },
    },
    message: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const m = { id: crypto.randomUUID(), ...data, createdAt: new Date() };
        messages.push(m);
        return m;
      },
    },
    campaign: {
      findFirst: async ({ where }: { where?: Record<string, unknown> }) =>
        campaigns.find((c) => c.id === where?.id && (!where?.customerId || c.customerId === where.customerId)) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = campaigns.findIndex((c) => c.id === where.id);
        campaigns[idx] = { ...campaigns[idx], ...data };
        return campaigns[idx];
      },
    },
    campaignRecipient: {
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const rec of campaignRecipients) {
          if (
            rec.campaignId === where.campaignId &&
            rec.customerId === where.customerId &&
            rec.status === where.status &&
            (!where.id || rec.id === where.id)
          ) {
            Object.assign(rec, data);
            count += 1;
          }
        }
        return { count };
      },
    },
  };

  return { prisma: prisma as unknown as PrismaClient, leadSources, leads, messages, campaignRecipients, campaigns };
}

function makeAdminToken(userId: string, customerId: string, email: string) {
  return signAccessToken(
    {
      sub: userId,
      customerId,
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
      email,
    },
    testEnv
  );
}

describe('Phase 3 Google Sheets OAuth, Chunked Sync & UI Parity APIs', () => {
  let mockDb: ReturnType<typeof createPhase3MockPrisma>;

  beforeEach(() => {
    mockDb = createPhase3MockPrisma();
  });

  it('generates signed Google OAuth URL, rejects tampered state, stores encrypted tokens, and omits secrets from listLeadSources', async () => {
    const fetchMock: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(
          JSON.stringify({ access_token: 'ya29.fresh_token', refresh_token: '1//refresh_secret', expires_in: 3600 }),
          { status: 200 }
        );
      }
      if (url.includes('googleapis.com/oauth2/v2/userinfo')) {
        return new Response(JSON.stringify({ email: 'ops@acme.com' }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    }) as typeof fetch;

    const integrationsService = new IntegrationsService(() => mockDb.prisma, testEnv, fetchMock);
    const app = createApp({ env: testEnv, integrationsService });
    const admin1Token = makeAdminToken(UUID_ADMIN_1, UUID_CUST_1, 'admin1@t1.com');

    const urlRes = await request(app)
      .get('/api/v1/lead-sources/google-sheets/oauth/url')
      .set('Authorization', `Bearer ${admin1Token}`);
    expect(urlRes.status).toBe(200);
    const authUrl = new URL(urlRes.body.data.url);
    const state = authUrl.searchParams.get('state')!;
    expect(state).toBeTruthy();

    // Tampered state must fail
    const badCb = await request(app)
      .get(`/api/v1/lead-sources/google-sheets/oauth/callback?code=abc&state=${encodeURIComponent(state + 'tamper')}`)
      .set('Accept', 'application/json');
    expect(badCb.status).toBe(400);

    // Valid callback stores encrypted tokens and googleEmail
    const okCb = await request(app)
      .get(`/api/v1/lead-sources/google-sheets/oauth/callback?code=auth-code-123&state=${encodeURIComponent(state)}`)
      .set('Accept', 'application/json');
    expect(okCb.status).toBe(200);
    expect(okCb.body.data.googleEmail).toBe('ops@acme.com');

    // listLeadSources never exposes refreshToken or credentialsEncrypted
    const listRes = await request(app)
      .get('/api/v1/lead-sources')
      .set('Authorization', `Bearer ${admin1Token}`);
    expect(listRes.status).toBe(200);
    const gs = listRes.body.data.find((s: { sourceKey: string }) => s.sourceKey === 'google_sheets');
    expect(gs.hasCredentials).toBe(true);
    expect(gs.credentialsEncrypted).toBeUndefined();
    expect(JSON.stringify(gs)).not.toContain('1//refresh_secret');
  });

  it('refreshes expired OAuth tokens and paginates Google Sheets beyond 500 rows with tenant isolation', async () => {
    const expiredCreds = {
      encrypted: encryptSecret(
        JSON.stringify({
          authMode: 'oauth',
          accessToken: 'ya29.expired',
          refreshToken: '1//refresh_valid',
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
          spreadsheetId: 'sheet-abc',
          sheetName: 'Leads',
        }),
        testEnv
      ),
    };
    mockDb.leadSources.push({
      id: 'ls-gs-1',
      customerId: UUID_CUST_1,
      sourceKey: 'google_sheets',
      name: 'Google Sheets',
      connected: true,
      enabled: true,
      receivedCount: 0,
      credentialsEncrypted: expiredCreds,
      fieldMapping: { _spreadsheetId: 'sheet-abc', _sheetName: 'Leads' },
      metadata: { syncIntervalMinutes: 5 },
    });

    // Build 505 data rows across 2 chunks (500 + 6 rows)
    const chunk1: string[][] = [['Name', 'Phone', 'Email']];
    for (let i = 1; i <= 499; i += 1) {
      chunk1.push([`Lead ${i}`, `+91980000${String(i).padStart(4, '0')}`, `l${i}@test.com`]);
    }
    const chunk2: string[][] = [];
    for (let i = 500; i <= 505; i += 1) {
      chunk2.push([`Lead ${i}`, `+91980000${String(i).padStart(4, '0')}`, `l${i}@test.com`]);
    }

    let refreshCalled = false;
    const fetchMock: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        refreshCalled = true;
        return new Response(JSON.stringify({ access_token: 'ya29.refreshed', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('A1%3AZ500')) {
        return new Response(JSON.stringify({ values: chunk1 }), { status: 200 });
      }
      if (url.includes('A501%3AZ1000')) {
        return new Response(JSON.stringify({ values: chunk2 }), { status: 200 });
      }
      return new Response(JSON.stringify({ values: [] }), { status: 200 });
    }) as typeof fetch;

    const integrationsService = new IntegrationsService(() => mockDb.prisma, testEnv, fetchMock);
    const syncRes = await integrationsService.runScheduledGoogleSheetsSync();

    expect(refreshCalled).toBe(true);
    expect(syncRes.tenantsProcessed).toBe(1);
    expect(syncRes.totalImported).toBe(505);
    expect(mockDb.leads).toHaveLength(505);
    expect(mockDb.leads.every((l) => l.customerId === UUID_CUST_1)).toBe(true);
  });

  it('persists conversation internal notes and retries failed WhatsApp campaign recipients with tenant isolation', async () => {
    const app = createApp({
      env: testEnv,
      conversationsService: new ConversationsService(() => mockDb.prisma),
      campaignsService: new CampaignsService(() => mockDb.prisma),
    });

    const admin1Token = makeAdminToken(UUID_ADMIN_1, UUID_CUST_1, 'admin1@t1.com');
    const admin2Token = makeAdminToken(UUID_ADMIN_2, UUID_CUST_2, 'admin2@t2.com');

    // Conversation note persistence
    const noteRes = await request(app)
      .patch(`/api/v1/conversations/${UUID_CONV_1}`)
      .set('Authorization', `Bearer ${admin1Token}`)
      .send({ notes: 'Customer requested callback at 4 PM' });
    expect(noteRes.status).toBe(200);
    expect(mockDb.messages).toHaveLength(1);
    expect(mockDb.messages[0].isInternalNote).toBe(true);

    // Campaign retry-failed blocked across tenants (404)
    const crossRetry = await request(app)
      .post(`/api/v1/campaigns/${UUID_CAMP_1}/retry-failed`)
      .set('Authorization', `Bearer ${admin2Token}`)
      .send({});
    expect(crossRetry.status).toBe(404);

    // Campaign retry-failed resets Failed -> Pending for owner tenant
    const okRetry = await request(app)
      .post(`/api/v1/campaigns/${UUID_CAMP_1}/retry-failed`)
      .set('Authorization', `Bearer ${admin1Token}`)
      .send({});
    expect(okRetry.status).toBe(200);
    expect(okRetry.body.data.retriedCount).toBe(1);
    expect(mockDb.campaignRecipients[0].status).toBe('Pending');
  });
});

