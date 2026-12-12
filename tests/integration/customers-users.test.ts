import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { CustomersService } from '../../src/modules/customers/customers.service';
import { UsersService } from '../../src/modules/users/users.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});

const UUID_CUST_1 = '11111111-1111-4111-8111-111111111111';
const UUID_CUST_2 = '22222222-2222-4222-8222-222222222222';
const UUID_SUPER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UUID_ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_ADMIN_2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UUID_AGENT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function createMockPrisma() {
  const roles = [
    { id: 'role-super', code: 'SUPER_ADMIN', dashboardTier: 'SUPER_ADMIN', name: 'Super Admin' },
    { id: 'role-admin', code: 'CUSTOMER_ADMIN', dashboardTier: 'CUSTOMER_ADMIN', name: 'Customer Admin' },
    { id: 'role-agent', code: 'AGENT', dashboardTier: 'AGENT', name: 'Agent' },
  ];

  const customers: Array<Record<string, unknown>> = [
    {
      id: UUID_CUST_1,
      companyName: 'Acme Corp',
      contactPerson: 'Alice',
      email: 'alice@acme.com',
      adminEmail: 'admin@acme.com',
      phone: '+919999999991',
      planTier: 'Growth',
      status: 'Active',
      activeSeats: 5,
      monthlyQuota: 5000,
      resellingConfig: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    },
    {
      id: UUID_CUST_2,
      companyName: 'Beta Ltd',
      contactPerson: 'Bob',
      email: 'bob@beta.com',
      adminEmail: 'admin@beta.com',
      phone: '+919999999992',
      planTier: 'Starter',
      status: 'Active',
      activeSeats: 2,
      monthlyQuota: 1000,
      resellingConfig: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    },
  ];

  const users: Array<Record<string, unknown>> = [
    {
      id: UUID_ADMIN_1,
      customerId: UUID_CUST_1,
      roleId: 'role-admin',
      name: 'Alice Admin',
      email: 'admin@acme.com',
      passwordHash: 'hashed',
      status: 'Active',
      country: 'India',
      presenceStatus: 'Available',
      lastLoginAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    },
    {
      id: UUID_ADMIN_2,
      customerId: UUID_CUST_2,
      roleId: 'role-admin',
      name: 'Bob Admin',
      email: 'admin@beta.com',
      passwordHash: 'hashed',
      status: 'Active',
      country: 'India',
      presenceStatus: 'Available',
      lastLoginAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    },
  ];

  const auditLogs: Array<Record<string, unknown>> = [];

  const hydrateUser = (u: Record<string, unknown>) => {
    const role = roles.find((r) => r.id === u.roleId) ?? roles[2];
    const { passwordHash: _ph, ...safe } = u;
    return { ...safe, role };
  };

  const mockPrisma = {
    customer: {
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        customers.filter((c) => c.deletedAt === null && (!where.status || c.status === where.status)),
      count: async ({ where }: { where: Record<string, unknown> }) =>
        customers.filter((c) => c.deletedAt === null && (!where.status || c.status === where.status)).length,
      findFirst: async ({ where }: { where: { id: string; deletedAt: null } }) =>
        customers.find((c) => c.id === where.id && c.deletedAt === null) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: '33333333-3333-4333-8333-333333333333',
          status: 'Active',
          resellingConfig: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
          ...data,
        };
        customers.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = customers.find((c) => c.id === where.id);
        if (!found) throw new Error('Customer not found');
        Object.assign(found, data, { updatedAt: new Date() });
        return found;
      },
    },
    role: {
      findUnique: async ({ where }: { where: { code: string } }) =>
        roles.find((r) => r.code === where.code) ?? null,
      findUniqueOrThrow: async ({ where }: { where: { code: string } }) => {
        const found = roles.find((r) => r.code === where.code);
        if (!found) throw new Error('Role not found');
        return found;
      },
    },
    user: {
      findMany: async ({ where }: { where: { customerId?: string; deletedAt?: null } }) =>
        users
          .filter(
            (u) =>
              u.deletedAt === null &&
              (where.customerId === undefined || u.customerId === where.customerId)
          )
          .map(hydrateUser),
      count: async ({ where }: { where: { customerId?: string; deletedAt?: null } }) =>
        users.filter(
          (u) =>
            u.deletedAt === null &&
            (where.customerId === undefined || u.customerId === where.customerId)
        ).length,
      findUnique: async ({ where }: { where: { email?: string } }) =>
        users.find((u) => u.email === where.email) ?? null,
      findFirst: async ({ where }: { where: { id: string; customerId?: string; deletedAt: null } }) => {
        const found = users.find(
          (u) =>
            u.id === where.id &&
            u.deletedAt === null &&
            (where.customerId === undefined || u.customerId === where.customerId)
        );
        return found ? hydrateUser(found) : null;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `user-${users.length + 1}`,
          presenceStatus: null,
          lastLoginAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
          ...data,
        };
        users.push(created);
        return hydrateUser(created);
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = users.find((u) => u.id === where.id);
        if (!found) throw new Error('User not found');
        Object.assign(found, data, { updatedAt: new Date() });
        return hydrateUser(found);
      },
    },
    refreshToken: {
      updateMany: async () => ({ count: 0 }),
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        auditLogs.push(data);
        return data;
      },
    },
    $transaction: async <T>(arg: ((tx: unknown) => Promise<T>) | Array<Promise<T>>) => {
      if (typeof arg === 'function') {
        return arg(mockPrisma);
      }
      return Promise.all(arg);
    },
  };

  return { prisma: mockPrisma as unknown as PrismaClient, customers, users, auditLogs };
}

