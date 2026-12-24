import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { hashPassword } from '../../src/common/utils/password';
import { parseEnv } from '../../src/config/env';
import { resetInMemoryRateLimiters } from '../../src/middleware/rateLimit';
import { AuthService } from '../../src/modules/auth/auth.service';
import { ReportsService } from '../../src/modules/reports/reports.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';
const ADMIN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AGENT_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const AGENT_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SUPER_ID = '00000000-0000-4000-8000-000000000001';

async function createAgentReportsAndAuthMockPrisma() {
  const hashA = await hashPassword('OldPass@123');
  const hashB = await hashPassword('OtherPass@123');

  const users: Array<Record<string, unknown>> = [
    {
      id: AGENT_A,
      customerId: CUST_A,
      name: 'Agent A',
      email: 'agent-a@acme.test',
      passwordHash: hashA,
      status: 'Active',
      country: 'IN',
      presenceStatus: 'online',
      lastLoginAt: null,
      deletedAt: null,
      role: { code: ACTIVE_ROLES.AGENT, dashboardTier: DASHBOARD_TIERS.AGENT },
      customer: { id: CUST_A, companyName: 'Acme Corp', planTier: 'Starter', status: 'Active', deletedAt: null },
    },
    {
      id: AGENT_B,
      customerId: CUST_A,
      name: 'Agent B',
      email: 'agent-b@acme.test',
      passwordHash: hashB,
      status: 'Active',
      country: 'IN',
      presenceStatus: 'online',
      lastLoginAt: null,
      deletedAt: null,
      role: { code: ACTIVE_ROLES.AGENT, dashboardTier: DASHBOARD_TIERS.AGENT },
      customer: { id: CUST_A, companyName: 'Acme Corp', planTier: 'Starter', status: 'Active', deletedAt: null },
    },
  ];

  const leads = [
    { id: 'l1', customerId: CUST_A, assignedTo: AGENT_A, stage: 'Converted', nextFollowupAt: null, deletedAt: null, source: 'WhatsApp', createdAt: new Date('2026-12-20T10:00:00Z') },
    { id: 'l2', customerId: CUST_A, assignedTo: AGENT_A, stage: 'Follow_up', nextFollowupAt: new Date('2026-12-25T10:00:00Z'), deletedAt: null, source: 'Manual', createdAt: new Date('2026-12-20T11:00:00Z') },
    { id: 'l3', customerId: CUST_A, assignedTo: AGENT_B, stage: 'Converted', nextFollowupAt: null, deletedAt: null, source: 'WhatsApp', createdAt: new Date('2026-12-20T12:00:00Z') },
    { id: 'l4', customerId: CUST_B, assignedTo: AGENT_A, stage: 'Converted', nextFollowupAt: null, deletedAt: null, source: 'WhatsApp', createdAt: new Date('2026-12-20T12:00:00Z') },
  ];

  const conversations = [
    { id: 'cv1', customerId: CUST_A, assignedTo: AGENT_A },
    { id: 'cv2', customerId: CUST_A, assignedTo: AGENT_B },
  ];

  const messages = [
    { id: 'm1', customerId: CUST_A, senderUserId: AGENT_A, senderType: 'Agent', isInternalNote: false, status: 'sent', createdAt: new Date('2026-12-20T10:05:00Z') },
    { id: 'm2', customerId: CUST_A, senderUserId: AGENT_A, senderType: 'Agent', isInternalNote: true, status: 'sent', createdAt: new Date('2026-12-20T10:06:00Z') },
    { id: 'm3', customerId: CUST_A, senderUserId: AGENT_B, senderType: 'Agent', isInternalNote: false, status: 'sent', createdAt: new Date('2026-12-20T10:07:00Z') },
  ];

  const refreshTokens: Array<Record<string, unknown>> = [];
  const auditLogs: Array<Record<string, unknown>> = [];

  const prisma = {
    $transaction: async <T>(arg: ((tx: unknown) => Promise<T>) | Array<Promise<unknown>>) => {
      if (Array.isArray(arg)) return Promise.all(arg);
      return arg(prisma);
    },
    user: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        users.find((u) => (!where.id || u.id === where.id) && (!where.customerId || u.customerId === where.customerId)) ?? null,
      findUnique: async ({ where }: { where: { id?: string; email?: string } }) =>
        users.find((u) => (where.id ? u.id === where.id : u.email === where.email)) ?? null,
      findMany: async ({ where }: { where: { customerId?: string } }) =>
        users
          .filter((u) => !where.customerId || u.customerId === where.customerId)
          .map((u) => ({
            ...u,
            _count: {
              assignedLeads: leads.filter((l) => l.assignedTo === u.id && l.customerId === u.customerId).length,
              assignedConversations: conversations.filter((c) => c.assignedTo === u.id && c.customerId === u.customerId).length,
              sentMessages: messages.filter((m) => m.senderUserId === u.id && m.customerId === u.customerId).length,
            },
          })),
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const u = users.find((x) => x.id === where.id)!;
        Object.assign(u, data);
        return u;
      },
    },
    lead: {
      count: async ({ where }: { where: Record<string, unknown> }) =>
        leads.filter((l) => {
          if (where.customerId && l.customerId !== where.customerId) return false;
          if (where.assignedTo && l.assignedTo !== where.assignedTo) return false;
          if (where.stage && l.stage !== where.stage) return false;
          if (Array.isArray(where.OR)) {
            const matchesOr = where.OR.some((cond: Record<string, unknown>) => {
              if (cond.stage && l.stage === cond.stage) return true;
              if (cond.nextFollowupAt && l.nextFollowupAt !== null) return true;
              return false;
            });
            if (!matchesOr) return false;
          }
          return true;
        }).length,
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        leads.filter((l) => !where.customerId || l.customerId === where.customerId),
    },
    conversation: {
      count: async ({ where }: { where: Record<string, unknown> }) =>
        conversations.filter(
          (c) =>
            (!where.customerId || c.customerId === where.customerId) &&
            (!where.assignedTo || c.assignedTo === where.assignedTo)
        ).length,
    },
    message: {
      count: async ({ where }: { where: Record<string, unknown> }) =>
        messages.filter(
          (m) =>
            (!where.customerId || m.customerId === where.customerId) &&
            (!where.senderUserId || m.senderUserId === where.senderUserId) &&
            (!where.senderType || m.senderType === where.senderType) &&
            (where.isInternalNote === undefined || m.isInternalNote === where.isInternalNote)
        ).length,
    },
    campaign: { findMany: async () => [] },
    automation: { findMany: async () => [] },
    automationExecution: { findMany: async () => [] },
    walletTransaction: { findMany: async () => [] },
    customer: { findMany: async () => [{ walletBalance: 100, monthlySpend: 0 }] },
    refreshToken: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: crypto.randomUUID(), revokedAt: null, ...data };
        refreshTokens.push(row);
        return row;
      },
      updateMany: async ({ where, data }: { where: { userId: string }; data: Record<string, unknown> }) => {
        let count = 0;
        for (const rt of refreshTokens) {
          if (rt.userId === where.userId && rt.revokedAt === null) {
            Object.assign(rt, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: crypto.randomUUID(), ...data };
        auditLogs.push(row);
        return row;
      },
    },
  };

  return { prisma: prisma as unknown as PrismaClient, users, refreshTokens };
}

