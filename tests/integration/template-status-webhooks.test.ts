import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';

const META_SECRET = 'meta-app-secret-for-template-tests-123';
const VERIFY_TOKEN = 'meta-verify-token-template-123';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  META_APP_SECRET: META_SECRET,
  META_WEBHOOK_VERIFY_TOKEN: VERIFY_TOKEN,
});

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';

function signMetaPayload(raw: string): string {
  return `sha256=${crypto.createHmac('sha256', META_SECRET).update(raw).digest('hex')}`;
}

function createTemplateWebhookMockPrisma() {
  const channelAccounts: Array<Record<string, unknown>> = [
    {
      id: 'chan-a',
      customerId: CUST_A,
      channelType: 'WhatsApp',
      wabaId: 'waba-tenant-a',
      phoneNumberId: 'pn-a',
      status: 'connected',
      updatedAt: new Date(),
    },
    {
      id: 'chan-b',
      customerId: CUST_B,
      channelType: 'WhatsApp',
      wabaId: 'waba-tenant-b',
      phoneNumberId: 'pn-b',
      status: 'connected',
      updatedAt: new Date(),
    },
  ];

  const templates: Array<Record<string, unknown>> = [
    {
      id: 'tpl-a-1',
      customerId: CUST_A,
      metaTemplateId: '9001',
      name: 'fee_reminder',
      language: 'en_US',
      category: 'Utility',
      status: 'Pending',
      rejectionReason: 'Old reason',
      deletedAt: null,
      updatedAt: new Date(),
    },
    {
      id: 'tpl-a-other',
      customerId: CUST_A,
      metaTemplateId: '9002',
      name: 'welcome_msg',
      language: 'en_US',
      category: 'Utility',
      status: 'Approved',
      rejectionReason: null,
      deletedAt: null,
      updatedAt: new Date(),
    },
    {
      id: 'tpl-b-1',
      customerId: CUST_B,
      metaTemplateId: '9001',
      name: 'fee_reminder',
      language: 'en_US',
      category: 'Utility',
      status: 'Approved',
      rejectionReason: null,
      deletedAt: null,
      updatedAt: new Date(),
    },
  ];

  const automations: Array<Record<string, unknown>> = [
    {
      id: 'auto-a-linked',
      customerId: CUST_A,
      templateId: 'tpl-a-1',
      name: 'Fee Due Reminder',
      status: 'Active',
      deletedAt: null,
    },
    {
      id: 'auto-a-unrelated',
      customerId: CUST_A,
      templateId: 'tpl-a-other',
      name: 'Welcome Flow',
      status: 'Active',
      deletedAt: null,
    },
    {
      id: 'auto-b-same-name',
      customerId: CUST_B,
      templateId: 'tpl-b-1',
      name: 'Tenant B Fee Reminder',
      status: 'Active',
      deletedAt: null,
    },
  ];

  const webhookEvents: Array<Record<string, unknown>> = [];
  const notifications: Array<Record<string, unknown>> = [];

  const mockPrisma = {
    channelAccount: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        channelAccounts.find(
          (c) =>
            (!where.channelType || c.channelType === where.channelType) &&
            (!where.wabaId || c.wabaId === where.wabaId) &&
            (!where.phoneNumberId || c.phoneNumberId === where.phoneNumberId)
        ) ?? null,
    },
    whatsAppTemplate: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        templates.find(
          (t) =>
            t.customerId === where.customerId &&
            (where.deletedAt === undefined || t.deletedAt === where.deletedAt) &&
            (!where.metaTemplateId || t.metaTemplateId === where.metaTemplateId) &&
            (!where.name || t.name === where.name) &&
            (!where.language || t.language === where.language)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `tpl-${templates.length + 1}`,
          deletedAt: null,
          updatedAt: new Date(),
          ...data,
        };
        templates.push(created);
        return created;
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const found = templates.find((t) => t.id === where.id);
        if (!found) throw new Error('Template not found');
        Object.assign(found, data, { updatedAt: new Date() });
        return found;
      },
    },
    automation: {
      updateMany: async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const a of automations) {
          if (
            a.customerId === where.customerId &&
            a.templateId === where.templateId &&
            a.status === where.status &&
            (where.deletedAt === undefined || a.deletedAt === where.deletedAt)
          ) {
            Object.assign(a, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    metaWebhookEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (webhookEvents.some((e) => e.idempotencyKey === data.idempotencyKey)) {
          const err = new Error('Unique constraint') as Error & { code?: string };
          err.code = 'P2002';
          throw err;
        }
        const row = {
          id: `evt-${webhookEvents.length + 1}`,
          attempts: 0,
          status: 'received',
          ...data,
        };
        webhookEvents.push(row);
        return row;
      },
      findUnique: async ({
        where,
      }: {
        where: { id?: string; idempotencyKey?: string };
      }) =>
        webhookEvents.find(
          (e) =>
            (where.id && e.id === where.id) ||
            (where.idempotencyKey && e.idempotencyKey === where.idempotencyKey)
        ) ?? null,
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const found = webhookEvents.find((e) => e.id === where.id);
        if (!found) throw new Error('Event not found');
        Object.assign(found, data);
        return found;
      },
    },
    notification: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `notif-${notifications.length + 1}`, ...data };
        notifications.push(row);
        return row;
      },
    },
  };

  return {
    mockPrisma: mockPrisma as unknown as PrismaClient,
    store: { prisma: mockPrisma as unknown as PrismaClient, channelAccounts, templates, automations, webhookEvents, notifications },
  };
}

