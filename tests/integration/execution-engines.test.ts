import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { AiAgentService } from '../../src/modules/ai-agent/aiAgent.service';
import { AiProviderRegistry } from '../../src/modules/ai-agent/providers/aiProvider.registry';
import { AppointmentsService } from '../../src/modules/appointments/appointments.service';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { ContactsService } from '../../src/modules/contacts/contacts.service';
import { IngestService } from '../../src/modules/ingest/ingest.service';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { PaymentsService } from '../../src/modules/payments/payments.service';
import { ReportsService } from '../../src/modules/reports/reports.service';
import { WalletService } from '../../src/modules/wallet/wallet.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';
import { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

const UUID_CUST_1 = '11111111-1111-4111-8111-111111111111';
const UUID_ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_RULE_BOOKED = '71000000-0000-4000-8000-000000000001';
const UUID_RULE_RESCHED = '71000000-0000-4000-8000-000000000002';
const UUID_RULE_CANCEL = '71000000-0000-4000-8000-000000000003';
const UUID_RULE_PAY_DUE = '71000000-0000-4000-8000-000000000004';
const UUID_RULE_PAY_RCV = '71000000-0000-4000-8000-000000000005';
const UUID_RULE_BIRTHDAY = '71000000-0000-4000-8000-000000000006';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  OPENAI_API_KEY: 'sk-test-openai-key-123456',
  OPENAI_MODEL: 'gpt-4o-mini',
  RAZORPAY_KEY_ID: 'rzp_test_123456',
  RAZORPAY_KEY_SECRET: 'rzp_secret_123456',
  GOOGLE_ADS_WEBHOOK_KEY: 'gads-secret-key',
});

