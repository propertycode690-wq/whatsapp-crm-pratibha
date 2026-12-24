import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { hashPassword } from '../../src/common/utils/password';
import { parseEnv } from '../../src/config/env';
import { createAuthenticateApiKey } from '../../src/middleware/authenticateApiKey';
import { resetInMemoryRateLimiters } from '../../src/middleware/rateLimit';
import { AuthService } from '../../src/modules/auth/auth.service';
import { CustomersService } from '../../src/modules/customers/customers.service';
import { SubscriptionService } from '../../src/modules/subscriptions/subscription.service';
import {
  addMonthsUtc,
  buildSubscriptionFields,
  isSubscriptionExpired,
} from '../../src/modules/subscriptions/subscription.utils';
import { hashApiKey } from '../../src/modules/ingest/ingest.service';
import { hashToken, signRefreshToken } from '../../src/common/utils/jwt';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});

const CUST_EXPIRED = '11111111-1111-4111-8111-111111111111';
const CUST_ACTIVE = '22222222-2222-4222-8222-222222222222';
const CUST_LEGACY = '33333333-3333-4333-8333-333333333333';
const SA_ID = '00000000-0000-4000-8000-000000000001';
const ADMIN_EXP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AGENT_EXP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ADMIN_ACT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ADMIN_LEG = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const NOW = new Date('2026-12-24T10:00:00.000Z');
const PAST = new Date('2026-12-01T00:00:00.000Z');
const FUTURE = new Date('2027-03-24T00:00:00.000Z');

type Row = Record<string, any>;

function createMock() {
  const customers: Row[] = [
    { id: CUST_EXPIRED, companyName: 'Expired Co', status: 'Active', deletedAt: null, subscriptionExpiresAt: PAST, subscriptionStatus: 'Active', subscriptionStartDate: new Date('2026-09-01T00:00:00Z'), subscriptionDurationMonths: 3, contractAmount: null, subscriptionReminderSentAt: null, subscriptionExpiredNotifiedAt: null },
    { id: CUST_ACTIVE, companyName: 'Active Co', status: 'Active', deletedAt: null, subscriptionExpiresAt: FUTURE, subscriptionStatus: 'Active', subscriptionStartDate: new Date('2026-12-24T00:00:00Z'), subscriptionDurationMonths: 3, contractAmount: null, subscriptionReminderSentAt: null, subscriptionExpiredNotifiedAt: null },
    { id: CUST_LEGACY, companyName: 'Legacy Co', status: 'Active', deletedAt: null, subscriptionExpiresAt: null, subscriptionStatus: null, subscriptionStartDate: null, subscriptionDurationMonths: null, contractAmount: null, subscriptionReminderSentAt: null, subscriptionExpiredNotifiedAt: null },
  ];
  const notifications: Row[] = [];
  const auditLogs: Row[] = [];
  const refreshTokens: Row[] = [];
  const users: Row[] = [];

  const match = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'OR') return (v as Row[]).some((w) => match(row, w));
      if (k === 'user') return users.some((u) => u.id === row.userId && match(u, v));
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        const x = row[k];
        if ('not' in v && v.not === null && x === null) return false;
        if ('lte' in v && !(x && x.getTime() <= v.lte.getTime())) return false;
        if ('gt' in v && !(x && x.getTime() > v.gt.getTime())) return false;
        return true;
      }
      return row[k] === v;
    });

  const customer = {
    findUnique: async ({ where }: any) => customers.find((c) => c.id === where.id) ?? null,
    findFirst: async ({ where }: any) => customers.find((c) => match(c, where)) ?? null,
    findMany: async ({ where }: any) => customers.filter((c) => match(c, where)),
    update: async ({ where, data }: any) => {
      const c = customers.find((x) => x.id === where.id)!;
      Object.assign(c, data);
      return c;
    },
    updateMany: async ({ where, data }: any) => {
      const hit = customers.filter((c) => match(c, where));
      hit.forEach((c) => Object.assign(c, data));
      return { count: hit.length };
    },
    create: async ({ data }: any) => {
      const row = { id: '99999999-9999-4999-8999-999999999999', status: 'Active', deletedAt: null, ...data };
      customers.push(row);
      return row;
    },
  };

  const prisma: any = {
    customer,
    notification: { create: async ({ data }: any) => (notifications.push(data), data) },
    auditLog: {
      create: async ({ data }: any) => (auditLogs.push({ ...data, createdAt: new Date() }), data),
      findMany: async ({ where }: any) => auditLogs.filter((a) => a.customerId === where.customerId && where.action.in.includes(a.action)),
    },
    refreshToken: {
      findUnique: async ({ where }: any) => {
        const t = refreshTokens.find((r) => r.tokenHash === where.tokenHash);
        if (!t) return null;
        const u = users.find((x) => x.id === t.userId)!;
        return { ...t, user: { ...u, customer: customers.find((c) => c.id === u.customerId) ?? null } };
      },
      updateMany: async ({ where, data }: any) => {
        const hit = refreshTokens.filter((r) => match(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      },
      update: async ({ where, data }: any) => Object.assign(refreshTokens.find((r) => r.id === where.id)!, data),
      create: async ({ data }: any) => (refreshTokens.push({ id: `rt${refreshTokens.length}`, revokedAt: null, ...data }), data),
    },
    user: {
      findUnique: async ({ where }: any) => {
        const u = users.find((x) => x.email === where.email || x.id === where.id);
        return u ? { ...u, customer: customers.find((c) => c.id === u.customerId) ?? null } : null;
      },
      update: async ({ data }: any) => data,
    },
    $transaction: async (arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg)),
  };
  return { prisma: prisma as PrismaClient, customers, notifications, auditLogs, refreshTokens, users };
}

