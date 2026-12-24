import type { PrismaClient } from '@prisma/client';
import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  ACTIVE_ROLES,
  DASHBOARD_TIERS,
  type ActiveRole,
  type DashboardTier,
} from '../../src/common/constants/roles';
import {
  DEFAULT_FAILURE_REASON,
  extractErrorCodeFromReason,
  sanitizeProviderErrorReason,
} from '../../src/common/utils/errorSanitizer';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import { createCampaignsRouter } from '../../src/modules/campaigns/campaigns.routes';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';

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
const CAMP_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const CAMP_B = 'bbbbbbbb-2222-4222-8222-222222222222';

function makeToken(role: ActiveRole, dashboardTier: DashboardTier, customerId: string | null) {
  return signAccessToken(
    {
      sub: '00000000-0000-4000-8000-000000000099',
      email: 'user@example.com',
      role,
      dashboardTier,
      customerId,
    },
    testEnv
  );
}

function createTask4MockPrisma() {
  const campaigns = [
    {
      id: CAMP_A,
      customerId: CUST_A,
      name: 'Tenant A Promo',
      channel: 'WhatsApp',
      status: 'Completed',
      totalRecipients: 2,
      stats: { sent: 1, delivered: 1, read: 0, failed: 1 },
      createdAt: new Date('2026-12-20T10:00:00Z'),
      completedAt: new Date('2026-12-20T10:05:00Z'),
      deletedAt: null,
      template: null,
    },
    {
      id: CAMP_B,
      customerId: CUST_B,
      name: 'Tenant B Secret Campaign',
      channel: 'Telegram',
      status: 'Completed',
      totalRecipients: 1,
      stats: { sent: 0, delivered: 0, read: 0, failed: 1 },
      createdAt: new Date('2026-12-20T11:00:00Z'),
      completedAt: new Date('2026-12-20T11:05:00Z'),
      deletedAt: null,
      template: null,
    },
  ];

  const recipients = [
    {
      id: 'rec-a-failed',
      campaignId: CAMP_A,
      customerId: CUST_A,
      name: 'Asha Failed',
      phone: '+919876500001',
      status: 'Failed',
      errorReason: 'Meta (#131026) Message undeliverable Bearer secret-token-123\n    at MetaGraphClient.request (file.ts:10:5)',
      sentAt: new Date('2026-12-20T10:02:00Z'),
      deliveredAt: null,
      readAt: null,
    },
    {
      id: 'rec-a-sent',
      campaignId: CAMP_A,
      customerId: CUST_A,
      name: 'Ravi Sent',
      phone: '+919876500002',
      status: 'Sent',
      errorReason: null,
      sentAt: new Date('2026-12-20T10:01:00Z'),
      deliveredAt: null,
      readAt: null,
    },
    {
      id: 'rec-b-failed',
      campaignId: CAMP_B,
      customerId: CUST_B,
      name: 'Bob TenantB',
      phone: '9988776655',
      status: 'Failed',
      errorReason: null,
      sentAt: null,
      deliveredAt: null,
      readAt: null,
    },
  ];

  const prisma = {
    campaign: {
      findMany: async (args?: { where?: { customerId?: string } }) =>
        campaigns.filter((c) => !args?.where?.customerId || c.customerId === args.where.customerId),
      count: async (args?: { where?: { customerId?: string } }) =>
        campaigns.filter((c) => !args?.where?.customerId || c.customerId === args.where.customerId).length,
      findFirst: async (args?: { where?: { id?: string; customerId?: string } }) =>
        campaigns.find(
          (c) =>
            (!args?.where?.id || c.id === args.where.id) &&
            (!args?.where?.customerId || c.customerId === args.where.customerId)
        ) ?? null,
    },
    campaignRecipient: {
      findMany: async (args?: {
        where?: {
          customerId?: string;
          campaignId?: string | { in: string[] };
          status?: string;
        };
      }) => {
        const matched = recipients.filter((r) => {
          if (args?.where?.status && r.status !== args.where.status) return false;
          if (args?.where?.customerId && r.customerId !== args.where.customerId) return false;
          if (typeof args?.where?.campaignId === 'string' && r.campaignId !== args.where.campaignId) {
            return false;
          }
          if (
            args?.where?.campaignId &&
            typeof args.where.campaignId === 'object' &&
            'in' in args.where.campaignId &&
            !args.where.campaignId.in.includes(r.campaignId)
          ) {
            return false;
          }
          return true;
        });

        return matched.map((r) => ({
          ...r,
          campaign: campaigns.find((c) => c.id === r.campaignId)!,
        }));
      },
      count: async (args?: {
        where?: { customerId?: string; campaignId?: string; status?: string };
      }) =>
        recipients.filter(
          (r) =>
            (!args?.where?.status || r.status === args.where.status) &&
            (!args?.where?.customerId || r.customerId === args.where.customerId) &&
            (!args?.where?.campaignId || r.campaignId === args.where.campaignId)
        ).length,
    },
  };

  return prisma as unknown as PrismaClient;
}

