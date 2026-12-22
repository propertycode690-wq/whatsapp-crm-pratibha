import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../src/config/env';
import { ChannelsService } from '../../src/modules/channels/channels.service';
import { CustomersService, getMonthlyWhatsAppMessagesUsedMap } from '../../src/modules/customers/customers.service';
import { WalletService } from '../../src/modules/wallet/wallet.service';
import type { MetaGraphClient } from '../../src/common/services/metaGraphClient';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
});

const CUST_1 = '11111111-1111-4111-8111-111111111111';
const CUST_2 = '22222222-2222-4222-8222-222222222222';

describe('Bug Fixes: Monthly WhatsApp Usage Aggregation & Channel Quality/Tier Mapping', () => {
  it('computes monthly outbound WhatsApp messagesSent consistently across CustomersService and WalletService without counting failed/Telegram/other-tenant messages', async () => {
    const now = new Date('2026-12-22T10:00:00.000Z');
    const prevMonth = new Date('2026-11-28T10:00:00.000Z');
    const messages = [
      { id: 'm1', customerId: CUST_1, senderType: 'Agent', isInternalNote: false, status: 'sent', channel: 'WhatsApp', createdAt: now },
      { id: 'm2', customerId: CUST_1, senderType: 'AI', isInternalNote: false, status: 'delivered', channel: 'WhatsApp', createdAt: now },
      { id: 'm3', customerId: CUST_1, senderType: 'Agent', isInternalNote: false, status: 'read', channel: 'WhatsApp', createdAt: now },
      { id: 'm4', customerId: CUST_1, senderType: 'Agent', isInternalNote: false, status: 'failed', channel: 'WhatsApp', createdAt: now },
      { id: 'm5', customerId: CUST_1, senderType: 'Agent', isInternalNote: false, status: 'queued', channel: 'WhatsApp', createdAt: now },
      { id: 'm6', customerId: CUST_1, senderType: 'Agent', isInternalNote: true, status: 'sent', channel: 'WhatsApp', createdAt: now },
      { id: 'm7', customerId: CUST_1, senderType: 'Customer', isInternalNote: false, status: 'delivered', channel: 'WhatsApp', createdAt: now },
      { id: 'm8', customerId: CUST_1, senderType: 'Agent', isInternalNote: false, status: 'sent', channel: 'Telegram', createdAt: now },
      { id: 'm9', customerId: CUST_1, senderType: 'Agent', isInternalNote: false, status: 'sent', channel: 'WhatsApp', createdAt: prevMonth },
      { id: 'm10', customerId: CUST_2, senderType: 'Agent', isInternalNote: false, status: 'sent', channel: 'WhatsApp', createdAt: now },
    ];

    const mockPrisma = {
      customer: {
        findMany: async () => [
          { id: CUST_1, companyName: 'Acme Corp', walletBalance: 245, reservedBalance: 0, monthlySpend: 5, monthlyQuota: 5000 },
        ],
        count: async () => 1,
        findFirst: async ({ where }: { where: { id: string } }) =>
          where.id === CUST_1
            ? {
                id: CUST_1,
                companyName: 'Acme Corp',
                walletBalance: 245,
                reservedBalance: 0,
                monthlySpend: 5,
                monthlyQuota: 5000,
                autoRechargeEnabled: false,
                autoRechargeThreshold: 100,
                autoRechargeAmount: 250,
                monthlySpendCap: 1000,
                autoPauseOnZero: true,
              }
            : null,
      },
      messagePricing: {
        findMany: async () => [],
      },
      message: {
        groupBy: async ({ where }: { where: Record<string, unknown> }) => {
          const customerIds = (where.customerId as { in: string[] }).in;
          const gte = (where.createdAt as { gte: Date }).gte;
          const statuses = (where.status as { in: string[] }).in;
          const senders = (where.senderType as { in: string[] }).in;
          const channel = (where.conversation as { channel: string }).channel;
          const counts = new Map<string, number>();
          for (const m of messages) {
            if (
              customerIds.includes(m.customerId) &&
              senders.includes(m.senderType) &&
              m.isInternalNote === false &&
              statuses.includes(m.status) &&
              m.channel === channel &&
              m.createdAt >= gte
            ) {
              counts.set(m.customerId, (counts.get(m.customerId) ?? 0) + 1);
            }
          }
          return Array.from(counts.entries()).map(([customerId, count]) => ({
            customerId,
            _count: { _all: count },
          }));
        },
      },
    } as unknown as PrismaClient;

    const usageMap = await getMonthlyWhatsAppMessagesUsedMap(mockPrisma, [CUST_1, CUST_2], now);
    expect(usageMap.get(CUST_1)).toBe(3);
    expect(usageMap.get(CUST_2)).toBe(1);

    const customersService = new CustomersService(() => mockPrisma);
    const walletService = new WalletService(() => mockPrisma, testEnv);

    // Note: getMonthlyWhatsAppMessagesUsedMap uses current system date when not passed,
    // so mockPrisma.message.groupBy handles any monthStart <= now if we set createdAt = new Date()
    const liveNow = new Date();
    messages[0].createdAt = liveNow;
    messages[1].createdAt = liveNow;
    messages[2].createdAt = liveNow;

    const custDetail = await customersService.getById(CUST_1);
    const walletSummary = await walletService.getWalletSummary(CUST_1);
    expect(custDetail.messagesSent).toBe(3);
    expect(walletSummary.messagesSent).toBe(3);
    expect(walletSummary.monthlyQuota).toBe(5000);
  });

  it('preserves UNKNOWN quality_rating and TIER_250 messaging_limit_tier without fabricating Green or 10K/day', async () => {
    const channels: Array<Record<string, unknown>> = [];
    const mockPrisma = {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          channelAccount: {
            findFirst: async () => null,
            create: async ({ data }: { data: Record<string, unknown> }) => {
              const row = { id: 'ch-1', ...data };
              channels.push(row);
              return row;
            },
          },
          auditLog: { create: async () => ({}) },
        }),
    } as unknown as PrismaClient;

    const metaClient = {
      exchangeOAuthCode: vi.fn().mockResolvedValue({ access_token: 'tok', token_type: 'bearer' }),
      exchangeLongLivedToken: vi.fn().mockResolvedValue({ access_token: 'tok' }),
      debugToken: vi.fn().mockResolvedValue({
        is_valid: true,
        app_id: testEnv.META_APP_ID,
        scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
        granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['waba-1'] }],
      }),
      getWabaPhoneNumbers: vi.fn().mockResolvedValue([
        {
          id: 'pn-1',
          display_phone_number: '+918920622545',
          verified_name: 'Dorfie Labs',
          quality_rating: 'UNKNOWN',
          messaging_limit_tier: 'TIER_250',
        },
      ]),
      getWabaDetails: vi.fn().mockResolvedValue(null),
      subscribeWabaWebhook: vi.fn().mockResolvedValue({ success: true }),
    } as unknown as MetaGraphClient;

    const service = new ChannelsService(() => mockPrisma, testEnv, metaClient);
    const saved = await service.embeddedSignupWhatsApp(
      CUST_1,
      { code: 'code-123', onboardingMode: 'CLOUD_API' },
      { userId: 'u-1' }
    );
    expect(saved.qualityRating).toBe('UNKNOWN');
    expect(saved.messagingLimit).toBe('TIER_250');
  });
});