function token(sub: string, customerId: string | null, role: string, tier: string) {
  return signAccessToken(
    { sub, customerId, role: role as never, dashboardTier: tier as never, email: `${sub}@t.test` },
    testEnv
  );
}

const adminExpToken = () => token(ADMIN_EXP, CUST_EXPIRED, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);
const agentExpToken = () => token(AGENT_EXP, CUST_EXPIRED, ACTIVE_ROLES.AGENT, DASHBOARD_TIERS.AGENT);
const adminActToken = () => token(ADMIN_ACT, CUST_ACTIVE, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);
const adminLegToken = () => token(ADMIN_LEG, CUST_LEGACY, ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN);
const saToken = () => token(SA_ID, null, ACTIVE_ROLES.SUPER_ADMIN, DASHBOARD_TIERS.SUPER_ADMIN);

describe('subscription date logic', () => {
  it('calculates a 3-month expiry in UTC (24 Dec 2026 -> 24 Mar 2027)', () => {
    const f = buildSubscriptionFields(new Date('2026-12-24T00:00:00Z'), 3, NOW);
    expect(f.subscriptionExpiresAt.toISOString()).toBe('2027-03-24T00:00:00.000Z');
    expect(f.subscriptionStatus).toBe('Active');
  });
  it('clamps end-of-month and crosses year boundaries', () => {
    expect(addMonthsUtc(new Date('2027-01-31T00:00:00Z'), 1).toISOString()).toBe('2027-02-28T00:00:00.000Z');
    expect(addMonthsUtc(new Date('2026-11-15T00:00:00Z'), 14).toISOString()).toBe('2028-01-15T00:00:00.000Z');
  });
  it('is not expired before expiry, expired at/after, and null never expires', () => {
    expect(isSubscriptionExpired(FUTURE, NOW)).toBe(false);
    expect(isSubscriptionExpired(NOW, NOW)).toBe(true);
    expect(isSubscriptionExpired(PAST, NOW)).toBe(true);
    expect(isSubscriptionExpired(null, NOW)).toBe(false);
  });
});

describe('customer creation with subscription', () => {
  it('stores backend-calculated expiry and contract amount, ignoring any client expiry', async () => {
    const m = createMock();
    const svc = new CustomersService(() => m.prisma);
    const created = await svc.create(
      {
        companyName: 'Aapnew Technology', contactPerson: 'Owner', email: 'o@aapnew.test', phone: '+911234567890',
        planTier: 'Starter', activeSeats: 1, monthlyQuota: 1000,
        subscriptionStartDate: '2026-12-24', subscriptionDurationMonths: 3, contractAmount: 50000,
      } as never,
      { userId: SA_ID }
    );
    expect(created.subscriptionExpiresAt?.toISOString()).toBe('2027-03-24T00:00:00.000Z');
    expect(Number(created.contractAmount)).toBe(50000);
  });
  it('rejects client-supplied expiry fields (strict schema) and creates legacy customers without them', async () => {
    const { createCustomerDtoSchema } = await import('../../src/modules/customers/customers.dto');
    const base = { companyName: 'Co Name', contactPerson: 'Person', email: 'a@b.co', phone: '+911234567890' };
    expect(() => createCustomerDtoSchema.parse({ ...base, subscriptionExpiresAt: '2030-01-01' })).toThrow();
    expect(() => createCustomerDtoSchema.parse(base)).not.toThrow();
  });
});

