import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { SettingsService } from '../../src/modules/settings/settings.service';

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
const UUID_AGENT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const UUID_NOTIF_ADMIN_1 = '90000000-0000-4000-8000-000000000001';
const UUID_NOTIF_TENANT2 = '90000000-0000-4000-8000-000000000002';

function createMockPrisma() {
  const notifications = [
    {
      id: UUID_NOTIF_ADMIN_1,
      customerId: UUID_CUST_1,
      userId: null,
      targetRole: 'CUSTOMER_ADMIN',
      type: 'WALLET_LOW',
      title: 'Low Balance',
      message: 'Wallet below $25',
      route: '/admin/wallet',
      isRead: false,
      createdAt: new Date(),
    },
    {
      id: UUID_NOTIF_TENANT2,
      customerId: UUID_CUST_2,
      userId: null,
      targetRole: 'CUSTOMER_ADMIN',
      type: 'WALLET_LOW',
      title: 'Tenant 2 Alert',
      message: 'Secret tenant 2 alert',
      route: '/admin/wallet',
      isRead: false,
      createdAt: new Date(),
    },
  ];

  const platformSettings: Record<string, { key: string; value: unknown }> = {};
  const auditLogs: Array<Record<string, unknown>> = [];

  const matchesNotifWhere = (n: (typeof notifications)[0], where: Record<string, unknown>) => {
    if (where.id && n.id !== where.id) return false;
    if (where.customerId !== undefined && n.customerId !== where.customerId) return false;
    if (where.isRead !== undefined && n.isRead !== where.isRead) return false;
    const roleFilter = where.targetRole as { in?: string[] } | undefined;
    if (roleFilter?.in && !roleFilter.in.includes(n.targetRole)) return false;
    return true;
  };

  const mockPrisma = {
    notification: {
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        notifications.filter((n) => matchesNotifWhere(n, where)),
      count: async ({ where }: { where: Record<string, unknown> }) =>
        notifications.filter((n) => matchesNotifWhere(n, where)).length,
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        notifications.find((n) => matchesNotifWhere(n, where)) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: { isRead: boolean } }) => {
        const found = notifications.find((n) => n.id === where.id);
        if (!found) throw new Error('Not found');
        found.isRead = data.isRead;
        return found;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: { isRead: boolean };
      }) => {
        let count = 0;
        for (const n of notifications) {
          if (matchesNotifWhere(n, where)) {
            n.isRead = data.isRead;
            count += 1;
          }
        }
        return { count };
      },
    },
    platformSetting: {
      findUnique: async ({ where }: { where: { key: string } }) =>
        platformSettings[where.key] ?? null,
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { key: string };
        create: { key: string; value: unknown };
        update: { value: unknown };
      }) => {
        if (platformSettings[where.key]) {
          platformSettings[where.key].value = update.value;
          return platformSettings[where.key];
        }
        platformSettings[where.key] = { key: create.key, value: create.value };
        return platformSettings[where.key];
      },
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        auditLogs.push(data);
        return data;
      },
    },
    $transaction: async <T>(arg: (tx: unknown) => Promise<T>) => arg(mockPrisma),
  };

  return { prisma: mockPrisma as unknown as PrismaClient, notifications, platformSettings, auditLogs };
}

describe('Notifications & Settings Modules Integration', () => {
  let app: ReturnType<typeof createApp>;
  let superToken: string;
  let adminToken: string;
  let agentToken: string;
  let mockStore: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    mockStore = createMockPrisma();
    app = createApp({
      env: testEnv,
      notificationsService: new NotificationsService(() => mockStore.prisma),
      settingsService: new SettingsService(() => mockStore.prisma),
    });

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
    adminToken = signAccessToken(
      {
        sub: UUID_ADMIN_1,
        customerId: UUID_CUST_1,
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        email: 'admin@acme.com',
      },
      testEnv
    );
    agentToken = signAccessToken(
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

  it('scopes notifications by tenant & role and prevents cross-tenant mark-read', async () => {
    const adminList = await request(app)
      .get('/api/v1/notifications')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminList.status).toBe(200);
    expect(adminList.body.data.items).toHaveLength(1);
    expect(adminList.body.data.unreadCount).toBe(1);

    const crossRead = await request(app)
      .patch(`/api/v1/notifications/${UUID_NOTIF_TENANT2}/read`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(crossRead.status).toBe(404);

    const readRes = await request(app)
      .patch(`/api/v1/notifications/${UUID_NOTIF_ADMIN_1}/read`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(readRes.status).toBe(200);
    expect(readRes.body.data.isRead).toBe(true);

    const agentList = await request(app)
      .get('/api/v1/notifications')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(agentList.status).toBe(200);
    expect(agentList.body.data.items).toHaveLength(0);
  });

  it('allows authenticated branding read and restricts branding write to SUPER_ADMIN', async () => {
    const getRes = await request(app)
      .get('/api/v1/settings/branding')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.appName).toBe('WhatsApp CRM');

    const adminWrite = await request(app)
      .put('/api/v1/settings/branding')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ appName: 'Hacked Brand' });
    expect(adminWrite.status).toBe(403);

    const badColor = await request(app)
      .put('/api/v1/settings/branding')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ primaryColor: 'not-hex' });
    expect(badColor.status).toBe(400);

    const superWrite = await request(app)
      .put('/api/v1/settings/branding')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ appName: 'Acme Growth CRM', primaryColor: '#10B981' });
    expect(superWrite.status).toBe(200);
    expect(superWrite.body.data.appName).toBe('Acme Growth CRM');
    expect(superWrite.body.data.primaryColor).toBe('#10B981');
    expect(mockStore.auditLogs).toHaveLength(1);
  });
});