describe('Agent Reports & Password Update', () => {
  beforeEach(() => {
    resetInMemoryRateLimiters();
  });

  it('returns only own DB metrics on /reports/agent-self and blocks Agent on admin report routes', async () => {
    const mock = await createAgentReportsAndAuthMockPrisma();
    const app = createApp({
      env: testEnv,
      reportsService: new ReportsService(() => mock.prisma),
    });

    const agentAToken = signAccessToken(
      { sub: AGENT_A, customerId: CUST_A, role: ACTIVE_ROLES.AGENT, dashboardTier: DASHBOARD_TIERS.AGENT, email: 'agent-a@acme.test' },
      testEnv
    );
    const adminAToken = signAccessToken(
      { sub: ADMIN_A, customerId: CUST_A, role: ACTIVE_ROLES.CUSTOMER_ADMIN, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN, email: 'admin-a@acme.test' },
      testEnv
    );
    const superToken = signAccessToken(
      { sub: SUPER_ID, customerId: null, role: ACTIVE_ROLES.SUPER_ADMIN, dashboardTier: DASHBOARD_TIERS.SUPER_ADMIN, email: 'super@test' },
      testEnv
    );

    const selfRes = await request(app)
      .get('/api/v1/reports/agent-self')
      .set('Authorization', `Bearer ${agentAToken}`);
    expect(selfRes.status).toBe(200);
    expect(selfRes.body.data).toMatchObject({
      agentId: AGENT_A,
      assignedLeads: 2,
      convertedLeads: 1,
      followupsDue: 1,
      assignedConversations: 1,
      messagesSent: 1, // excludes internal note & Agent B message
    });

    // Agent blocked from workspace-wide /reports/agents and /reports/overview
    expect((await request(app).get('/api/v1/reports/agents').set('Authorization', `Bearer ${agentAToken}`)).status).toBe(403);
    expect((await request(app).get('/api/v1/reports/overview').set('Authorization', `Bearer ${agentAToken}`)).status).toBe(403);

    // Admin and Super Admin access preserved
    expect((await request(app).get('/api/v1/reports/agents').set('Authorization', `Bearer ${adminAToken}`)).status).toBe(200);
    expect((await request(app).get('/api/v1/reports/overview').set('Authorization', `Bearer ${superToken}`)).status).toBe(200);
  });

  it('changes Agent password securely, rejects wrong current/short new password, and preserves other users', async () => {
    const mock = await createAgentReportsAndAuthMockPrisma();
    const app = createApp({
      env: testEnv,
      authService: new AuthService(() => mock.prisma, testEnv),
    });

    const agentAToken = signAccessToken(
      { sub: AGENT_A, customerId: CUST_A, role: ACTIVE_ROLES.AGENT, dashboardTier: DASHBOARD_TIERS.AGENT, email: 'agent-a@acme.test' },
      testEnv
    );

    // Invalid current password -> 401
    const badCurrent = await request(app)
      .post('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ currentPassword: 'WrongPassword@1', newPassword: 'NewPass@456' });
    expect(badCurrent.status).toBe(401);

    // Invalid short new password -> 400
    const shortNew = await request(app)
      .post('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ currentPassword: 'OldPass@123', newPassword: '123' });
    expect(shortNew.status).toBe(400);

    // Valid password change -> 200
    const okRes = await request(app)
      .post('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ currentPassword: 'OldPass@123', newPassword: 'NewPass@456' });
    expect(okRes.status).toBe(200);

    // Old password no longer works
    const oldLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'agent-a@acme.test', password: 'OldPass@123' });
    expect(oldLogin.status).toBe(401);

    // New password works
    const newLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'agent-a@acme.test', password: 'NewPass@456' });
    expect(newLogin.status).toBe(200);

    // Agent B password remains unchanged
    const agentBLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'agent-b@acme.test', password: 'OtherPass@123' });
    expect(agentBLogin.status).toBe(200);
  });
});
