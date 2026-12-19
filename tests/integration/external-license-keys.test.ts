import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { ExternalContactsService } from '../../src/modules/external-contacts/externalContacts.service';
import { hashApiKey, IngestService } from '../../src/modules/ingest/ingest.service';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  APP_PUBLIC_URL: 'https://crm.example.com',
});

const SUPER_ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';
const ADMIN_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ADMIN_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const AGENT_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function createMockPrisma() {
  const customers: Array<Record<string, unknown>> = [
    { id: CUST_A, companyName: 'Acme Corp', workspaceCode: 'ACME', status: 'Active', deletedAt: null },
    { id: CUST_B, companyName: 'Beta Clinic', workspaceCode: 'BETA', status: 'Active', deletedAt: null },
  ];
  const licenses: Array<Record<string, unknown>> = [];
  const apiKeys: Array<Record<string, unknown>> = [];
  const contacts: Array<Record<string, unknown>> = [];
  const memberships: Array<Record<string, unknown>> = [];
  const syncLogs: Array<Record<string, unknown>> = [];

  const mockPrisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(mockPrisma),
    customer: {
      findFirst: async ({ where }: { where: { id?: string; deletedAt?: null } }) =>
        customers.find((c) => c.id === where.id && c.deletedAt === null) ?? null,
    },
    integrationLicense: {
      findMany: async ({ where }: { where?: { customerId?: string; status?: string } }) =>
        licenses
          .filter(
            (l) =>
              (!where?.customerId || l.customerId === where.customerId) &&
              (!where?.status || l.status === where.status)
          )
          .map((l) => ({
            ...l,
            customer: customers.find((c) => c.id === l.customerId) ?? null,
          })),
      findUnique: async ({ where }: { where: { customerId: string } }) => {
        const lic = licenses.find((l) => l.customerId === where.customerId);
        if (!lic) return null;
        return {
          ...lic,
          customer: customers.find((c) => c.id === lic.customerId) ?? null,
        };
      },
      upsert: async ({
        where,
        update,
        create,
      }: {
        where: { customerId: string };
        update: Record<string, unknown>;
        create: Record<string, unknown>;
      }) => {
        const existing = licenses.find((l) => l.customerId === where.customerId);
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() });
          return {
            ...existing,
            customer: customers.find((c) => c.id === existing.customerId) ?? null,
          };
        }
        const created = {
          id: crypto.randomUUID(),
          activatedAt: null,
          deactivatedAt: null,
          revokedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...create,
        };
        licenses.push(created);
        return {
          ...created,
          customer: customers.find((c) => c.id === created.customerId) ?? null,
        };
      },
      update: async ({ where, data }: { where: { customerId: string }; data: Record<string, unknown> }) => {
        const existing = licenses.find((l) => l.customerId === where.customerId);
        if (!existing) throw new Error('License not found');
        Object.assign(existing, data, { updatedAt: new Date() });
        return {
          ...existing,
          customer: customers.find((c) => c.id === existing.customerId) ?? null,
        };
      },
    },
    workspaceApiKey: {
      findMany: async ({
        where,
        select,
      }: {
        where: { customerId: string };
        select?: Record<string, boolean>;
      }) =>
        apiKeys
          .filter((k) => k.customerId === where.customerId)
          .map((k) => {
            if (!select) return k;
            const out: Record<string, unknown> = {};
            for (const [field, enabled] of Object.entries(select)) {
              if (enabled) out[field] = k[field];
            }
            return out;
          }),
      findFirst: async ({ where }: { where: { id: string; customerId: string } }) =>
        apiKeys.find((k) => k.id === where.id && k.customerId === where.customerId) ?? null,
      findUnique: async ({ where }: { where: { keyHash: string } }) =>
        apiKeys.find((k) => k.keyHash === where.keyHash) ?? null,
      count: async ({ where }: { where: { customerId: string; revokedAt?: null } }) =>
        apiKeys.filter(
          (k) => k.customerId === where.customerId && (where.revokedAt === null ? !k.revokedAt : true)
        ).length,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: crypto.randomUUID(),
          lastUsedAt: null,
          revokedAt: null,
          createdAt: new Date(),
          ...data,
        };
        apiKeys.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const existing = apiKeys.find((k) => k.id === where.id);
        if (!existing) throw new Error('API key not found');
        Object.assign(existing, data);
        return existing;
      },
    },
    contact: {
      findFirst: async ({ where }: { where: { customerId?: string; phone?: string; deletedAt?: null } }) =>
        contacts.find(
          (c) => c.customerId === where.customerId && c.phone === where.phone && c.deletedAt === null
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: crypto.randomUUID(),
          consentStatus: 'Consent_Pending',
          deletedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        contacts.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const existing = contacts.find((c) => c.id === where.id);
        if (!existing) throw new Error('Contact not found');
        Object.assign(existing, data, { updatedAt: new Date() });
        return existing;
      },
    },
    externalSyncLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        syncLogs.push(created);
        return created;
      },
    },
    contactMembership: {
      findMany: async ({
        where,
        skip = 0,
        take = 20,
      }: {
        where: {
          customerId: string;
          status?: string;
          contactId?: string;
          OR?: Array<Record<string, unknown>>;
        };
        skip?: number;
        take?: number;
      }) => {
        const filtered = memberships
          .filter((m) => {
            if (m.customerId !== where.customerId) return false;
            if (where.status && m.status !== where.status) return false;
            if (where.contactId && m.contactId !== where.contactId) return false;
            if (where.OR && where.OR.length > 0) {
              const contact = contacts.find((c) => c.id === m.contactId) as Record<string, unknown> | undefined;
              const matchesOr = where.OR.some((clause) => {
                if (clause.planName && typeof (clause.planName as { contains?: string }).contains === 'string') {
                  return String(m.planName || '').toLowerCase().includes((clause.planName as { contains: string }).contains.toLowerCase());
                }
                if (clause.externalId && typeof (clause.externalId as { contains?: string }).contains === 'string') {
                  return String(m.externalId || '').toLowerCase().includes((clause.externalId as { contains: string }).contains.toLowerCase());
                }
                const contactClause = clause.contact as { name?: { contains?: string }; phone?: { contains?: string } } | undefined;
                if (contactClause?.name?.contains && contact) {
                  return String(contact.name || '').toLowerCase().includes(contactClause.name.contains.toLowerCase());
                }
                if (contactClause?.phone?.contains && contact) {
                  return String(contact.phone || '').toLowerCase().includes(contactClause.phone.contains.toLowerCase());
                }
                return false;
              });
              if (!matchesOr) return false;
            }
            return true;
          })
          .map((m) => ({
            ...m,
            contact: contacts.find((c) => c.id === m.contactId) ?? null,
          }));
        return filtered.slice(skip, skip + take);
      },
      count: async ({
        where,
      }: {
        where: {
          customerId: string;
          status?: string;
          contactId?: string;
          OR?: Array<Record<string, unknown>>;
        };
      }) => {
        return memberships.filter((m) => {
          if (m.customerId !== where.customerId) return false;
          if (where.status && m.status !== where.status) return false;
          if (where.contactId && m.contactId !== where.contactId) return false;
          if (where.OR && where.OR.length > 0) {
            const contact = contacts.find((c) => c.id === m.contactId) as Record<string, unknown> | undefined;
            return where.OR.some((clause) => {
              if (clause.planName && typeof (clause.planName as { contains?: string }).contains === 'string') {
                return String(m.planName || '').toLowerCase().includes((clause.planName as { contains: string }).contains.toLowerCase());
              }
              if (clause.externalId && typeof (clause.externalId as { contains?: string }).contains === 'string') {
                return String(m.externalId || '').toLowerCase().includes((clause.externalId as { contains: string }).contains.toLowerCase());
              }
              const contactClause = clause.contact as { name?: { contains?: string }; phone?: { contains?: string } } | undefined;
              if (contactClause?.name?.contains && contact) {
                return String(contact.name || '').toLowerCase().includes(contactClause.name.contains.toLowerCase());
              }
              if (contactClause?.phone?.contains && contact) {
                return String(contact.phone || '').toLowerCase().includes(contactClause.phone.contains.toLowerCase());
              }
              return false;
            });
          }
          return true;
        }).length;
      },
    },
  };

  return {
    prisma: mockPrisma as unknown as PrismaClient,
    state: { customers, licenses, apiKeys, contacts, memberships, syncLogs },
  };
}