function createEngineMockPrisma() {
  const customers = [
    {
      id: UUID_CUST_1,
      companyName: 'Apex Clinic',
      status: 'Active',
      walletBalance: '10.0000',
      reservedBalance: '0.0000',
      monthlySpend: '0.0000',
      monthlySpendCap: '1000.0000',
      autoRechargeEnabled: false,
      autoRechargeThreshold: '50.0000',
      autoRechargeAmount: '250.0000',
      autoPauseOnZero: true,
      deletedAt: null,
    },
  ];
  const messagePricing = [
    { category: 'Service', unitPrice: '0.5000', description: 'Service message' },
    { category: 'Utility', unitPrice: '0.5000', description: 'Utility message' },
    { category: 'Marketing', unitPrice: '1.0000', description: 'Marketing message' },
  ];
  const channelAccounts = [
    {
      id: 'chan-wa-1',
      customerId: UUID_CUST_1,
      channelType: 'WhatsApp',
      status: 'connected',
      businessName: 'Apex Clinic WA',
      phoneOrUsername: '+919876543210',
      phoneNumberId: '1020304050',
      wabaId: '99887766',
      accessTokenEncrypted: encryptSecret('meta-wa-token-xyz', testEnv),
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ];
  const contacts: Array<Record<string, unknown>> = [];
  const leads: Array<Record<string, unknown>> = [];
  const conversations: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [];
  const walletTransactions: Array<Record<string, unknown>> = [];
  const aiAgentConfigs: Array<Record<string, unknown>> = [
    {
      id: 'ai-cfg-1',
      customerId: UUID_CUST_1,
      agentEnabled: true,
      automationEnabled: true,
      selectedProvider: 'chatgpt',
      autoFallbackEnabled: true,
      fallbackProvider: null,
      monthlySpendCapUsd: '50.0000',
      systemInstructions: 'Be concise and helpful.',
      settings: null,
      updatedAt: new Date(),
    },
  ];
  const aiKnowledgeItems: Array<Record<string, unknown>> = [
    {
      id: 'kb-1',
      customerId: UUID_CUST_1,
      type: 'faq',
      title: 'Clinic Hours',
      content: 'Open Mon-Sat 9 AM to 7 PM.',
      deletedAt: null,
      createdAt: new Date(),
    },
  ];
  const aiActivityLogs: Array<Record<string, unknown>> = [];
  const automations: Array<Record<string, unknown>> = [
    {
      id: UUID_RULE_BOOKED,
      customerId: UUID_CUST_1,
      name: 'Appt Booked',
      type: 'appointment.booked',
      status: 'Active',
      description: 'Hi {{name}}, booked for {{date}} at {{time}}',
      template: null,
      quietHours: null,
      conditions: null,
      deletedAt: null,
    },
    {
      id: UUID_RULE_RESCHED,
      customerId: UUID_CUST_1,
      name: 'Appt Rescheduled',
      type: 'appointment.rescheduled',
      status: 'Active',
      description: 'Hi {{name}}, rescheduled to {{date}} at {{time}}',
      template: null,
      quietHours: null,
      conditions: null,
      deletedAt: null,
    },
    {
      id: UUID_RULE_CANCEL,
      customerId: UUID_CUST_1,
      name: 'Appt Cancelled',
      type: 'appointment.cancelled',
      status: 'Active',
      description: 'Hi {{name}}, your appointment on {{date}} was cancelled.',
      template: null,
      quietHours: null,
      conditions: null,
      deletedAt: null,
    },
    {
      id: UUID_RULE_PAY_DUE,
      customerId: UUID_CUST_1,
      name: 'Payment Due',
      type: 'payment.due',
      status: 'Active',
      description: 'Hi {{name}}, invoice {{invoiceNumber}} of {{amount}} is due.',
      template: null,
      quietHours: null,
      conditions: null,
      deletedAt: null,
    },
    {
      id: UUID_RULE_PAY_RCV,
      customerId: UUID_CUST_1,
      name: 'Payment Received',
      type: 'payment.received',
      status: 'Active',
      description: 'Hi {{name}}, received {{amount}} for {{invoiceNumber}}.',
      template: null,
      quietHours: null,
      conditions: null,
      deletedAt: null,
    },
    {
      id: UUID_RULE_BIRTHDAY,
      customerId: UUID_CUST_1,
      name: 'Birthday Wish',
      type: 'birthday',
      status: 'Active',
      description: 'Happy Birthday {{name}}!',
      template: null,
      quietHours: null,
      conditions: null,
      deletedAt: null,
    },
  ];
  const automationExecutions: Array<Record<string, unknown>> = [];
  const scheduledAutomationJobs: Array<Record<string, unknown>> = [];
  const appointments: Array<Record<string, unknown>> = [];
  const paymentInvoices: Array<Record<string, unknown>> = [];
  const externalIntegrations: Array<Record<string, unknown>> = [
    {
      id: '81000000-0000-4000-8000-000000000001',
      customerId: UUID_CUST_1,
      softwareName: 'ClinicDesk ERP',
      category: 'clinic',
      apiEndpoint: 'https://clinicdesk.example/api',
      authType: 'API Key',
      connected: true,
      enabled: true,
      mappings: { fullName: 'name', mobileNo: 'phone' },
      deletedAt: null,
    },
  ];
  const externalSyncLogs: Array<Record<string, unknown>> = [];
  const workspaceApiKeys: Array<Record<string, unknown>> = [];
  const inboundEventReceipts: Array<Record<string, unknown>> = [];
  const leadSources: Array<Record<string, unknown>> = [];
  const campaigns: Array<Record<string, unknown>> = [];

  const mockPrisma = {
    customer: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        customers.find((c) => c.id === where.id && c.deletedAt === null) ?? null,
      findMany: async () => customers.filter((c) => c.deletedAt === null),
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = customers.find((c) => c.id === where.id);
        if (!found) throw new Error('Customer not found');
        Object.assign(found, data);
        return found;
      },
    },
    messagePricing: {
      findUnique: async ({ where }: { where: { category: string } }) =>
        messagePricing.find((p) => p.category === where.category) ?? null,
      findMany: async () => messagePricing,
    },
    channelAccount: {
      findFirst: async ({ where }: { where: { customerId?: string; channelType?: string; phoneNumberId?: string; status?: string } }) =>
        channelAccounts.find(
          (c) =>
            (!where.customerId || c.customerId === where.customerId) &&
            (!where.channelType || c.channelType === where.channelType) &&
            (!where.phoneNumberId || c.phoneNumberId === where.phoneNumberId) &&
            (!where.status || c.status === where.status)
        ) ?? null,
    },
    contact: {
      findFirst: async ({ where }: { where: { customerId?: string; phone?: string } }) =>
        contacts.find(
          (c) =>
            c.deletedAt === null &&
            (!where.customerId || c.customerId === where.customerId) &&
            (!where.phone || c.phone === where.phone)
        ) ?? null,
      findMany: async () => contacts.filter((c) => c.deletedAt === null),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `91000000-0000-4000-8000-00000000000${contacts.length + 1}`,
          deletedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        contacts.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = contacts.find((c) => c.id === where.id);
        if (!found) throw new Error('Contact not found');
        Object.assign(found, data);
        return found;
      },
      updateMany: async () => ({ count: 0 }),
    },
    lead: {
      findFirst: async ({ where }: { where: { customerId?: string; phone?: string } }) =>
        leads.find(
          (l) =>
            l.deletedAt === null &&
            (!where.customerId || l.customerId === where.customerId) &&
            (!where.phone || l.phone === where.phone)
        ) ?? null,
      findMany: async () => leads.filter((l) => l.deletedAt === null),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `92000000-0000-4000-8000-00000000000${leads.length + 1}`,
          deletedAt: null,
          createdAt: new Date(),
          ...data,
        };
        leads.push(created);
        return created;
      },
    },
    conversation: {
      upsert: async ({ where, create, update }: { where: { customerId_channel_externalContactId: { customerId: string; channel: string; externalContactId: string } }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const k = where.customerId_channel_externalContactId;
        const found = conversations.find(
          (c) =>
            c.customerId === k.customerId &&
            c.channel === k.channel &&
            c.externalContactId === k.externalContactId
        );
        if (found) {
          Object.assign(found, update);
          return found;
        }
        const created = {
          id: `93000000-0000-4000-8000-00000000000${conversations.length + 1}`,
          aiPaused: false,
          optedOut: false,
          unreadCount: 0,
          ...create,
        };
        conversations.push(created);
        return created;
      },
      count: async () => conversations.length,
    },
    message: {
      findUnique: async ({ where }: { where: { externalMessageId?: string; id?: string } }) =>
        messages.find(
          (m) =>
            (where.externalMessageId && m.externalMessageId === where.externalMessageId) ||
            (where.id && m.id === where.id)
        ) ?? null,
      findMany: async ({ where }: { where: { conversationId?: string } }) =>
        messages.filter((m) => !where.conversationId || m.conversationId === where.conversationId),
      count: async () => messages.length,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `94000000-0000-4000-8000-00000000000${messages.length + 1}`,
          createdAt: new Date(),
          ...data,
        };
        messages.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = messages.find((m) => m.id === where.id);
        if (!found) throw new Error('Message not found');
        Object.assign(found, data);
        return found;
      },
      updateMany: async () => ({ count: 0 }),
    },
    walletTransaction: {
      findUnique: async ({ where }: { where: { gatewayReference: string } }) =>
        walletTransactions.find((t) => t.gatewayReference === where.gatewayReference) ?? null,
      findMany: async () => walletTransactions,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `tx-${walletTransactions.length + 1}`,
          createdAt: new Date(),
          ...data,
        };
        walletTransactions.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = walletTransactions.find((t) => t.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    aiAgentConfig: {
      findUnique: async ({ where }: { where: { customerId: string } }) =>
        aiAgentConfigs.find((c) => c.customerId === where.customerId) ?? null,
    },
    aiKnowledgeItem: {
      findMany: async ({ where }: { where: { customerId: string } }) =>
        aiKnowledgeItems.filter((k) => k.customerId === where.customerId && k.deletedAt === null),
    },
    aiActivityLog: {
      findMany: async () => aiActivityLogs,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: `ailog-${aiActivityLogs.length + 1}`, createdAt: new Date(), ...data };
        aiActivityLogs.push(created);
        return created;
      },
    },
    automation: {
      findMany: async ({ where }: { where: { customerId?: string; status?: string } }) =>
        automations.filter(
          (a) =>
            a.deletedAt === null &&
            (!where.customerId || a.customerId === where.customerId) &&
            (!where.status || a.status === where.status)
        ),
      findFirst: async ({ where }: { where: { id: string } }) =>
        automations.find((a) => a.id === where.id && a.deletedAt === null) ?? null,
    },
    automationExecution: {
      findFirst: async ({ where }: { where: { duplicateKey?: string; automationId?: string; status?: string } }) =>
        automationExecutions.find(
          (e) =>
            (!where.duplicateKey || e.duplicateKey === where.duplicateKey) &&
            (!where.automationId || e.automationId === where.automationId) &&
            (!where.status || e.status === where.status)
        ) ?? null,
      findMany: async () => automationExecutions,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: `exec-${automationExecutions.length + 1}`, executedAt: new Date(), ...data };
        automationExecutions.push(created);
        return created;
      },
    },
    scheduledAutomationJob: {
      findMany: async ({ where }: { where: { status?: string } }) =>
        scheduledAutomationJobs.filter((j) => !where.status || j.status === where.status),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `job-${scheduledAutomationJobs.length + 1}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        scheduledAutomationJobs.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = scheduledAutomationJobs.find((j) => j.id === where.id);
        if (!found) throw new Error('Job not found');
        Object.assign(found, data);
        return found;
      },
      updateMany: async ({ where, data }: { where: { appointmentId?: string; invoiceId?: string; status?: string }; data: Record<string, unknown> }) => {
        let count = 0;
        for (const j of scheduledAutomationJobs) {
          if (
            (!where.appointmentId || j.appointmentId === where.appointmentId) &&
            (!where.invoiceId || j.invoiceId === where.invoiceId) &&
            (!where.status || j.status === where.status)
          ) {
            Object.assign(j, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    appointment: {
      findFirst: async ({ where }: { where: { id?: string; customerId?: string; OR?: Array<Record<string, string>> } }) =>
        appointments.find((a) => {
          if (where.customerId && a.customerId !== where.customerId) return false;
          if (where.id && a.id !== where.id) return false;
          if (where.OR) {
            return where.OR.some(
              (cond) =>
                (cond.id && a.id === cond.id) ||
                (cond.externalAppointmentId && a.externalAppointmentId === cond.externalAppointmentId)
            );
          }
          return true;
        }) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `95000000-0000-4000-8000-00000000000${appointments.length + 1}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        appointments.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = appointments.find((a) => a.id === where.id);
        if (!found) throw new Error('Appointment not found');
        Object.assign(found, data);
        return found;
      },
    },
    paymentInvoice: {
      findUnique: async ({ where }: { where: { customerId_invoiceNumber: { customerId: string; invoiceNumber: string } } }) =>
        paymentInvoices.find(
          (inv) =>
            inv.customerId === where.customerId_invoiceNumber.customerId &&
            inv.invoiceNumber === where.customerId_invoiceNumber.invoiceNumber
        ) ?? null,
      findFirst: async ({ where }: { where: { id: string } }) =>
        paymentInvoices.find((inv) => inv.id === where.id) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `96000000-0000-4000-8000-00000000000${paymentInvoices.length + 1}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        paymentInvoices.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = paymentInvoices.find((inv) => inv.id === where.id);
        if (!found) throw new Error('Invoice not found');
        Object.assign(found, data);
        return found;
      },
    },
    externalIntegration: {
      findFirst: async ({ where }: { where: { id?: string; customerId: string } }) =>
        externalIntegrations.find(
          (e) => e.customerId === where.customerId && (!where.id || e.id === where.id)
        ) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = externalIntegrations.find((e) => e.id === where.id);
        if (found) Object.assign(found, data);
        return found;
      },
    },
    externalSyncLog: {
      findMany: async () => externalSyncLogs,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: `synclog-${externalSyncLogs.length + 1}`, createdAt: new Date(), ...data };
        externalSyncLogs.push(created);
        return created;
      },
    },
    integrationLicense: {
      findUnique: async ({ where }: { where: { customerId: string } }) => ({
        id: `lic-${where.customerId}`,
        customerId: where.customerId,
        status: 'Active',
        expiresAt: null,
        maxApiKeys: 5,
      }),
    },
    workspaceApiKey: {
      findMany: async ({ where }: { where: { customerId: string } }) =>
        workspaceApiKeys.filter((k) => k.customerId === where.customerId),
      count: async ({ where }: { where: { customerId: string; revokedAt?: null } }) =>
        workspaceApiKeys.filter(
          (k) => k.customerId === where.customerId && (where.revokedAt === null ? !k.revokedAt : true)
        ).length,
      findFirst: async ({ where }: { where: { id: string; customerId: string } }) =>
        workspaceApiKeys.find((k) => k.id === where.id && k.customerId === where.customerId) ?? null,
      findUnique: async ({ where }: { where: { keyHash: string } }) =>
        workspaceApiKeys.find((k) => k.keyHash === where.keyHash) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `97000000-0000-4000-8000-00000000000${workspaceApiKeys.length + 1}`,
          revokedAt: null,
          lastUsedAt: null,
          createdAt: new Date(),
          ...data,
        };
        workspaceApiKeys.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = workspaceApiKeys.find((k) => k.id === where.id);
        if (!found) throw new Error('API key not found');
        Object.assign(found, data);
        return found;
      },
    },
    inboundEventReceipt: {
      findUnique: async ({ where }: { where: { customerId_externalEventId: { customerId: string; externalEventId: string } } }) =>
        inboundEventReceipts.find(
          (r) =>
            r.customerId === where.customerId_externalEventId.customerId &&
            r.externalEventId === where.customerId_externalEventId.externalEventId
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: `rcpt-${inboundEventReceipts.length + 1}`, createdAt: new Date(), ...data };
        inboundEventReceipts.push(created);
        return created;
      },
    },
    leadSource: {
      findUnique: async ({
        where,
      }: {
        where: { customerId_sourceKey: { customerId: string; sourceKey: string } };
      }) => {
        const k = where.customerId_sourceKey;
        const existing = leadSources.find(
          (s) => s.customerId === k.customerId && s.sourceKey === k.sourceKey
        );
        if (existing) return existing;
        if (k.customerId === UUID_CUST_1 && k.sourceKey === 'google_ads') {
          return {
            id: 'ls-gads-1',
            customerId: UUID_CUST_1,
            sourceKey: 'google_ads',
            credentialsEncrypted: {
              encrypted: encryptSecret(JSON.stringify({ webhookKey: 'gads-secret-key' }), testEnv),
            },
          };
        }
        return null;
      },
      upsert: async ({ where, create, update }: { where: { customerId_sourceKey: { customerId: string; sourceKey: string } }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const k = where.customerId_sourceKey;
        const found = leadSources.find((s) => s.customerId === k.customerId && s.sourceKey === k.sourceKey);
        if (found) {
          Object.assign(found, update);
          return found;
        }
        const created = { id: `ls-${leadSources.length + 1}`, ...create };
        leadSources.push(created);
        return created;
      },
    },
    campaign: {
      findMany: async () => campaigns,
    },
    user: {
      findMany: async () => [],
    },
    $queryRaw: async (_strings: TemplateStringsArray, customerId: string) => {
      const found = customers.find((c) => c.id === customerId && c.deletedAt === null);
      return found ? [found] : [];
    },
    $transaction: async <T>(arg: (tx: unknown) => Promise<T>) => arg(mockPrisma),
  };

  return {
    prisma: mockPrisma as unknown as PrismaClient,
    customers,
    contacts,
    leads,
    messages,
    walletTransactions,
    aiActivityLogs,
    automationExecutions,
    scheduledAutomationJobs,
    appointments,
    paymentInvoices,
    externalSyncLogs,
  };
}

describe('Execution Engines Integration (WhatsApp, Wallet, OpenAI, Automations, Inbound API)', () => {
  let store: ReturnType<typeof createEngineMockPrisma>;
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let mockFetch: ReturnType<typeof vi.fn>;
  let whatsappDispatch: WhatsAppDispatchService;
  let automationsService: AutomationsService;

  beforeEach(() => {
    store = createEngineMockPrisma();

    mockFetch = vi.fn(async (url: string | URL | Request) => {
      const urlStr = String(url);
      if (urlStr.includes('api.openai.com')) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: 'We are open Mon-Sat 9 AM to 7 PM.' } }],
            usage: { prompt_tokens: 40, completion_tokens: 12 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('graph.facebook.com')) {
        return new Response(
          JSON.stringify({ messages: [{ id: `wamid.test.${Date.now()}` }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const metaClient = new MetaGraphClient(testEnv, mockFetch as unknown as typeof fetch);
    const walletService = new WalletService(() => store.prisma, testEnv, mockFetch as unknown as typeof fetch);
    whatsappDispatch = new WhatsAppDispatchService(
      () => store.prisma,
      testEnv,
      metaClient,
      walletService
    );
    const providerRegistry = new AiProviderRegistry(
      testEnv.OPENAI_MODEL,
      mockFetch as unknown as typeof fetch
    );
    const aiAgentService = new AiAgentService(
      () => store.prisma,
      testEnv,
      providerRegistry,
      whatsappDispatch
    );
    automationsService = new AutomationsService(() => store.prisma, whatsappDispatch);
    const appointmentsService = new AppointmentsService(() => store.prisma, automationsService);
    const paymentsService = new PaymentsService(() => store.prisma, automationsService);
    const integrationsService = new IntegrationsService(
      () => store.prisma,
      testEnv,
      mockFetch as unknown as typeof fetch,
      automationsService
    );
    const ingestService = new IngestService(() => store.prisma, testEnv, automationsService);
    const webhooksService = new WebhooksService(() => store.prisma, testEnv);
    webhooksService.setInboundMessageHandler(async (payload) => {
      await aiAgentService.handleInboundWhatsAppMessage(payload);
    });

    app = createApp({
      env: testEnv,
      walletService,
      aiAgentService,
      automationsService,
      appointmentsService,
      paymentsService,
      integrationsService,
      ingestService,
      webhooksService,
      contactsService: new ContactsService(() => store.prisma),
      reportsService: new ReportsService(() => store.prisma),
    });

    adminToken = signAccessToken(
      {
        sub: UUID_ADMIN_1,
        customerId: UUID_CUST_1,
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        email: 'admin@apexclinic.com',
      },
      testEnv
    );
  });

  it('calls modular OpenAI provider on /ai-agent/test and auto-replies on inbound WhatsApp message with wallet deduction', async () => {
    const testRes = await request(app)
      .post('/api/v1/ai-agent/test')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ message: 'What are your clinic hours?' });

    expect(testRes.status).toBe(200);
    expect(testRes.body.data.provider).toBe('chatgpt');
    expect(testRes.body.data.reply).toContain('9 AM to 7 PM');
    expect(store.aiActivityLogs.length).toBe(1);

    // Inbound WhatsApp webhook triggers OpenAI auto-reply -> Meta Graph API send -> wallet deduction
    const webhookRes = await request(app)
      .post('/api/v1/webhooks/meta')
      .send({
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              {
                value: {
                  metadata: { phone_number_id: '1020304050' },
                  messages: [
                    {
                      id: 'wamid.inbound.001',
                      from: '919900112233',
                      type: 'text',
                      text: { body: 'When are you open?' },
                    },
                  ],
                },
              },
            ],
          },
        ],
      });

    expect(webhookRes.status).toBe(200);
    expect(webhookRes.body.data.processedMessages).toBe(1);
    // Allow microtask/async inbound AI reply handler to complete
    await new Promise((r) => setTimeout(r, 30));

    expect(store.messages.some((m) => m.senderType === 'Agent' && m.status === 'sent')).toBe(true);
    expect(store.walletTransactions.some((t) => t.type === 'Deduction' && t.status === 'Success')).toBe(true);
    expect(Number(store.customers[0].walletBalance)).toBe(9.5);
  });

  it('verifies Razorpay payment signature and blocks outbound WhatsApp when balance is insufficient', async () => {
    const orderId = 'order_test_999';
    const paymentId = 'pay_test_888';
    store.walletTransactions.push({
      id: 'tx-pending-999',
      customerId: UUID_CUST_1,
      type: 'Recharge',
      amount: '25.0000',
      balanceAfter: '10.0000',
      status: 'Held',
      paymentMethod: 'Razorpay',
      gatewayReference: orderId,
      note: 'Pending Razorpay order (currency: INR)',
      createdAt: new Date(),
    });
    const sig = crypto
      .createHmac('sha256', 'rzp_secret_123456')
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    const verifyRes = await request(app)
      .post('/api/v1/wallet/razorpay-verify')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        razorpaySignature: sig,
        amount: 25,
        currency: 'INR',
      });

    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.data.transaction.balanceAfter).toBe(35);

    // Drain balance below unit price and verify dispatch fails gracefully
    store.customers[0].walletBalance = '0.1000';
    const blockedSend = await whatsappDispatch.sendDirectMessage({
      customerId: UUID_CUST_1,
      phone: '+919900112233',
      type: 'text',
      body: 'Hello',
      pricingCategory: 'Service',
    });

    expect(blockedSend.ok).toBe(false);
    expect(blockedSend.errorReason).toContain('Insufficient wallet balance');
  });

  it('schedules appointment reminders, cancels old reminders on reschedule/cancel, and fires payment & birthday automations', async () => {
    const futureDate = new Date(Date.now() + 48 * 3600 * 1000).toISOString().slice(0, 10);
    const rescheduledDate = new Date(Date.now() + 96 * 3600 * 1000).toISOString().slice(0, 10);

    // 1. Book appointment
    const bookRes = await request(app)
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        customerName: 'Rohan Sharma',
        phone: '+919811112222',
        appointmentType: 'Dental Checkup',
        scheduledDate: futureDate,
        scheduledTime: '14:00',
      });

    expect(bookRes.status).toBe(201);
    const apptId = bookRes.body.data.id;
    expect(store.scheduledAutomationJobs.filter((j) => j.appointmentId === apptId && j.status === 'Pending').length).toBe(2);
    expect(store.automationExecutions.some((e) => e.automationId === UUID_RULE_BOOKED)).toBe(true);

    // 2. Reschedule appointment -> old Pending jobs must become Cancelled, 2 new Pending created
    const reschedRes = await request(app)
      .patch(`/api/v1/appointments/${apptId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ scheduledDate: rescheduledDate, scheduledTime: '16:00' });

    expect(reschedRes.status).toBe(200);
    const cancelledJobs = store.scheduledAutomationJobs.filter(
      (j) => j.appointmentId === apptId && j.status === 'Cancelled'
    );
    const newPendingJobs = store.scheduledAutomationJobs.filter(
      (j) => j.appointmentId === apptId && j.status === 'Pending'
    );
    expect(cancelledJobs.length).toBe(2);
    expect(newPendingJobs.length).toBe(2);
    expect(store.automationExecutions.some((e) => e.automationId === UUID_RULE_RESCHED)).toBe(true);

    // 3. Cancel appointment -> remaining Pending jobs must become Cancelled
    const cancelRes = await request(app)
      .patch(`/api/v1/appointments/${apptId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'Cancelled' });

    expect(cancelRes.status).toBe(200);
    expect(
      store.scheduledAutomationJobs.filter((j) => j.appointmentId === apptId && j.status === 'Pending').length
    ).toBe(0);
    expect(store.automationExecutions.some((e) => e.automationId === UUID_RULE_CANCEL)).toBe(true);

    // 4. Birthday cron check for contact with today's DOB
    const today = new Date();
    store.contacts.push({
      id: '91000000-0000-4000-8000-000000000099',
      customerId: UUID_CUST_1,
      name: 'Birthday Client',
      phone: '+919822223333',
      consentStatus: 'Opted_In',
      dateOfBirth: new Date(Date.UTC(1995, today.getUTCMonth(), today.getUTCDate())),
      deletedAt: null,
    });
    const cronRes = await automationsService.processDueScheduledJobs(today);
    expect(cronRes.birthdaysTriggered).toBe(1);
    expect(store.automationExecutions.some((e) => e.automationId === UUID_RULE_BIRTHDAY)).toBe(true);
  });

  it('authenticates client inbound REST API with workspace API key, maps fields, prevents duplicates, and handles appointment/payment events', async () => {
    const keyRes = await request(app)
      .post('/api/v1/external-integrations/api-keys')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'ClinicDesk Prod Key',
        integrationId: '81000000-0000-4000-8000-000000000001',
      });

    expect(keyRes.status).toBe(201);
    const apiKey = keyRes.body.data.apiKey as string;
    expect(apiKey).toMatch(/^wcrm_live_/);

    // Reject missing/invalid key
    const unauth = await request(app).post('/api/v1/ingest/events').send({});
    expect(unauth.status).toBe(401);

    const futureDate = new Date(Date.now() + 72 * 3600 * 1000).toISOString().slice(0, 10);

    // Ingest appointment.booked using mapped field names (fullName -> name, mobileNo -> phone)
    const eventPayload = {
      externalEventId: 'evt-clinic-1001',
      eventType: 'appointment.booked',
      data: {
        fullName: 'Ananya Verma',
        mobileNo: '919833334444',
        appointmentType: 'Root Canal',
        externalAppointmentId: 'ext-appt-501',
        scheduledDate: futureDate,
        scheduledTime: '11:30',
      },
    };

    const first = await request(app)
      .post('/api/v1/ingest/events')
      .set('x-api-key', apiKey)
      .send(eventPayload);

    expect(first.status).toBe(201);
    expect(first.body.data.duplicate).toBe(false);
    expect(store.contacts.length).toBe(1);
    expect(store.appointments.length).toBe(1);
    expect(store.externalSyncLogs.length).toBe(1);

    // Duplicate replay -> must NOT create second appointment or re-trigger automation
    const replay = await request(app)
      .post('/api/v1/ingest/events')
      .set('x-api-key', apiKey)
      .send(eventPayload);

    expect(replay.status).toBe(200);
    expect(replay.body.data.duplicate).toBe(true);
    expect(store.appointments.length).toBe(1);

    // Ingest payment.due & payment.received
    const payDueRes = await request(app)
      .post('/api/v1/ingest/events')
      .set('x-api-key', apiKey)
      .send({
        externalEventId: 'evt-clinic-1002',
        eventType: 'payment.due',
        data: {
          fullName: 'Ananya Verma',
          mobileNo: '919833334444',
          invoiceNumber: 'INV-EXT-501',
          totalAmount: 1500,
          currency: 'INR',
        },
      });
    expect(payDueRes.status).toBe(201);
    expect(store.automationExecutions.some((e) => e.automationId === UUID_RULE_PAY_DUE)).toBe(true);

    const payRcvRes = await request(app)
      .post('/api/v1/ingest/events')
      .set('x-api-key', apiKey)
      .send({
        externalEventId: 'evt-clinic-1003',
        eventType: 'payment.received',
        data: {
          fullName: 'Ananya Verma',
          mobileNo: '919833334444',
          invoiceNumber: 'INV-EXT-501',
          amount: 1500,
          currency: 'INR',
        },
      });
    expect(payRcvRes.status).toBe(201);
    expect(store.paymentInvoices[0].status).toBe('Paid');
    expect(store.automationExecutions.some((e) => e.automationId === UUID_RULE_PAY_RCV)).toBe(true);
  });

  it('supports Google Ads lead webhook, Contacts bulk CSV import, and Unified /reports/overview', async () => {
    const gadsRes = await request(app)
      .post(`/api/v1/ingest/google-ads/${UUID_CUST_1}`)
      .send({
        lead_id: 'gads-991',
        google_key: 'gads-secret-key',
        user_column_data: [
          { column_id: 'FULL_NAME', string_value: 'Vikram Patel' },
          { column_id: 'PHONE_NUMBER', string_value: '+919844445555' },
          { column_id: 'EMAIL', string_value: 'vikram@example.com' },
        ],
      });
    expect(gadsRes.status).toBe(201);
    expect(gadsRes.body.data.source).toBe('Google Ads');

    const importRes = await request(app)
      .post('/api/v1/contacts/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        contacts: [
          { name: 'Bulk One', phone: '+919855556666', label: 'VIP' },
          { name: 'Vikram Updated', phone: '+919844445555', label: 'Lead' },
        ],
      });
    expect(importRes.status).toBe(201);
    expect(importRes.body.data.imported).toBe(1);
    expect(importRes.body.data.updated).toBe(1);

    const reportRes = await request(app)
      .get('/api/v1/reports/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(reportRes.status).toBe(200);
    expect(reportRes.body.data.messageUsage).toBeDefined();
    expect(reportRes.body.data.campaigns).toBeDefined();
    expect(reportRes.body.data.automations).toBeDefined();
    expect(reportRes.body.data.leadSources.length).toBeGreaterThan(0);
  });
});