describe('Task 4: Failure Reasons & Failed Contacts Visibility', () => {
  it('sanitizes secrets, bot tokens, and stack traces while preserving error codes', () => {
    const sanitized = sanitizeProviderErrorReason(
      'https://api.telegram.org/bot123456:ABCdefGHIjklMNO/sendMessage Forbidden: bot was blocked by the user Bearer xyz123\n    at TelegramBotClient.request (src/client.ts:44:11)',
      { code: 403 }
    );
    expect(sanitized).not.toContain('ABCdefGHIjklMNO');
    expect(sanitized).not.toContain('xyz123');
    expect(sanitized).not.toContain('at TelegramBotClient');
    expect(sanitized).toContain('bot[REDACTED]');
    expect(sanitized).toContain('403');
    expect(extractErrorCodeFromReason('Meta (#131026) Message undeliverable')).toBe('131026');
    expect(sanitizeProviderErrorReason('__CLAIMING__:1700000000000')).toBe(DEFAULT_FAILURE_REASON);
    expect(sanitizeProviderErrorReason(null)).toBe(DEFAULT_FAILURE_REASON);
  });

  it('enriches campaign list with sanitized failureSummary and exposes tenant-scoped failed-recipients to Admin and Agent', async () => {
    const mockPrisma = createTask4MockPrisma();
    const service = new CampaignsService(() => mockPrisma);
    const app = express();
    app.use(express.json());
    app.use('/api/v1/campaigns', createCampaignsRouter({ env: testEnv, campaignsService: service }));
    app.use(createErrorHandler(pino({ level: 'silent' }), 'test'));

    const adminAToken = makeToken(ACTIVE_ROLES.CUSTOMER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN, CUST_A);
    const agentAToken = makeToken(ACTIVE_ROLES.AGENT, DASHBOARD_TIERS.AGENT, CUST_A);

    // Admin A campaign list includes sanitized failureSummary
    const listRes = await request(app)
      .get('/api/v1/campaigns')
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data).toHaveLength(1);
    expect(listRes.body.data[0].failureSummary.errorCode).toBe('131026');
    expect(listRes.body.data[0].failureSummary.reason).not.toContain('secret-token-123');
    expect(listRes.body.data[0].failureSummary.reason).not.toContain('MetaGraphClient.request');

    // Agent A can view failed contacts for Tenant A (only Failed status, excludes Sent)
    const agentFailedRes = await request(app)
      .get('/api/v1/campaigns/failed-recipients')
      .set('Authorization', `Bearer ${agentAToken}`);
    expect(agentFailedRes.status).toBe(200);
    expect(agentFailedRes.body.data).toHaveLength(1);
    expect(agentFailedRes.body.data[0]).toMatchObject({
      contactName: 'Asha Failed',
      phone: '+919876500001',
      campaignName: 'Tenant A Promo',
      status: 'Failed',
      errorCode: '131026',
    });

    // Agent A cannot access Tenant B campaign failed recipients
    const crossTenantRes = await request(app)
      .get(`/api/v1/campaigns/${CAMP_B}/failed-recipients`)
      .set('Authorization', `Bearer ${agentAToken}`);
    expect(crossTenantRes.status).toBe(404);

    // Agent A still cannot access campaign list/create endpoints
    const agentListCampaignsRes = await request(app)
      .get('/api/v1/campaigns')
      .set('Authorization', `Bearer ${agentAToken}`);
    expect(agentListCampaignsRes.status).toBe(403);
  });
});
