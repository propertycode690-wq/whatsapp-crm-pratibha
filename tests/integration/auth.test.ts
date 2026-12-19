import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { hashToken } from '../../src/common/utils/jwt';
import { hashPassword, verifyPassword } from '../../src/common/utils/password';
import { parseEnv } from '../../src/config/env';
import { AuthService, buildRefreshCookieOptions } from '../../src/modules/auth/auth.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  JWT_ACCESS_EXPIRES_IN: '15m',
  JWT_REFRESH_EXPIRES_IN: '7d',
  JWT_REFRESH_TTL_DAYS: '7',
});

interface MockUserRecord {
  id: string;
  customerId: string | null;
  name: string;
  email: string;
  passwordHash: string;
  status: string;
  country: string | null;
  presenceStatus: string | null;
  lastLoginAt: Date | null;
  deletedAt: Date | null;
  role: { code: string; dashboardTier: string };
  customer: {
    id: string;
    companyName: string;
    planTier: string;
    status: string;
    deletedAt: Date | null;
  } | null;
}

interface MockRefreshTokenRecord {
  id: string;
  userId: string;
  tokenHash: string;
  familyId: string;
  expiresAt: Date;
  revokedAt: Date | null;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: Date;
}

function createMockPrisma(initialUsers: MockUserRecord[]) {
  const users = new Map<string, MockUserRecord>(initialUsers.map((u) => [u.id, u]));
  const refreshTokens: MockRefreshTokenRecord[] = [];
  const auditLogs: Array<Record<string, unknown>> = [];

  const mockPrisma = {
    user: {
      findUnique: async ({ where }: { where: { id?: string; email?: string } }) => {
        if (where.id) return users.get(where.id) ?? null;
        if (where.email) {
          for (const u of users.values()) {
            if (u.email === where.email) return u;
          }
        }
        return null;
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<MockUserRecord> }) => {
        const existing = users.get(where.id);
        if (!existing) throw new Error('User not found');
        const updated = { ...existing, ...data };
        users.set(where.id, updated);
        return updated;
      },
    },
    refreshToken: {
      create: async ({ data }: { data: Omit<MockRefreshTokenRecord, 'id' | 'revokedAt' | 'createdAt'> }) => {
        const record: MockRefreshTokenRecord = {
          id: `rt-${refreshTokens.length + 1}`,
          revokedAt: null,
          createdAt: new Date(),
          ...data,
        };
        refreshTokens.push(record);
        return record;
      },
      findUnique: async ({ where }: { where: { tokenHash: string } }) => {
        const found = refreshTokens.find((t) => t.tokenHash === where.tokenHash);
        if (!found) return null;
        return {
          ...found,
          user: users.get(found.userId) ?? null,
        };
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<MockRefreshTokenRecord> }) => {
        const found = refreshTokens.find((t) => t.id === where.id);
        if (!found) throw new Error('RefreshToken not found');
        Object.assign(found, data);
        return found;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { familyId?: string; userId?: string; tokenHash?: string; revokedAt?: null };
        data: Partial<MockRefreshTokenRecord>;
      }) => {
        let count = 0;
        for (const t of refreshTokens) {
          const matchesFamily = where.familyId === undefined || t.familyId === where.familyId;
          const matchesUser = where.userId === undefined || t.userId === where.userId;
          const matchesHash = where.tokenHash === undefined || t.tokenHash === where.tokenHash;
          const matchesRevoked = where.revokedAt === undefined || t.revokedAt === where.revokedAt;
          if (matchesFamily && matchesUser && matchesHash && matchesRevoked) {
            Object.assign(t, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        auditLogs.push(data);
        return data;
      },
    },
    $transaction: async <T>(operations: Array<Promise<T>>) => Promise.all(operations),
  };

  return {
    prisma: mockPrisma as unknown as PrismaClient,
    users,
    refreshTokens,
    auditLogs,
  };
}