function makeToken(userId: string, customerId: string | null, role: string, dashboardTier: string) {
  return signAccessToken(
    {
      sub: userId,
      customerId,
      role: role as never,
      dashboardTier: dashboardTier as never,
      email: `${userId}@test.local`,
    },
    testEnv
  );
}

describe('Phase 1 — External Software Integration: License & API Key Management', () => {
  let mockDb: ReturnType<typeof createMockPrisma>;

  function buildApp() {
    const getPrisma = () => mockDb.prisma;
    return createApp({
      env: testEnv,
      integrationsService: new IntegrationsService(getPrisma, testEnv),
      ingestService: new IngestService(getPrisma, testEnv),
      externalContactsService: new ExternalContactsService(getPrisma),
    });
  }

  beforeEach(() => {
    mockDb = createMockPrisma();
  });

  it('allows Super Admin to assign/view/activate/deactivate/revoke licenses and blocks unauthorized users', async () => {
    const app = buildApp();
    const superToken = makeToken(SUPER_ADMIN_ID, null, ACTIVE_ROLES.SUPER_ADMIN, DASHBOARD_TIERS.SUPER_ADMIN);
    const adminAToken = makeToken(ADMIN_A, CUST_A, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);
    const agentAToken = makeToken(AGENT_A, CUST_A, ACTIVE_ROLES.AGENT, DASHBOARD_TIERS.AGENT);

    // Unauthorized users cannot assign licenses
    const unauthAssign = await request(app)
      .post('/api/v1/external-integrations/licenses')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ customerId: CUST_A, softwareName: 'Clinic ERP' });
    expect(unauthAssign.status).toBe(403);

    const agentAssign = await request(app)
      .post('/api/v1/external-integrations/licenses')
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ customerId: CUST_A, softwareName: 'Clinic ERP' });
    expect(agentAssign.status).toBe(403);

    // Super Admin assigns active license to Acme Corp
    const assignRes = await request(app)
      .post('/api/v1/external-integrations/licenses')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ customerId: CUST_A, softwareName: 'Clinic ERP', status: 'Active' });
    expect(assignRes.status).toBe(201);
    expect(assignRes.body.data.status).toBe('Active');
    expect(assignRes.body.data.activatedAt).toBeTruthy();

    // Super Admin updates software name while Active
    const updateNameRes = await request(app)
      .post('/api/v1/external-integrations/licenses')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ customerId: CUST_A, softwareName: 'Dental ERP v2', status: 'Active' });
    expect(updateNameRes.status).toBe(201);
    expect(updateNameRes.body.data.softwareName).toBe('Dental ERP v2');

    // Super Admin lists & checks license
    const listRes = await request(app)
      .get('/api/v1/external-integrations/licenses')
      .set('Authorization', `Bearer ${superToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data).toHaveLength(1);

    // Deactivate -> Reactivate -> Revoke
    const deactRes = await request(app)
      .patch(`/api/v1/external-integrations/licenses/${CUST_A}/deactivate`)
      .set('Authorization', `Bearer ${superToken}`);
    expect(deactRes.status).toBe(200);
    expect(deactRes.body.data.status).toBe('Inactive');

    const actRes = await request(app)
      .patch(`/api/v1/external-integrations/licenses/${CUST_A}/activate`)
      .set('Authorization', `Bearer ${superToken}`);
    expect(actRes.status).toBe(200);
    expect(actRes.body.data.status).toBe('Active');

    const revRes = await request(app)
      .patch(`/api/v1/external-integrations/licenses/${CUST_A}/revoke`)
      .set('Authorization', `Bearer ${superToken}`);
    expect(revRes.status).toBe(200);
    expect(revRes.body.data.status).toBe('Revoked');
    expect(revRes.body.data.revokedAt).toBeTruthy();

    // Revoked license cannot be silently reactivated through ordinary edit
    const silentEditRes = await request(app)
      .post('/api/v1/external-integrations/licenses')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ customerId: CUST_A, softwareName: 'Clinic ERP', status: 'Active' });
    expect(silentEditRes.status).toBe(400);
  });

  it('supports Workspace Admin API key generation, hashing, listing, revocation, regeneration, and enforces license & tenant isolation', async () => {
    const app = buildApp();
    const superToken = makeToken(SUPER_ADMIN_ID, null, ACTIVE_ROLES.SUPER_ADMIN, DASHBOARD_TIERS.SUPER_ADMIN);
    const adminAToken = makeToken(ADMIN_A, CUST_A, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);
    const adminBToken = makeToken(ADMIN_B, CUST_B, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);

    // Without a license, Workspace A cannot generate an API key
    const noLicKeyRes = await request(app)
      .post('/api/v1/external-integrations/api-keys')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ name: 'Clinic Key' });
    expect(noLicKeyRes.status).toBe(403);

    // Super Admin assigns Active license to Workspace A only
    await request(app)
      .post('/api/v1/external-integrations/licenses')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ customerId: CUST_A, softwareName: 'Clinic ERP', status: 'Active' });

    // Workspace A generates API key -> plaintext returned once, hash stored
    const createKeyRes = await request(app)
      .post('/api/v1/external-integrations/api-keys')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ name: 'Clinic Key' });
    expect(createKeyRes.status).toBe(201);
    const rawKeyA = createKeyRes.body.data.apiKey as string;
    const keyAId = createKeyRes.body.data.id as string;
    expect(rawKeyA).toMatch(/^wcrm_live_/);
    expect(mockDb.state.apiKeys[0].keyHash).toBe(hashApiKey(rawKeyA));
    expect(mockDb.state.apiKeys[0].keyHash).not.toBe(rawKeyA);

    // Listing keys never exposes plaintext or keyHash
    const listKeysRes = await request(app)
      .get('/api/v1/external-integrations/api-keys')
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(listKeysRes.status).toBe(200);
    expect(listKeysRes.body.data.keys[0].status).toBe('active');
    expect(JSON.stringify(listKeysRes.body)).not.toContain(rawKeyA);
    expect(JSON.stringify(listKeysRes.body)).not.toContain(String(mockDb.state.apiKeys[0].keyHash));

    // Workspace B cannot revoke Workspace A's key
    const crossRevokeRes = await request(app)
      .delete(`/api/v1/external-integrations/api-keys/${keyAId}`)
      .set('Authorization', `Bearer ${adminBToken}`);
    expect(crossRevokeRes.status).toBe(404);

    // External contacts push works with valid key + active license, ignores spoofed ?customerId=, and keeps Consent_Pending
    const pushRes = await request(app)
      .post(`/api/v1/external/contacts?customerId=${CUST_B}`)
      .set('X-API-Key', rawKeyA)
      .send({
        contacts: [{ name: 'Rahul Sharma', phone: '+919876543210' }],
      });
    expect(pushRes.status).toBe(201);
    expect(pushRes.body.data.created).toBe(1);
    expect(mockDb.state.contacts[0].customerId).toBe(CUST_A);
    expect(mockDb.state.contacts[0].consentStatus).toBe('Consent_Pending');

    // Invalid API key rejected
    const badKeyRes = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', 'wcrm_live_invalid_key_12345')
      .send({ contacts: [{ name: 'Test', phone: '+919876543211' }] });
    expect(badKeyRes.status).toBe(401);

    // Revoking key blocks external push
    const revokeRes = await request(app)
      .delete(`/api/v1/external-integrations/api-keys/${keyAId}`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body.data.status).toBe('revoked');

    const revokedPushRes = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', rawKeyA)
      .send({ contacts: [{ name: 'Test', phone: '+919876543212' }] });
    expect(revokedPushRes.status).toBe(401);

    // Regenerating key issues a new working key
    const regenRes = await request(app)
      .post(`/api/v1/external-integrations/api-keys/${keyAId}/regenerate`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(regenRes.status).toBe(201);
    const rawKeyA2 = regenRes.body.data.apiKey as string;
    expect(rawKeyA2).not.toBe(rawKeyA);

    const pushWithRegen = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', rawKeyA2)
      .send({ contacts: [{ name: 'Amit Verma', phone: '+919812345678' }] });
    expect(pushWithRegen.status).toBe(201);

    // Deactivating or revoking license blocks external push & API key generation
    await request(app)
      .patch(`/api/v1/external-integrations/licenses/${CUST_A}/deactivate`)
      .set('Authorization', `Bearer ${superToken}`);
    const inactiveLicPush = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', rawKeyA2)
      .send({ contacts: [{ name: 'Blocked', phone: '+919812345679' }] });
    expect(inactiveLicPush.status).toBe(403);

    const inactiveKeyGen = await request(app)
      .post('/api/v1/external-integrations/api-keys')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ name: 'Should Fail' });
    expect(inactiveKeyGen.status).toBe(403);

    await request(app)
      .patch(`/api/v1/external-integrations/licenses/${CUST_A}/revoke`)
      .set('Authorization', `Bearer ${superToken}`);
    const revokedLicPush = await request(app)
      .post('/api/v1/external/contacts')
      .set('X-API-Key', rawKeyA2)
      .send({ contacts: [{ name: 'Revoked', phone: '+919812345680' }] });
    expect(revokedLicPush.status).toBe(403);
  });

  it('lists workspace memberships with RBAC, tenant isolation, search, status filter, and pagination', async () => {
    const app = buildApp();
    const adminAToken = makeToken(ADMIN_A, CUST_A, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);
    const adminBToken = makeToken(ADMIN_B, CUST_B, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);
    const agentAToken = makeToken(AGENT_A, CUST_A, ACTIVE_ROLES.AGENT, DASHBOARD_TIERS.AGENT);

    // RBAC: Agent cannot access memberships endpoint
    const agentRes = await request(app)
      .get('/api/v1/external-integrations/memberships')
      .set('Authorization', `Bearer ${agentAToken}`);
    expect(agentRes.status).toBe(403);

    // Empty result when workspace has no memberships
    const emptyRes = await request(app)
      .get('/api/v1/external-integrations/memberships')
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body.data).toEqual([]);
    expect(emptyRes.body.meta.total).toBe(0);

    // Seed contacts + memberships across Workspace A and Workspace B
    const cA1 = '33333333-3333-4333-8333-333333333331';
    const cB1 = '44444444-4444-4444-8444-444444444441';
    mockDb.state.contacts.push(
      { id: cA1, customerId: CUST_A, name: 'Rahul Sharma', phone: '+919876543210', email: null, externalId: 'PAT-1' },
      { id: cB1, customerId: CUST_B, name: 'Beta Patient', phone: '+919811111111', email: null, externalId: 'PAT-B1' }
    );
    mockDb.state.memberships.push(
      { id: 'mem-1', customerId: CUST_A, contactId: cA1, externalId: 'MEM-101', planName: 'Gold Care', status: 'ACTIVE', startDate: null, expiryDate: null, updatedAt: new Date() },
      { id: 'mem-2', customerId: CUST_A, contactId: cA1, externalId: 'MEM-102', planName: 'Silver Care', status: 'EXPIRED', startDate: null, expiryDate: null, updatedAt: new Date() },
      { id: 'mem-3', customerId: CUST_B, contactId: cB1, externalId: 'MEM-B01', planName: 'Beta Plan', status: 'ACTIVE', startDate: null, expiryDate: null, updatedAt: new Date() }
    );

    // Tenant isolation: enforceTenantScope rejects cross-tenant ?customerId=CUST_B with 403
    const crossTenantRes = await request(app)
      .get(`/api/v1/external-integrations/memberships?customerId=${CUST_B}&page=1&limit=1`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(crossTenantRes.status).toBe(403);

    // Workspace A sees only its 2 memberships with pagination
    const listARes = await request(app)
      .get('/api/v1/external-integrations/memberships?page=1&limit=1')
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(listARes.status).toBe(200);
    expect(listARes.body.data).toHaveLength(1);
    expect(listARes.body.meta.total).toBe(2);
    expect(listARes.body.meta.totalPages).toBe(2);
    expect(listARes.body.data[0].customerId).toBe(CUST_A);

    // Search + status filter
    const filteredRes = await request(app)
      .get('/api/v1/external-integrations/memberships?search=Gold&status=ACTIVE')
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(filteredRes.status).toBe(200);
    expect(filteredRes.body.data).toHaveLength(1);
    expect(filteredRes.body.data[0].planName).toBe('Gold Care');
    expect(filteredRes.body.data[0].contact.name).toBe('Rahul Sharma');

    // Workspace B sees only its 1 membership
    const listBRes = await request(app)
      .get('/api/v1/external-integrations/memberships')
      .set('Authorization', `Bearer ${adminBToken}`);
    expect(listBRes.status).toBe(200);
    expect(listBRes.body.data).toHaveLength(1);
    expect(listBRes.body.data[0].externalId).toBe('MEM-B01');
  });
});