describe('API guard (JWT sessions)', () => {
  let app: ReturnType<typeof createApp>;
  let m: ReturnType<typeof createMock>;
  beforeEach(() => {
    resetInMemoryRateLimiters();
    m = createMock();
    const customersService = {
      getById: async (id: string) => ({ id }),
      list: async () => ({ items: [], meta: { page: 1, limit: 20, total: 0, totalPages: 1 } }),
      renewSubscription: (id: string, dto: never, actor: never) =>
        new CustomersService(() => m.prisma).renewSubscription(id, dto, actor),
    } as unknown as CustomersService;
    app = createApp({
      env: testEnv,
      customersService,
      subscriptionService: new SubscriptionService(() => m.prisma),
    });
  });

  it('blocks Customer Admin and Agent of an expired workspace with SUBSCRIPTION_EXPIRED', async () => {
    for (const t of [adminExpToken(), agentExpToken()]) {
      const res = await request(app).get('/api/v1/customers/current').set('Authorization', `Bearer ${t}`);
      expect(res.status).toBe(403);
      expect(res.body.error?.code ?? res.body.code).toBe('SUBSCRIPTION_EXPIRED');
    }
  });
  it('blocks any protected API (existing JWT cannot bypass expiry)', async () => {
    const res = await request(app).get('/api/v1/leads').set('Authorization', `Bearer ${agentExpToken()}`);
    expect(res.status).toBe(403);
  });
  it('does not block active, other, or legacy (no-subscription) workspaces', async () => {
    for (const t of [adminActToken(), adminLegToken()]) {
      const res = await request(app).get('/api/v1/customers/current').set('Authorization', `Bearer ${t}`);
      expect(res.status).toBe(200);
    }
  });
  it('keeps Super Admin access and allows renewal, which restores all users', async () => {
    const list = await request(app).get('/api/v1/customers').set('Authorization', `Bearer ${saToken()}`);
    expect(list.status).toBe(200);

    const renew = await request(app)
      .post(`/api/v1/customers/${CUST_EXPIRED}/subscription/renew`)
      .set('Authorization', `Bearer ${saToken()}`)
      .send({ extendMonths: 3, contractAmount: 60000 });
    expect(renew.status).toBe(200);
    const row = m.customers.find((c) => c.id === CUST_EXPIRED)!;
    expect(row.subscriptionStatus).toBe('Active');
    expect(row.subscriptionExpiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(m.auditLogs.some((a) => a.action === 'CUSTOMER_SUBSCRIPTION_RENEW')).toBe(true);

    const adminRes = await request(app).get('/api/v1/customers/current').set('Authorization', `Bearer ${adminExpToken()}`);
    expect(adminRes.status).toBe(200);
    // Agents are not allowed on this admin-only route, but the failure is no longer an expiry block.
    const agentRes = await request(app).get('/api/v1/customers/current').set('Authorization', `Bearer ${agentExpToken()}`);
    expect(agentRes.body.error?.code ?? agentRes.body.code).not.toBe('SUBSCRIPTION_EXPIRED');
  });
  it('forbids non-super-admin from renewing', async () => {
    const res = await request(app)
      .post(`/api/v1/customers/${CUST_ACTIVE}/subscription/renew`)
      .set('Authorization', `Bearer ${adminActToken()}`)
      .send({ extendMonths: 1 });
    expect(res.status).toBe(403);
  });
});

describe('login and refresh', () => {
  it('blocks login and refresh for expired workspaces; allows after renewal', async () => {
    const m = createMock();
    const passwordHash = await hashPassword('Passw0rd!Passw0rd');
    const role = { code: 'CUSTOMER_ADMIN', dashboardTier: 'CUSTOMER_ADMIN' };
    m.users.push(
      { id: ADMIN_EXP, customerId: CUST_EXPIRED, name: 'A', email: 'a@exp.test', passwordHash, status: 'Active', deletedAt: null, role, country: null, presenceStatus: null, lastLoginAt: null },
      { id: ADMIN_ACT, customerId: CUST_ACTIVE, name: 'B', email: 'b@act.test', passwordHash, status: 'Active', deletedAt: null, role, country: null, presenceStatus: null, lastLoginAt: null }
    );
    const auth = new AuthService(() => m.prisma, testEnv);

    await expect(auth.login({ email: 'a@exp.test', password: 'Passw0rd!Passw0rd' })).rejects.toMatchObject({ code: 'SUBSCRIPTION_EXPIRED' });
    const ok = await auth.login({ email: 'b@act.test', password: 'Passw0rd!Passw0rd' });
    expect(ok.accessToken).toBeTruthy();

    // refresh token issued while the workspace was valid, then workspace expires
    const familyId = 'fam-1';
    const rt = signRefreshToken({ sub: ADMIN_EXP, familyId, jti: 'j1' }, testEnv);
    m.refreshTokens.push({ id: 'rt-x', userId: ADMIN_EXP, tokenHash: hashToken(rt), familyId, revokedAt: null, expiresAt: new Date(Date.now() + 86_400_000) });
    await expect(auth.refresh(rt)).rejects.toMatchObject({ code: 'SUBSCRIPTION_EXPIRED' });

    // renewal restores both
    await new SubscriptionService(() => m.prisma).renew(CUST_EXPIRED, { extendMonths: 1 }, { userId: SA_ID });
    const again = await auth.login({ email: 'a@exp.test', password: 'Passw0rd!Passw0rd' });
    expect(again.user.email).toBe('a@exp.test');
    await expect(auth.refresh(rt)).resolves.toBeTruthy();
  });
});

describe('Workspace API key', () => {
  it('rejects API keys of an expired workspace and accepts active/legacy ones', async () => {
    const m = createMock() as ReturnType<typeof createMock> & { prisma: any };
    const keys = [
      { id: 'k1', customerId: CUST_EXPIRED, keyHash: hashApiKey('key-expired'), revokedAt: null, integrationId: null, keyPrefix: 'p' },
      { id: 'k2', customerId: CUST_ACTIVE, keyHash: hashApiKey('key-active'), revokedAt: null, integrationId: null, keyPrefix: 'p' },
    ];
    m.prisma.workspaceApiKey = {
      findUnique: async ({ where }: any) => keys.find((k) => k.keyHash === where.keyHash) ?? null,
      update: async () => ({}),
    };
    m.prisma.integrationLicense = { findUnique: async () => ({ id: 'l', status: 'Active' }) };
    const mw = createAuthenticateApiKey(() => m.prisma);
    const run = async (key: string) => {
      let err: any;
      await mw({ get: (h: string) => (h === 'x-api-key' ? key : undefined) } as never, {} as never, (e?: unknown) => { err = e; });
      return err;
    };
    expect((await run('key-expired'))?.code).toBe('SUBSCRIPTION_EXPIRED');
    expect(await run('key-active')).toBeUndefined();
  });
});

describe('expiry sweep and notifications', () => {
  it('marks expired, revokes sessions, notifies Super Admin once, and never touches other workspaces', async () => {
    const m = createMock();
    m.users.push({ id: ADMIN_EXP, customerId: CUST_EXPIRED }, { id: ADMIN_ACT, customerId: CUST_ACTIVE });
    m.refreshTokens.push(
      { id: 'r1', userId: ADMIN_EXP, revokedAt: null },
      { id: 'r2', userId: ADMIN_ACT, revokedAt: null }
    );
    const svc = new SubscriptionService(() => m.prisma);

    const first = await svc.runExpirySweep(NOW);
    expect(first.expired).toBe(1);
    expect(m.customers.find((c) => c.id === CUST_EXPIRED)!.subscriptionStatus).toBe('Expired');
    expect(m.customers.find((c) => c.id === CUST_ACTIVE)!.subscriptionStatus).toBe('Active');
    expect(m.refreshTokens.find((r) => r.id === 'r1')!.revokedAt).not.toBeNull();
    expect(m.refreshTokens.find((r) => r.id === 'r2')!.revokedAt).toBeNull();
    const n = m.notifications.filter((x) => x.type === 'SUBSCRIPTION_EXPIRED');
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ customerId: null, targetRole: 'SUPER_ADMIN' });

    await svc.runExpirySweep(NOW);
    await svc.runExpirySweep(NOW);
    expect(m.notifications.filter((x) => x.type === 'SUBSCRIPTION_EXPIRED')).toHaveLength(1);
  });

  it('sends one expiring-soon reminder within 7 days, deduplicated, and re-arms after renewal', async () => {
    const m = createMock();
    m.customers.find((c) => c.id === CUST_ACTIVE)!.subscriptionExpiresAt = new Date('2026-12-28T00:00:00Z');
    const svc = new SubscriptionService(() => m.prisma);
    await svc.runExpirySweep(NOW);
    await svc.runExpirySweep(NOW);
    expect(m.notifications.filter((x) => x.type === 'SUBSCRIPTION_EXPIRING')).toHaveLength(1);

    await svc.renew(CUST_ACTIVE, { extendMonths: 1 }, { userId: SA_ID }, NOW);
    expect(m.customers.find((c) => c.id === CUST_ACTIVE)!.subscriptionReminderSentAt).toBeNull();
  });

  it('does nothing for legacy workspaces without subscription fields', async () => {
    const m = createMock();
    const svc = new SubscriptionService(() => m.prisma);
    await svc.runExpirySweep(NOW);
    expect(m.customers.find((c) => c.id === CUST_LEGACY)!.subscriptionStatus).toBeNull();
    expect(m.notifications.every((x) => !String(x.message).includes('Legacy Co'))).toBe(true);
  });

  it('renewal of an active subscription extends from the current expiry', async () => {
    const m = createMock();
    const svc = new SubscriptionService(() => m.prisma);
    const out = await svc.renew(CUST_ACTIVE, { extendMonths: 3 }, { userId: SA_ID }, NOW);
    expect(out.subscriptionExpiresAt!.toISOString()).toBe('2027-06-24T00:00:00.000Z');
  });

  it('releases claim and retries both reminder and expiry notifications when notification.create fails', async () => {
    const m = createMock();
    m.customers.find((c) => c.id === CUST_ACTIVE)!.subscriptionExpiresAt = new Date('2026-12-28T00:00:00Z');

    let shouldFail = true;
    const origCreate = m.prisma.notification.create;
    m.prisma.notification.create = async (args: any) => {
      if (shouldFail) {
        throw new Error('Transient DB error');
      }
      return origCreate(args);
    };

    const svc = new SubscriptionService(() => m.prisma);

    // First sweep fails -> claims must be released (null) and counts stay 0
    const failedSweep = await svc.runExpirySweep(NOW);
    expect(failedSweep.expired).toBe(0);
    expect(failedSweep.reminders).toBe(0);
    expect(m.notifications).toHaveLength(0);
    expect(m.customers.find((c) => c.id === CUST_EXPIRED)!.subscriptionExpiredNotifiedAt).toBeNull();
    expect(m.customers.find((c) => c.id === CUST_ACTIVE)!.subscriptionReminderSentAt).toBeNull();

    // Retry sweep succeeds -> creates 1 expiry + 1 reminder notification
    shouldFail = false;
    const retrySweep = await svc.runExpirySweep(NOW);
    expect(retrySweep.expired).toBe(1);
    expect(retrySweep.reminders).toBe(1);
    expect(m.notifications.filter((x) => x.type === 'SUBSCRIPTION_EXPIRED')).toHaveLength(1);
    expect(m.notifications.filter((x) => x.type === 'SUBSCRIPTION_EXPIRING')).toHaveLength(1);

    // Subsequent sweep does not duplicate
    const thirdSweep = await svc.runExpirySweep(NOW);
    expect(thirdSweep.expired).toBe(0);
    expect(thirdSweep.reminders).toBe(0);
    expect(m.notifications).toHaveLength(2);
  });

  it('deduplicates notifications under concurrent scheduler executions', async () => {
    const m = createMock();
    m.customers.find((c) => c.id === CUST_ACTIVE)!.subscriptionExpiresAt = new Date('2026-12-28T00:00:00Z');
    const svc = new SubscriptionService(() => m.prisma);

    const results = await Promise.all([
      svc.runExpirySweep(NOW),
      svc.runExpirySweep(NOW),
      svc.runExpirySweep(NOW),
    ]);

    const totalExpired = results.reduce((sum, r) => sum + r.expired, 0);
    const totalReminders = results.reduce((sum, r) => sum + r.reminders, 0);
    expect(totalExpired).toBe(1);
    expect(totalReminders).toBe(1);
    expect(m.notifications.filter((x) => x.type === 'SUBSCRIPTION_EXPIRED')).toHaveLength(1);
    expect(m.notifications.filter((x) => x.type === 'SUBSCRIPTION_EXPIRING')).toHaveLength(1);
  });
});