describe('WA-2 Meta Template Status & Category Webhooks', () => {
  let app: ReturnType<typeof createApp>;
  let store: ReturnType<typeof createTemplateWebhookMockPrisma>['store'];

  beforeEach(() => {
    const setup = createTemplateWebhookMockPrisma();
    store = setup.store;
    const webhooksService = new WebhooksService(() => setup.mockPrisma, testEnv);
    app = createApp({ env: testEnv, webhooksService });
  });

  it('approves template, clears rejectionReason, and keeps linked automations active', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-tenant-a',
          changes: [
            {
              field: 'message_template_status_update',
              value: {
                event: 'APPROVED',
                message_template_id: 9001,
                message_template_name: 'fee_reminder',
                message_template_language: 'en_US',
                reason: 'NONE',
              },
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(payload);
    const res = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signMetaPayload(raw))
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body.data.processedTemplateUpdates).toBe(1);
    expect(store.templates[0].status).toBe('Approved');
    expect(store.templates[0].rejectionReason).toBeNull();
    expect(store.automations[0].status).toBe('Active');
    expect(store.notifications).toHaveLength(1);
  });

  it('rejects template, stores reason, pauses only linked Tenant A automations, and preserves unrelated & Tenant B automations', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-tenant-a',
          changes: [
            {
              field: 'message_template_status_update',
              value: {
                event: 'REJECTED',
                message_template_id: '9001',
                message_template_name: 'fee_reminder',
                message_template_language: 'en_US',
                reason: 'PROMOTIONAL',
              },
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(payload);
    const res = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signMetaPayload(raw))
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body.data.processedTemplateUpdates).toBe(1);
    expect(store.templates[0].status).toBe('Rejected');
    expect(store.templates[0].rejectionReason).toBe('PROMOTIONAL');
    expect(store.automations[0].status).toBe('Paused');
    expect(store.automations[1].status).toBe('Active');
    expect(store.automations[2].status).toBe('Active');
    expect(store.templates[2].status).toBe('Approved');
  });

  it('updates template category and pauses only linked automations on recategorisation', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-tenant-a',
          changes: [
            {
              field: 'template_category_update',
              value: {
                message_template_id: 9001,
                message_template_name: 'fee_reminder',
                message_template_language: 'en_US',
                previous_category: 'UTILITY',
                new_category: 'MARKETING',
              },
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(payload);
    const res = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signMetaPayload(raw))
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body.data.processedTemplateUpdates).toBe(1);
    expect(store.templates[0].category).toBe('Marketing');
    expect(store.automations[0].status).toBe('Paused');
    expect(store.automations[1].status).toBe('Active');
    expect(store.automations[2].status).toBe('Active');
    expect(store.notifications[0].title).toContain('Recategorised');
  });

  it('deduplicates duplicate webhook events without inconsistent updates', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-tenant-a',
          changes: [
            {
              field: 'message_template_status_update',
              value: {
                event: 'REJECTED',
                message_template_id: 9001,
                message_template_name: 'fee_reminder',
                message_template_language: 'en_US',
                reason: 'ABUSIVE_CONTENT',
              },
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(payload);
    const sig = signMetaPayload(raw);

    const first = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sig)
      .send(raw);
    expect(first.status).toBe(200);
    expect(first.body.data.processedTemplateUpdates).toBe(1);

    const duplicate = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sig)
      .send(raw);
    expect(duplicate.status).toBe(200);
    expect(duplicate.body.data.duplicate).toBe(true);
    expect(store.notifications).toHaveLength(1);
  });

  it('rejects invalid webhook signature with 401 and leaves database unchanged', async () => {
    const raw = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-tenant-a',
          changes: [
            {
              field: 'message_template_status_update',
              value: {
                event: 'REJECTED',
                message_template_id: 9001,
              },
            },
          ],
        },
      ],
    });

    const res = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', 'sha256=invalid0000')
      .send(raw);

    expect(res.status).toBe(401);
    expect(store.templates[0].status).toBe('Pending');
    expect(store.automations[0].status).toBe('Active');
  });

  it('handles unknown template and malformed events safely without crashing', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-tenant-a',
          changes: [
            {
              field: 'message_template_status_update',
              value: {
                event: 'REJECTED',
                message_template_id: 'unknown-999999',
                message_template_name: 'does_not_exist',
                message_template_language: 'en_US',
              },
            },
            {
              field: 'template_category_update',
              value: {},
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(payload);
    const res = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signMetaPayload(raw))
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body.data.processedTemplateUpdates).toBe(0);
    expect(store.automations[0].status).toBe('Active');
    expect(store.automations[1].status).toBe('Active');
  });

  it('handles DISABLED status by marking template Rejected and pausing only linked automations', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-tenant-a',
          changes: [
            {
              field: 'message_template_status_update',
              value: {
                event: 'DISABLED',
                message_template_id: 9001,
                message_template_name: 'fee_reminder',
                message_template_language: 'en_US',
                reason: 'NONE',
              },
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(payload);
    const res = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signMetaPayload(raw))
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body.data.processedTemplateUpdates).toBe(1);
    expect(store.templates[0].status).toBe('Rejected');
    expect(store.templates[0].rejectionReason).toBe('Meta template status: DISABLED');
    expect(store.automations[0].status).toBe('Paused');
    expect(store.automations[1].status).toBe('Active');
    expect(store.automations[2].status).toBe('Active');
  });

  it('handles PENDING_DELETION status by marking template Rejected and pausing only linked automations', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-tenant-a',
          changes: [
            {
              field: 'message_template_status_update',
              value: {
                event: 'PENDING_DELETION',
                message_template_id: 9001,
                message_template_name: 'fee_reminder',
                message_template_language: 'en_US',
              },
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(payload);
    const res = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signMetaPayload(raw))
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body.data.processedTemplateUpdates).toBe(1);
    expect(store.templates[0].status).toBe('Rejected');
    expect(store.templates[0].rejectionReason).toBe('Meta template status: PENDING_DELETION');
    expect(store.automations[0].status).toBe('Paused');
    expect(store.automations[1].status).toBe('Active');
    expect(store.automations[2].status).toBe('Active');
  });

  it('handles PAUSED status by keeping template Pending, storing pause reason, and pausing only linked automations', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-tenant-a',
          changes: [
            {
              field: 'message_template_status_update',
              value: {
                event: 'PAUSED',
                message_template_id: 9001,
                message_template_name: 'fee_reminder',
                message_template_language: 'en_US',
                other_info: {
                  title: 'Quality paused',
                  description: 'Paused due to low quality feedback',
                },
              },
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(payload);
    const res = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signMetaPayload(raw))
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body.data.processedTemplateUpdates).toBe(1);
    expect(store.templates[0].status).toBe('Pending');
    expect(store.templates[0].rejectionReason).toBe('Paused due to low quality feedback');
    expect(store.automations[0].status).toBe('Paused');
    expect(store.automations[1].status).toBe('Active');
    expect(store.automations[2].status).toBe('Active');
    expect(store.notifications[0].title).toBe('WhatsApp Template Paused');
  });

  it('handles REINSTATED status by marking template Approved, clearing rejectionReason, and preserving active automations', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-tenant-a',
          changes: [
            {
              field: 'message_template_status_update',
              value: {
                event: 'REINSTATED',
                message_template_id: 9001,
                message_template_name: 'fee_reminder',
                message_template_language: 'en_US',
              },
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(payload);
    const res = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signMetaPayload(raw))
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body.data.processedTemplateUpdates).toBe(1);
    expect(store.templates[0].status).toBe('Approved');
    expect(store.templates[0].rejectionReason).toBeNull();
    expect(store.automations[0].status).toBe('Active');
    expect(store.notifications[0].title).toBe('WhatsApp Template Approved');
  });

  it('auto-creates an unknown Meta-created template on APPROVED webhook without duplicating on repeat webhook', async () => {
    store.channelAccounts[0].accessTokenEncrypted = encryptSecret('waba-a-token', testEnv);
    const metaClientMock = {
      listWhatsAppTemplates: vi.fn().mockResolvedValue([
        {
          id: '999888777',
          name: 'meta_created_tpl',
          language: 'en_US',
          status: 'APPROVED',
          category: 'UTILITY',
          rejected_reason: 'NONE',
          components: [{ type: 'BODY', text: 'Hello from Meta!' }],
        },
      ]),
    } as unknown as MetaGraphClient;

    const webhookServiceWithMeta = new WebhooksService(
      () => store.prisma,
      testEnv,
      metaClientMock
    );
    const appWithMeta = createApp({
      env: testEnv,
      webhooksService: webhookServiceWithMeta,
    });

    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-tenant-a',
          changes: [
            {
              field: 'message_template_status_update',
              value: {
                event: 'APPROVED',
                message_template_id: 999888777,
                message_template_name: 'meta_created_tpl',
                message_template_language: 'en_US',
              },
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(payload);

    const res1 = await request(appWithMeta)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signMetaPayload(raw))
      .send(raw);

    expect(res1.status).toBe(200);
    expect(res1.body.data.processedTemplateUpdates).toBe(1);
    const created = store.templates.find((t) => t.metaTemplateId === '999888777');
    expect(created).toBeTruthy();
    expect(created?.customerId).toBe(CUST_A);
    expect(created?.status).toBe('Approved');
    expect(created?.rejectionReason).toBeNull();

    // Repeat webhook updates without creating a duplicate
    const res2 = await request(appWithMeta)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signMetaPayload(raw))
      .send(raw);
    expect(res2.status).toBe(200);
    expect(store.templates.filter((t) => t.metaTemplateId === '999888777')).toHaveLength(1);
  });

  it('safely ignores unknown template webhook when WABA token is unavailable or template is not on Meta', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-tenant-a',
          changes: [
            {
              field: 'message_template_status_update',
              value: {
                event: 'APPROVED',
                message_template_id: 555444333,
                message_template_name: 'unknown_tpl',
                message_template_language: 'en_US',
              },
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(payload);
    const countBefore = store.templates.length;

    const res = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signMetaPayload(raw))
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body.data.processedTemplateUpdates).toBe(0);
    expect(store.templates).toHaveLength(countBefore);
  });
});