describe('Customers & Users Modules Integration', () => {
  let app: ReturnType<typeof createApp>;
  let superToken: string;
  let admin1Token: string;
  let agent1Token: string;
  let mockStore: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    mockStore = createMockPrisma();
    const customersService = new CustomersService(() => mockStore.prisma);
    const usersService = new UsersService(() => mockStore.prisma);
    app = createApp({ env: testEnv, customersService, usersService });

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
    admin1Token = signAccessToken(
      {
        sub: UUID_ADMIN_1,
        customerId: UUID_CUST_1,
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        email: 'admin@acme.com',
      },
      testEnv
    );
    agent1Token = signAccessToken(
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

  it('enforces SUPER_ADMIN vs CUSTOMER_ADMIN access on /customers', async () => {
    const adminList = await request(app)
      .get('/api/v1/customers')
      .set('Authorization', `Bearer ${admin1Token}`);
    expect(adminList.status).toBe(403);

    const superList = await request(app)
      .get('/api/v1/customers')
      .set('Authorization', `Bearer ${superToken}`);
    expect(superList.status).toBe(200);
    expect(superList.body.data).toHaveLength(2);
    expect(superList.body.meta.total).toBe(2);

    const currentRes = await request(app)
      .get('/api/v1/customers/current')
      .set('Authorization', `Bearer ${admin1Token}`);
    expect(currentRes.status).toBe(200);
    expect(currentRes.body.data.id).toBe(UUID_CUST_1);

    const agentCurrent = await request(app)
      .get('/api/v1/customers/current')
      .set('Authorization', `Bearer ${agent1Token}`);
    expect(agentCurrent.status).toBe(403);
  });

  it('allows SUPER_ADMIN to create customer with initial admin and update status/reselling', async () => {
    const createRes = await request(app)
      .post('/api/v1/customers')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        companyName: 'Gamma Tech',
        contactPerson: 'Gaurav',
        email: 'gaurav@gamma.com',
        adminPassword: 'GammaPassword@123',
        phone: '+919999999993',
        planTier: 'Pro',
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.companyName).toBe('Gamma Tech');
    expect(mockStore.users).toHaveLength(3);

    const statusRes = await request(app)
      .patch(`/api/v1/customers/${UUID_CUST_1}/status`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ status: 'Suspended' });
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.status).toBe('Suspended');

    const resellingRes = await request(app)
      .patch(`/api/v1/customers/${UUID_CUST_1}/reselling`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ resellingConfig: { markupPercent: 20, enabled: true } });
    expect(resellingRes.status).toBe(200);
    expect(resellingRes.body.data.resellingConfig).toEqual({ markupPercent: 20, enabled: true });
  });

  it('enforces tenant isolation and RBAC on /users', async () => {
    const agentUsers = await request(app)
      .get('/api/v1/users')
      .set('Authorization', `Bearer ${agent1Token}`);
    expect(agentUsers.status).toBe(403);

    const adminList = await request(app)
      .get('/api/v1/users')
      .set('Authorization', `Bearer ${admin1Token}`);
    expect(adminList.status).toBe(200);
    expect(adminList.body.data).toHaveLength(1);
    expect(adminList.body.data[0].customerId).toBe(UUID_CUST_1);
    expect(adminList.body.data[0].passwordHash).toBeUndefined();

    // Cross-tenant query blocked
    const crossQuery = await request(app)
      .get(`/api/v1/users?customerId=${UUID_CUST_2}`)
      .set('Authorization', `Bearer ${admin1Token}`);
    expect(crossQuery.status).toBe(403);

    // Non-SuperAdmin cannot create SUPER_ADMIN
    const escalateRes = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${admin1Token}`)
      .send({
        name: 'Rogue Super',
        email: 'rogue@acme.com',
        password: 'Password@123',
        role: 'SUPER_ADMIN',
      });
    expect(escalateRes.status).toBe(403);

    // Valid tenant agent creation
    const createAgent = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${admin1Token}`)
      .send({
        name: 'New Agent',
        email: 'newagent@acme.com',
        password: 'AgentPassword@123',
        role: 'AGENT',
      });
    expect(createAgent.status).toBe(201);
    expect(createAgent.body.data.customerId).toBe(UUID_CUST_1);
    expect(createAgent.body.data.passwordHash).toBeUndefined();

    // Cross-tenant user update blocked (404 because scoped lookup excludes other tenant)
    const crossUpdate = await request(app)
      .patch(`/api/v1/users/${UUID_ADMIN_2}`)
      .set('Authorization', `Bearer ${admin1Token}`)
      .send({ name: 'Hacked' });
    expect(crossUpdate.status).toBe(404);

    // Self-delete blocked
    const selfDelete = await request(app)
      .delete(`/api/v1/users/${UUID_ADMIN_1}`)
      .set('Authorization', `Bearer ${admin1Token}`);
    expect(selfDelete.status).toBe(400);
  });
});