describe('Auth Module Integration (/api/v1/auth)', () => {
  let app: ReturnType<typeof createApp>;
  let mockStore: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    const adminHash = await hashPassword('AdminPass@123');
    const suspendedHash = await hashPassword('Suspended@123');

    mockStore = createMockPrisma([
      {
        id: 'user-admin-1',
        customerId: 'cust-1',
        name: 'Workspace Admin',
        email: 'admin@acme.com',
        passwordHash: adminHash,
        status: 'Active',
        country: 'India',
        presenceStatus: 'Available',
        lastLoginAt: null,
        deletedAt: null,
        role: { code: ACTIVE_ROLES.CUSTOMER_ADMIN, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN },
        customer: {
          id: 'cust-1',
          companyName: 'Acme Corp',
          planTier: 'Growth',
          status: 'Active',
          deletedAt: null,
        },
      },
      {
        id: 'user-suspended-1',
        customerId: 'cust-1',
        name: 'Suspended User',
        email: 'suspended@acme.com',
        passwordHash: suspendedHash,
        status: 'Suspended',
        country: 'India',
        presenceStatus: 'Offline',
        lastLoginAt: null,
        deletedAt: null,
        role: { code: ACTIVE_ROLES.AGENT, dashboardTier: DASHBOARD_TIERS.AGENT },
        customer: {
          id: 'cust-1',
          companyName: 'Acme Corp',
          planTier: 'Growth',
          status: 'Active',
          deletedAt: null,
        },
      },
    ]);

    const authService = new AuthService(() => mockStore.prisma, testEnv);
    app = createApp({ env: testEnv, authService });
  });

  it('POST /auth/login validates payload, rejects bad credentials, and sets HttpOnly cookie on success', async () => {
    const badBody = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'not-an-email', password: '', extra: 'blocked' });
    expect(badBody.status).toBe(400);

    const wrongPass = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'admin@acme.com', password: 'WrongPassword' });
    expect(wrongPass.status).toBe(401);

    const suspendedRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'suspended@acme.com', password: 'Suspended@123' });
    expect(suspendedRes.status).toBe(403);

    const okRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'ADMIN@acme.com', password: 'AdminPass@123' });
    expect(okRes.status).toBe(200);
    expect(okRes.body.success).toBe(true);
    expect(okRes.body.data.accessToken).toBeTypeOf('string');
    expect(okRes.body.data.user.email).toBe('admin@acme.com');
    expect(okRes.body.data.user.passwordHash).toBeUndefined();
    expect(okRes.headers['set-cookie']).toBeDefined();
    expect(okRes.headers['set-cookie'][0]).toContain('HttpOnly');
    expect(mockStore.refreshTokens).toHaveLength(1);
    expect(mockStore.auditLogs).toHaveLength(1);
  });

  it('POST /auth/refresh rotates tokens and revokes entire family on reuse detection', async () => {
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'admin@acme.com', password: 'AdminPass@123' });
    const firstCookie = loginRes.headers['set-cookie'][0];

    const refreshRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', firstCookie);
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.body.data.accessToken).toBeTypeOf('string');
    const secondCookie = refreshRes.headers['set-cookie'][0];
    expect(secondCookie).not.toBe(firstCookie);
    expect(mockStore.refreshTokens).toHaveLength(2);
    expect(mockStore.refreshTokens[0].revokedAt).not.toBeNull();

    // Replay first (already rotated/revoked) cookie -> reuse detection revokes family!
    const reuseRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', firstCookie);
    expect(reuseRes.status).toBe(401);
    expect(mockStore.refreshTokens.every((t) => t.revokedAt !== null)).toBe(true);
  });

  it('GET /auth/me & PATCH /auth/profile require JWT and update allowed fields', async () => {
    const unauth = await request(app).get('/api/v1/auth/me');
    expect(unauth.status).toBe(401);

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'admin@acme.com', password: 'AdminPass@123' });
    const token = loginRes.body.data.accessToken as string;

    const meRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${token}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.user.email).toBe('admin@acme.com');

    const patchRes = await request(app)
      .patch('/api/v1/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Updated Admin', presenceStatus: 'Busy' });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.data.user.name).toBe('Updated Admin');
    expect(patchRes.body.data.user.presenceStatus).toBe('Busy');
  });

  it('POST /auth/change-password & /auth/logout revoke refresh tokens', async () => {
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'admin@acme.com', password: 'AdminPass@123' });
    const token = loginRes.body.data.accessToken as string;
    const cookie = loginRes.headers['set-cookie'][0];

    const wrongCurr = await request(app)
      .post('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${token}`)
      .send({ currentPassword: 'Wrong', newPassword: 'NewStrongPassword@123' });
    expect(wrongCurr.status).toBe(401);

    const changeRes = await request(app)
      .post('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${token}`)
      .send({ currentPassword: 'AdminPass@123', newPassword: 'NewStrongPassword@123' });
    expect(changeRes.status).toBe(200);
    expect(mockStore.refreshTokens.every((t) => t.revokedAt !== null)).toBe(true);

    const updatedUser = mockStore.users.get('user-admin-1');
    expect(await verifyPassword(updatedUser!.passwordHash, 'NewStrongPassword@123')).toBe(true);

    const logoutRes = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', cookie);
    expect(logoutRes.status).toBe(200);
    expect(hashToken('sample')).toHaveLength(64);
  });

  it('allows CORS OPTIONS preflight and POST /auth/login for stable Netlify, deploy preview, and localhost origins without wildcards', async () => {
    const netlifyEnv = {
      ...testEnv,
      CORS_ORIGINS: ['https://whatcrmm.netlify.app', 'http://localhost:5173'],
    };
    const netlifyApp = createApp({
      env: netlifyEnv,
      authService: new AuthService(() => mockStore.prisma, netlifyEnv),
    });

    const allowedOrigins = [
      'https://whatcrmm.netlify.app',
      'https://6b23e4ae65823aa8a617afd3--whatcrmm.netlify.app',
      'http://localhost:5173',
    ];

    for (const origin of allowedOrigins) {
      const preflight = await request(netlifyApp)
        .options('/api/v1/auth/login')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'Content-Type, Authorization');

      expect(preflight.status).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe(origin);
      expect(preflight.headers['access-control-allow-credentials']).toBe('true');

      const login = await request(netlifyApp)
        .post('/api/v1/auth/login')
        .set('Origin', origin)
        .send({ email: 'admin@acme.com', password: 'AdminPass@123' });

      expect(login.status).toBe(200);
      expect(login.headers['access-control-allow-origin']).toBe(origin);
      expect(login.headers['access-control-allow-credentials']).toBe('true');
    }

    const blocked = await request(netlifyApp)
      .options('/api/v1/auth/login')
      .set('Origin', 'https://evil.example.com')
      .set('Access-Control-Request-Method', 'POST');
    expect(blocked.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('sets SameSite=None and Secure on refresh_token cookie for HTTPS origins even when NODE_ENV=development, and Lax without Secure for localhost', async () => {
    const httpsCorsDevEnv = parseEnv({
      NODE_ENV: 'development',
      LOG_LEVEL: 'silent',
      API_PREFIX: '/api/v1',
      APP_PUBLIC_URL: 'http://localhost:4000',
      CORS_ORIGINS: 'https://whatcrmm.netlify.app',
      JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
      JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
    });
    expect(buildRefreshCookieOptions(httpsCorsDevEnv)).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      path: '/api/v1/auth',
    });

    const httpsPublicDevEnv = parseEnv({
      NODE_ENV: 'development',
      LOG_LEVEL: 'silent',
      API_PREFIX: '/api/v1',
      APP_PUBLIC_URL: 'https://whatsapp-crm-pratibha-production.up.railway.app',
      CORS_ORIGINS: 'http://localhost:5173',
      JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
      JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
    });
    expect(buildRefreshCookieOptions(httpsPublicDevEnv)).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      path: '/api/v1/auth',
    });

    const localDevEnv = parseEnv({
      NODE_ENV: 'development',
      LOG_LEVEL: 'silent',
      API_PREFIX: '/api/v1',
      APP_PUBLIC_URL: 'http://localhost:4000',
      CORS_ORIGINS: 'http://localhost:5173',
      JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
      JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
    });
    expect(buildRefreshCookieOptions(localDevEnv)).toMatchObject({
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      path: '/api/v1/auth',
    });

    const httpsApp = createApp({
      env: httpsCorsDevEnv,
      authService: new AuthService(() => mockStore.prisma, httpsCorsDevEnv),
    });
    const loginRes = await request(httpsApp)
      .post('/api/v1/auth/login')
      .set('Origin', 'https://whatcrmm.netlify.app')
      .send({ email: 'admin@acme.com', password: 'AdminPass@123' });

    expect(loginRes.status).toBe(200);
    const setCookieHeader = loginRes.headers['set-cookie']?.[0] ?? '';
    expect(setCookieHeader).toContain('refresh_token=');
    expect(setCookieHeader).toContain('HttpOnly');
    expect(setCookieHeader).toContain('Secure');
    expect(setCookieHeader).toContain('SameSite=None');
  });
});
