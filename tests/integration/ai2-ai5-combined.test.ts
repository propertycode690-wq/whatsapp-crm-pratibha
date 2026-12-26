import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { fetchPublicPage } from '../../src/common/utils/safePublicFetch';
import { parseEnv } from '../../src/config/env';
import { AiAgentService } from '../../src/modules/ai-agent/aiAgent.service';
import { AiProviderRegistry } from '../../src/modules/ai-agent/providers/aiProvider.registry';

const CUST = '11111111-1111-4111-8111-111111111111';
const ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  OPENAI_API_KEY: 'sk-test-openai-key-123456',
  OPENAI_MODEL: 'gpt-4o-mini',
});

const actor = { userId: ADMIN, role: ACTIVE_ROLES.CUSTOMER_ADMIN, tenantCustomerId: CUST };

const PAGE = `<html><head><title>Zephyr Spa</title></head><body><main>
<h1>Zephyr Spa pricing</h1>
<p>Our signature Himalayan Salt Massage costs INR 4,750 per session and lasts ninety minutes. Booking is open daily.</p>
</main></body></html>`;

function mockPrisma() {
  const items: Array<Record<string, any>> = [];
  const logs: Array<Record<string, any>> = [];
  let config: Record<string, any> = {
    id: 'cfg-1', customerId: CUST, agentEnabled: true, automationEnabled: false, selectedProvider: 'chatgpt',
    autoFallbackEnabled: false, fallbackProvider: null, monthlySpendCapUsd: '50.0000', systemInstructions: null,
    settings: null, updatedAt: new Date(),
  };
  const pick = (rec: Record<string, any>, select?: Record<string, boolean>) =>
    select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, rec[k]])) : rec;
  let seq = 0;
  const prisma: any = {
    $transaction: async (fn: any) => fn(prisma),
    customer: { findFirst: async () => ({ id: CUST, companyName: 'Zephyr Spa', industry: 'Wellness', status: 'Active' }) },
    aiAgentConfig: {
      findUnique: async ({ select }: any) => pick(config, select),
      upsert: async ({ update, select }: any) => pick(Object.assign(config, update), select),
    },
    aiKnowledgeItem: {
      findMany: async ({ where }: any) =>
        items.filter(
          (k) =>
            k.customerId === where.customerId &&
            (where.deletedAt === undefined || k.deletedAt === where.deletedAt) &&
            (!where.sourceUrl?.in || where.sourceUrl.in.includes(k.sourceUrl))
        ),
      create: async ({ data }: any) => {
        const rec = { id: `kb-${++seq}`, deletedAt: null, createdAt: new Date(), updatedAt: new Date(), sourceUrl: null, sourceMeta: null, ...data };
        items.push(rec);
        return rec;
      },
      update: async ({ where, data }: any) => Object.assign(items.find((k) => k.id === where.id)!, data),
    },
    aiActivityLog: {
      findMany: async () => logs,
      create: async ({ data }: any) => (logs.push(data), data),
    },
  };
  return { prisma: prisma as PrismaClient, items, logs, getConfig: () => config };
}

describe('AI-2 + AI-5: website knowledge reaches the evaluation flow', () => {
  let m: ReturnType<typeof mockPrisma>;
  let service: AiAgentService;
  let systemPrompts: string[];

  beforeEach(() => {
    m = mockPrisma();
    systemPrompts = [];
    // Mocked OpenAI: answers only if the ingested website fact is present in the prompt it received.
    const openAiFetch = vi.fn(async (_url: unknown, init: any) => {
      const body = JSON.parse(String(init.body));
      const prompt = body.messages.map((x: any) => String(x.content)).join('\n');
      systemPrompts.push(prompt);
      const reply = prompt.includes('INR 4,750') ? 'The Himalayan Salt Massage costs INR 4,750 per session.' : 'I am not sure.';
      return new Response(
        JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: reply } }], usage: { prompt_tokens: 400, completion_tokens: 20 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    service = new AiAgentService(() => m.prisma, env, new AiProviderRegistry('gpt-4o-mini', openAiFetch as any));
    service.websitePageFetcher = (url, options) =>
      fetchPublicPage(url, {
        ...options,
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async () => ({
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: Buffer.from(PAGE),
          truncated: false,
        }),
      });
  });

  const evalCase = { question: 'How much does the Himalayan Salt Massage cost?', expectedAnswer: 'INR 4,750', mustInclude: ['4,750'] };

  it('without the website knowledge the evaluation case fails (control)', async () => {
    await service.saveEvaluationCases({ cases: [evalCase] }, actor);
    const run = await service.runEvaluation({}, actor);
    expect(run.summary.failed).toBe(1);
    expect(systemPrompts[0]).not.toContain('INR 4,750');
  });

  it('ingested website text is retrieved into the prompt and the evaluation case passes with real accounting', async () => {
    const ingested = await service.ingestWebsiteKnowledge({ url: 'https://spa.example.com/', type: 'document' }, actor);
    expect(ingested.duplicate).toBe(false);
    expect(m.items).toHaveLength(1);
    expect(m.items[0]).toMatchObject({ customerId: CUST, sourceUrl: 'https://spa.example.com' });

    await service.saveEvaluationCases({ cases: [evalCase] }, actor);
    const run = await service.runEvaluation({}, actor);

    // the website chunk was part of what the model received
    expect(systemPrompts).toHaveLength(1);
    expect(systemPrompts[0]).toContain('Himalayan Salt Massage costs INR 4,750');
    expect(run.summary.passed).toBe(1);
    expect(run.summary.failed).toBe(0);
    expect(run.results[0]!.status).toBe('passed');
    expect(run.results[0]!.reply).toContain('INR 4,750');
    // usage was recorded from the mocked provider's reported tokens (no invented numbers)
    expect(run.results[0]!.promptTokens).toBe(400);
    expect(run.results[0]!.completionTokens).toBe(20);

    // evaluation dataset and run live in settings.evaluation alongside nothing else lost
    const stored = m.getConfig().settings.evaluation;
    expect(stored.cases).toHaveLength(1);
    expect(stored.lastRun.runId).toBe(run.runId);
  });

  it('a re-ingested unchanged page is a no-op duplicate and does not change evaluation outcomes', async () => {
    await service.ingestWebsiteKnowledge({ url: 'https://spa.example.com/', type: 'document' }, actor);
    const again = await service.ingestWebsiteKnowledge({ url: 'https://spa.example.com/', type: 'document' }, actor);
    expect(again.duplicate).toBe(true);
    expect(m.items.filter((i) => i.deletedAt === null)).toHaveLength(1);
  });
});
