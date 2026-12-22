import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import { TemplatesService, mapMetaTemplateStatus } from '../../src/modules/templates/templates.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
});

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';

function createTemplatesMockPrisma() {
  const templates: Array<Record<string, unknown>> = [];
  const channels = [
    {
      id: 'ch-a',
      customerId: CUST_A,
      channelType: 'WhatsApp',
      status: 'connected',
      wabaId: 'waba-a',
      accessTokenEncrypted: encryptSecret('token-a', testEnv),
    },
  ];

  const prisma = {
    channelAccount: {
      findFirst: async ({ where }: { where: { customerId: string; status?: string } }) =>
        channels.find((c) => c.customerId === where.customerId && (!where.status || c.status === where.status)) ?? null,
    },
    whatsAppTemplate: {
      findMany: async ({ where }: { where: { customerId?: string } }) =>
        templates.filter((t) => !where.customerId || t.customerId === where.customerId),
      count: async ({ where }: { where: { customerId?: string } }) =>
        templates.filter((t) => !where.customerId || t.customerId === where.customerId).length,
      findFirst: async ({ where }: { where: { customerId: string; metaTemplateId?: string; name?: string; language?: string } }) =>
        templates.find(
          (t) =>
            t.customerId === where.customerId &&
            (!where.metaTemplateId || t.metaTemplateId === where.metaTemplateId) &&
            (!where.name || t.name === where.name) &&
            (!where.language || t.language === where.language)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), deletedAt: null, ...data };
        templates.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = templates.find((t) => t.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
  };

  return { prisma: prisma as unknown as PrismaClient, templates };
}

describe('WhatsApp Template Sync & Meta Pagination', () => {
  it('retrieves more than 100 templates by following Meta paging.next and handles page>1 errors safely', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: `tpl-${i + 1}`,
      name: `tpl_${i + 1}`,
      language: 'en_US',
      status: 'APPROVED',
      category: 'MARKETING',
      components: [{ type: 'BODY', text: `Hello ${i + 1}` }],
    }));
    const page2 = Array.from({ length: 25 }, (_, i) => ({
      id: `tpl-${101 + i}`,
      name: `tpl_${101 + i}`,
      language: 'en_US',
      status: 'APPROVED',
      category: 'UTILITY',
      components: [{ type: 'BODY', text: `Hello ${101 + i}` }],
    }));

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: page1,
          paging: { next: 'https://graph.facebook.com/v21.0/waba-a/message_templates?after=cursor1' },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: page2 }),
      });

    const client = new MetaGraphClient(testEnv, fetchMock as unknown as typeof fetch);
    const all = await client.listWhatsAppTemplates({ wabaId: 'waba-a', accessToken: 'tok' });
    expect(all).toHaveLength(125);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Page 2 transient failure should safely return page 1 templates instead of discarding them
    const partialFetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: page1,
          paging: { next: 'https://graph.facebook.com/v21.0/waba-a/message_templates?after=cursor1' },
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        headers: { get: () => null },
        json: async () => ({ error: { message: 'Temporary error' } }),
      });
    const partialClient = new MetaGraphClient(testEnv, partialFetchMock as unknown as typeof fetch);
    const partial = await partialClient.listWhatsAppTemplates({ wabaId: 'waba-a', accessToken: 'tok' });
    expect(partial).toHaveLength(100);
  });

  it('syncs approved templates without duplicating on re-sync and enforces tenant isolation', async () => {
    const mock = createTemplatesMockPrisma();
    const metaClient = {
      listWhatsAppTemplates: vi.fn().mockResolvedValue([
        {
          id: 'meta-1',
          name: 'welcome_offer',
          language: 'en_US',
          status: 'APPROVED',
          category: 'MARKETING',
          components: [{ type: 'BODY', text: 'Welcome {{1}}!' }],
        },
      ]),
    } as unknown as MetaGraphClient;

    const service = new TemplatesService(() => mock.prisma, testEnv, metaClient);
    const actorA = { userId: 'u-a', role: 'CUSTOMER_ADMIN' as const, tenantCustomerId: CUST_A };
    const actorB = { userId: 'u-b', role: 'CUSTOMER_ADMIN' as const, tenantCustomerId: CUST_B };

    // First sync creates 1 approved template
    const sync1 = await service.syncFromMeta(actorA);
    expect(sync1).toEqual({ syncedFromMeta: 1, createdTemplates: 1, updatedTemplates: 0 });

    // Second sync updates existing without creating duplicate
    const sync2 = await service.syncFromMeta(actorA);
    expect(sync2).toEqual({ syncedFromMeta: 1, createdTemplates: 0, updatedTemplates: 1 });
    expect(mock.templates).toHaveLength(1);
    expect(mock.templates[0]!.status).toBe('Approved');

    // Tenant A sees its template; Tenant B cannot see Tenant A templates
    const listA = await service.list({ page: 1, limit: 100 }, actorA);
    expect(listA.items).toHaveLength(1);
    const listB = await service.list({ page: 1, limit: 100 }, actorB);
    expect(listB.items).toHaveLength(0);
  });

  it('maps APPROVED/ACTIVE with UNKNOWN quality_score to Approved, keeps PENDING/IN_REVIEW/PAUSED/REJECTED non-approved, and honors SUPER_ADMIN customerId scoping while blocking cross-tenant CUSTOMER_ADMIN access', async () => {
    const mock = createTemplatesMockPrisma();
    const metaClient = {
      listWhatsAppTemplates: vi.fn().mockResolvedValue([
        {
          id: 'meta-active-q-unknown',
          name: 'test_campaing_2',
          language: 'en_US',
          status: 'APPROVED',
          category: 'UTILITY',
          quality_score: { score: 'UNKNOWN' },
          rejected_reason: 'NONE',
          components: [{ type: 'BODY', text: 'Hi {{1}}' }],
        },
        {
          id: 'meta-active-literal',
          name: 'active_literal',
          language: 'en_US',
          status: 'ACTIVE',
          category: 'UTILITY',
          components: [{ type: 'BODY', text: 'Active literal' }],
        },
        {
          id: 'meta-pending',
          name: 'pending_tpl',
          language: 'en_US',
          status: 'PENDING',
          category: 'UTILITY',
          components: [{ type: 'BODY', text: 'Pending' }],
        },
        {
          id: 'meta-in-review',
          name: 'review_tpl',
          language: 'en_US',
          status: 'IN_REVIEW',
          category: 'UTILITY',
          components: [{ type: 'BODY', text: 'In Review' }],
        },
        {
          id: 'meta-paused',
          name: 'paused_tpl',
          language: 'en_US',
          status: 'PAUSED',
          category: 'UTILITY',
          components: [{ type: 'BODY', text: 'Paused' }],
        },
        {
          id: 'meta-rejected',
          name: 'rejected_tpl',
          language: 'en_US',
          status: 'REJECTED',
          category: 'MARKETING',
          rejected_reason: 'INVALID_FORMAT',
          components: [{ type: 'BODY', text: 'Rejected' }],
        },
      ]),
    } as unknown as MetaGraphClient;

    expect(mapMetaTemplateStatus('APPROVED')).toBe('Approved');
    expect(mapMetaTemplateStatus('ACTIVE')).toBe('Approved');
    expect(mapMetaTemplateStatus('PENDING')).toBe('Pending');
    expect(mapMetaTemplateStatus('IN_REVIEW')).toBe('Pending');
    expect(mapMetaTemplateStatus('PAUSED')).toBe('Pending');
    expect(mapMetaTemplateStatus('REJECTED')).toBe('Rejected');
    expect(mapMetaTemplateStatus('DISABLED')).toBe('Rejected');

    const service = new TemplatesService(() => mock.prisma, testEnv, metaClient);
    const superAdmin = { userId: 'sa-1', role: 'SUPER_ADMIN' as const, tenantCustomerId: null };
    const customerAdminB = { userId: 'u-b', role: 'CUSTOMER_ADMIN' as const, tenantCustomerId: CUST_B };

    // Super Admin can sync and list an explicitly selected workspace
    const saSync = await service.syncFromMeta(superAdmin, CUST_A);
    expect(saSync).toEqual({ syncedFromMeta: 6, createdTemplates: 6, updatedTemplates: 0 });

    const saListA = await service.list({ page: 1, limit: 100, customerId: CUST_A }, superAdmin);
    expect(saListA.items).toHaveLength(6);
    const byName = Object.fromEntries(saListA.items.map((t) => [t.name, t]));
    expect(byName.test_campaing_2.status).toBe('Approved');
    expect(byName.test_campaing_2.rejectionReason).toBeNull();
    expect(byName.active_literal.status).toBe('Approved');
    expect(byName.pending_tpl.status).toBe('Pending');
    expect(byName.review_tpl.status).toBe('Pending');
    expect(byName.paused_tpl.status).toBe('Pending');
    expect(byName.rejected_tpl.status).toBe('Rejected');
    expect(byName.rejected_tpl.rejectionReason).toBe('INVALID_FORMAT');

    // Super Admin listing another workspace returns 0
    const saListB = await service.list({ page: 1, limit: 100, customerId: CUST_B }, superAdmin);
    expect(saListB.items).toHaveLength(0);

    // CUSTOMER_ADMIN cannot list or sync another workspace's templates
    await expect(
      service.list({ page: 1, limit: 100, customerId: CUST_A }, customerAdminB)
    ).rejects.toThrow('Cannot access templates for another workspace');
    await expect(service.syncFromMeta(customerAdminB, CUST_A)).rejects.toThrow(
      'Cannot access templates for another workspace'
    );
  });
});
