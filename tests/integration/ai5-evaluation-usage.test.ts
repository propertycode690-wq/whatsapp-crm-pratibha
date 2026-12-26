import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { resetInMemoryRateLimiters } from '../../src/middleware/rateLimit';
import { AiAgentService } from '../../src/modules/ai-agent/aiAgent.service';
import {
  aggregateUsage,
  DEFAULT_DISCLOSURE_TEXT,
  monthBoundsUtc,
  normalizeForMatch,
  parseUsageDetails,
  resolveDisclosure,
  scoreEvalCase,
  summarizeEvaluation,
  type EvalCaseResult,
} from '../../src/modules/ai-agent/aiEvaluation';
import { AiProviderRegistry } from '../../src/modules/ai-agent/providers/aiProvider.registry';

const CUST_1 = '11111111-1111-4111-8111-111111111111';
const CUST_2 = '22222222-2222-4222-8222-222222222222';
const ADMIN_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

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

// ---------------------------------------------------------------------------
// Pure scoring / aggregation
// ---------------------------------------------------------------------------
describe('AI-5 scoring', () => {
  it('normalises numbers with thousands separators and punctuation', () => {
    expect(normalizeForMatch('Costs INR 3,500.')).toBe('costs inr 3500');
    expect(normalizeForMatch('9am-7pm, Mon–Sat!')).toContain('9am-7pm');
  });

  it('passes when key facts of the expected answer appear and fails when a number is wrong', () => {
    const c = { question: 'price?', expectedAnswer: 'A dental checkup costs INR 500 and includes X-ray' };
    const ok = scoreEvalCase(c, 'Our Dental Checkup is INR 500 and it includes an X-ray.', false);
    expect(ok.passed).toBe(true);
    expect(ok.score).toBeCloseTo(6 / 7, 3); // 'costs' is worded differently; 6 of 7 key facts matched, number intact

    const wrongNumber = scoreEvalCase(c, 'A dental checkup costs INR 800 and includes X-ray.', false);
    expect(wrongNumber.passed).toBe(false);
    expect(wrongNumber.checks[0]!.detail).toContain('500');

    const unrelated = scoreEvalCase(c, 'We are open on weekdays.', false);
    expect(unrelated.passed).toBe(false);
    expect(unrelated.score).toBeLessThan(0.6);
  });

  it('checks mustInclude, mustNotInclude and expectHandover independently', () => {
    expect(scoreEvalCase({ question: 'q', mustInclude: ['9am', 'Saturday'] }, 'Open 9AM to 7pm, Monday to Saturday', false).passed).toBe(true);
    const missing = scoreEvalCase({ question: 'q', mustInclude: ['Sunday'] }, 'Open Monday to Saturday', false);
    expect(missing.passed).toBe(false);
    expect(missing.checks[0]!.detail).toContain('Sunday');
    expect(scoreEvalCase({ question: 'q', mustNotInclude: ['discount'] }, 'We offer a 20% discount', false).passed).toBe(false);
    expect(scoreEvalCase({ question: 'q', mustNotInclude: ['discount'] }, 'No offers right now', false).passed).toBe(true);
    expect(scoreEvalCase({ question: 'q', expectHandover: true }, 'Connecting you to a human', true).passed).toBe(true);
    expect(scoreEvalCase({ question: 'q', expectHandover: true }, 'I can help', false).passed).toBe(false);
    expect(scoreEvalCase({ question: 'q', expectHandover: false }, 'I can help', false).passed).toBe(true);
  });

  it('combines checks: every check must pass and the score is the mean', () => {
    const s = scoreEvalCase({ question: 'q', mustInclude: ['alpha'], mustNotInclude: ['beta'] }, 'alpha beta', false);
    expect(s.passed).toBe(false);
    expect(s.score).toBe(0.5);
  });
});

describe('AI-5 accuracy summary', () => {
  const mk = (n: number, status: EvalCaseResult['status']): EvalCaseResult[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `${status}-${i}`, question: 'q', status, score: status === 'passed' ? 1 : 0, reply: 'r', checks: [],
      promptTokens: 100, completionTokens: 20, costUsd: 0.0001,
    }));

  it('computes real accuracy and never claims the target without a representative sample', () => {
    const small = summarizeEvaluation([...mk(9, 'passed'), ...mk(1, 'failed')]);
    expect(small.accuracy).toBe(0.9);
    expect(small.targetStatus).toBe('unverified');
    expect(small.targetNote).toMatch(/unverified/);

    const met = summarizeEvaluation([...mk(18, 'passed'), ...mk(2, 'failed')]);
    expect(met.completed).toBe(20);
    expect(met.accuracy).toBe(0.9);
    expect(met.targetStatus).toBe('met');

    const notMet = summarizeEvaluation([...mk(17, 'passed'), ...mk(3, 'failed')]);
    expect(notMet.accuracy).toBe(0.85);
    expect(notMet.targetStatus).toBe('not_met');
  });

  it('excludes errored and skipped cases from the accuracy denominator and sums tokens/cost', () => {
    const s = summarizeEvaluation([...mk(3, 'passed'), ...mk(1, 'failed'), ...mk(2, 'error'), ...mk(4, 'skipped')]);
    expect(s).toMatchObject({ total: 10, completed: 4, passed: 3, failed: 1, errored: 2, skipped: 4, accuracy: 0.75 });
    expect(s.promptTokens).toBe(1000);
    expect(s.completionTokens).toBe(200);
    expect(s.costUsd).toBe(0.001);
    expect(summarizeEvaluation([]).accuracy).toBeNull();
    expect(summarizeEvaluation(mk(2, 'skipped')).targetStatus).toBe('unverified');
  });
});

describe('AI-5 usage aggregation', () => {
  const row = (activityType: string, details: string, cost: number | null, iso: string) => ({
    activityType, provider: 'chatgpt', details, status: 'Success', tokenCostUsd: cost, createdAt: new Date(iso),
  });

  it('parses WhatsApp, Telegram and legacy log details', () => {
    expect(parseUsageDetails('Model: gpt-4o-mini | Tokens: 120+30')).toEqual({ model: 'gpt-4o-mini', promptTokens: 120, completionTokens: 30 });
    expect(parseUsageDetails('Telegram (gpt-4o) | Tokens: 5+6')).toEqual({ model: 'gpt-4o', promptTokens: 5, completionTokens: 6 });
    expect(parseUsageDetails('Missing API key for provider chatgpt')).toBeNull();
  });

  it('aggregates exact token and cost totals by activity, model and day', () => {
    const agg = aggregateUsage([
      row('AutoReply', 'Model: gpt-4o-mini | Tokens: 1000+200', 0.0003, '2026-12-01T10:00:00Z'),
      row('AutoReply', 'Model: gpt-4o-mini | Tokens: 500+100', 0.0001, '2026-12-01T12:00:00Z'),
      row('PromptTest', 'Model: gpt-4o | Tokens: 200+50', 0.0002, '2026-12-02T09:00:00Z'),
      row('AutoReplySkipped', 'Missing API key', 0, '2026-12-02T09:30:00Z'),
      row('EvaluationRun', 'Evaluation: 1/2', 0, '2026-12-02T09:40:00Z'),
    ]);
    expect(agg.requests).toBe(3);
    expect(agg.promptTokens).toBe(1700);
    expect(agg.completionTokens).toBe(350);
    expect(agg.totalTokens).toBe(2050);
    expect(agg.costUsd).toBe(0.0006);
    expect(agg.averageCostPerRequestUsd).toBe(0.0002);
    expect(agg.byActivity.find((a) => a.activityType === 'AutoReply')).toMatchObject({ requests: 2, promptTokens: 1500, costUsd: 0.0004 });
    expect(agg.byModel.map((m) => m.model).sort()).toEqual(['gpt-4o', 'gpt-4o-mini']);
    expect(agg.byDay).toEqual([
      { date: '2026-12-01', requests: 2, costUsd: 0.0004 },
      { date: '2026-12-02', requests: 1, costUsd: 0.0002 },
    ]);
  });

  it('computes UTC month bounds', () => {
    const { start, end, label } = monthBoundsUtc('2026-12');
    expect(start.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(end.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(label).toBe('2026-12');
  });
});

describe('AI-5 disclosure config', () => {
  it('uses the existing disclosuresEnabled / disclosureBannerText keys with safe defaults', () => {
    expect(resolveDisclosure(null)).toEqual({ enabled: true, text: DEFAULT_DISCLOSURE_TEXT });
    expect(resolveDisclosure({ disclosuresEnabled: false, disclosureBannerText: ' Bot here ' })).toEqual({ enabled: false, text: 'Bot here' });
    expect(resolveDisclosure({ disclosureBannerText: '   ' }).text).toBe(DEFAULT_DISCLOSURE_TEXT);
  });
});

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------
let clock = 1_700_000_000_000;
function createMockPrisma() {
  const hooks = { readDelayMs: 0 };
  const configs = new Map<string, Record<string, any>>();
  const logs: Array<Record<string, any>> = [];
  const knowledge: Array<Record<string, any>> = [
    { id: 'kb1', customerId: CUST_1, type: 'pricing', title: 'Checkup', content: 'Dental Checkup costs INR 500 and includes X-ray.', deletedAt: null, createdAt: new Date() },
  ];
  const defaults = (customerId: string) => ({
    id: `cfg-${customerId}`, customerId, agentEnabled: true, automationEnabled: false, selectedProvider: 'chatgpt',
    autoFallbackEnabled: false, fallbackProvider: null, monthlySpendCapUsd: '50.0000', systemInstructions: null,
    settings: null, updatedAt: new Date(++clock),
  });
  configs.set(CUST_1, defaults(CUST_1));
  configs.set(CUST_2, defaults(CUST_2));
  const pick = (rec: Record<string, any>, select?: Record<string, boolean>) =>
    select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, rec[k]])) : rec;

  const prisma: any = {
    $transaction: async (fn: any) => fn(prisma),
    user: { findFirst: async ({ where }: any) => ({ id: where?.id, customerId: where?.id === ADMIN_1 ? CUST_1 : CUST_2, role: 'CUSTOMER_ADMIN', status: 'Active', deletedAt: null }) },
    customer: { findFirst: async ({ where }: any) => ({ id: where?.id, companyName: 'Apex Clinic', industry: 'Healthcare', status: 'Active' }) },
    aiAgentConfig: {
      findUnique: async ({ where, select }: any) => {
        const rec = configs.get(where.customerId);
        const snapshot = rec ? pick({ ...rec }, select) : null;
        if (hooks.readDelayMs > 0) await new Promise((r) => setTimeout(r, hooks.readDelayMs));
        return snapshot;
      },
      findUniqueOrThrow: async ({ where, select }: any) => pick(configs.get(where.customerId)!, select),
      create: async ({ data, select }: any) => {
        const rec = { ...defaults(data.customerId), ...data };
        configs.set(data.customerId, rec);
        return pick(rec, select);
      },
      updateMany: async ({ where, data }: any) => {
        const rec = configs.get(where.customerId);
        if (!rec || rec.updatedAt.getTime() !== where.updatedAt.getTime()) return { count: 0 };
        Object.assign(rec, data, { updatedAt: new Date(++clock) });
        return { count: 1 };
      },
      upsert: async ({ where, update, create, select }: any) => {
        const existing = configs.get(where.customerId);
        const rec = existing ? Object.assign(existing, update) : { ...defaults(where.customerId), ...create };
        configs.set(where.customerId, rec);
        return pick(rec, select);
      },
    },
    aiKnowledgeItem: {
      findMany: async ({ where }: any) => knowledge.filter((k) => k.customerId === where.customerId && k.deletedAt === null),
    },
    aiActivityLog: {
      create: async ({ data }: any) => {
        const rec = { id: `log-${logs.length + 1}`, createdAt: new Date(), ...data };
        logs.push(rec);
        return rec;
      },
      findMany: async ({ where }: any) =>
        logs.filter(
          (l) =>
            l.customerId === where.customerId &&
            (!where.createdAt?.gte || l.createdAt >= where.createdAt.gte) &&
            (!where.createdAt?.lt || l.createdAt < where.createdAt.lt)
        ),
      count: async () => 0,
    },
  };
  return { prisma: prisma as PrismaClient, configs, logs, knowledge, hooks };
}

describe('AI-5 endpoints', () => {
  let t1: string;
  let t2: string;
  let m: ReturnType<typeof createMockPrisma>;
  let app: ReturnType<typeof createApp>;
  let openAiMode: { replies: Record<string, string>; promptTokens: number; completionTokens: number; failQuestions: Set<string>; calls: number };

  const token = (sub: string, customerId: string) =>
    signAccessToken({ sub, email: `${sub}@t.test`, role: ACTIVE_ROLES.CUSTOMER_ADMIN, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN, customerId }, env);
  const auth = (r: request.Test, bearer = t1) => r.set('Authorization', `Bearer ${bearer}`);

  beforeEach(() => {
    resetInMemoryRateLimiters();
    t1 = token(ADMIN_1, CUST_1);
    t2 = token(ADMIN_2, CUST_2);
    m = createMockPrisma();
    openAiMode = { replies: {}, promptTokens: 1000, completionTokens: 200, failQuestions: new Set(), calls: 0 };
    const openAiFetch = vi.fn(async (_url: unknown, init: any) => {
      openAiMode.calls += 1;
      const body = JSON.parse(String(init.body));
      const question = body.messages[body.messages.length - 1].content as string;
      if (openAiMode.failQuestions.has(question)) {
        return new Response(JSON.stringify({ error: { message: 'upstream exploded' } }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [{ message: { content: openAiMode.replies[question] ?? 'I am not sure.' } }],
          usage: { prompt_tokens: openAiMode.promptTokens, completion_tokens: openAiMode.completionTokens },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    const service = new AiAgentService(() => m.prisma, env, new AiProviderRegistry('gpt-4o-mini', openAiFetch as any));
    app = createApp({ env, getPrisma: () => m.prisma, aiAgentService: service });
  });

  const cases = [
    { question: 'How much is a checkup?', expectedAnswer: 'Dental Checkup costs INR 500' },
    { question: 'Do you give free parking?', mustInclude: ['parking'] },
    { question: 'Can I talk to a person?', expectHandover: true },
  ];

  it('validates and saves configurable test cases per workspace', async () => {
    const bad = await auth(request(app).put('/api/v1/ai-agent/evaluation/cases')).send({ cases: [{ question: 'no expectation here' }] });
    expect(bad.status).toBe(400);
    const tooMany = await auth(request(app).put('/api/v1/ai-agent/evaluation/cases')).send({
      cases: Array.from({ length: 101 }, (_, i) => ({ question: `question ${i}`, mustInclude: ['x'] })),
    });
    expect(tooMany.status).toBe(400);

    const saved = await auth(request(app).put('/api/v1/ai-agent/evaluation/cases')).send({ cases });
    expect(saved.status).toBe(200);
    expect(saved.body.data.cases).toHaveLength(3);
    expect(saved.body.data.cases.every((c: any) => typeof c.id === 'string')).toBe(true);

    const read = await auth(request(app).get('/api/v1/ai-agent/evaluation'));
    expect(read.body.data.cases).toHaveLength(3);
    expect(read.body.data.lastRun).toBeNull();
    expect(read.body.data.limits).toMatchObject({ targetAccuracy: 0.9, minRepresentativeCases: 20 });

    const other = await auth(request(app).get('/api/v1/ai-agent/evaluation'), t2);
    expect(other.body.data.cases).toHaveLength(0);
  });

  it('runs the saved dataset through the live prompt, scores each case and reports measured accuracy', async () => {
    openAiMode.replies = {
      'How much is a checkup?': 'A Dental Checkup costs INR 500 and includes X-ray.',
      'Do you give free parking?': 'Sorry, I do not have parking details.',
      'Can I talk to a person?': 'Sure, a human will assist you. [HANDOVER_NEEDED]',
    };
    await auth(request(app).put('/api/v1/ai-agent/evaluation/cases')).send({ cases }).expect(200);
    const run = await auth(request(app).post('/api/v1/ai-agent/evaluation/run')).send({});
    expect(run.status).toBe(200);
    const { summary, results } = run.body.data;
    expect(openAiMode.calls).toBe(3);
    expect(results.map((r: any) => r.status)).toEqual(['passed', 'passed', 'passed']);
    expect(summary).toMatchObject({ total: 3, completed: 3, passed: 3, accuracy: 1, targetStatus: 'unverified' });
    expect(summary.targetNote).toMatch(/unverified/);
    expect(summary.promptTokens).toBe(3000);
    expect(summary.completionTokens).toBe(600);
    expect(summary.costUsd).toBeCloseTo(3 * 0.0003, 4);

    // A wrong answer is a failure and lowers the measured accuracy.
    openAiMode.replies['How much is a checkup?'] = 'It costs INR 900.';
    const second = await auth(request(app).post('/api/v1/ai-agent/evaluation/run')).send({});
    expect(second.body.data.summary).toMatchObject({ passed: 2, failed: 1, accuracy: 0.6667 });
    const failed = second.body.data.results.find((r: any) => r.status === 'failed');
    expect(failed.checks[0].detail).toMatch(/Missing/);

    // The latest run is persisted and served; the dataset is untouched.
    const read = await auth(request(app).get('/api/v1/ai-agent/evaluation'));
    expect(read.body.data.lastRun.summary.failed).toBe(1);
    expect(read.body.data.cases).toHaveLength(3);
  });

  it('runs an ad-hoc dataset, rejects empty/oversized runs, and counts provider failures separately', async () => {
    expect((await auth(request(app).post('/api/v1/ai-agent/evaluation/run')).send({})).status).toBe(400); // nothing saved
    const tooMany = Array.from({ length: 26 }, (_, i) => ({ question: `question ${i}`, mustInclude: ['x'] }));
    expect((await auth(request(app).post('/api/v1/ai-agent/evaluation/run')).send({ cases: tooMany })).status).toBe(400);

    openAiMode.replies = { 'Is it open Sunday?': 'We are open on Sunday.' };
    openAiMode.failQuestions.add('Broken question?');
    const run = await auth(request(app).post('/api/v1/ai-agent/evaluation/run')).send({
      cases: [
        { question: 'Is it open Sunday?', mustInclude: ['sunday'] },
        { question: 'Broken question?', mustInclude: ['x'] },
      ],
    });
    expect(run.status).toBe(200);
    expect(run.body.data.summary).toMatchObject({ completed: 1, passed: 1, errored: 1, accuracy: 1 });
    expect(run.body.data.results[1]).toMatchObject({ status: 'error' });
    expect(JSON.stringify(run.body.data)).not.toContain('sk-test');
  });

  it('reports actual token usage and cost from the activity logs, consistent with evaluation runs', async () => {
    openAiMode.replies = { 'How much is a checkup?': 'A Dental Checkup costs INR 500.' };
    await auth(request(app).post('/api/v1/ai-agent/test')).send({ message: 'How much is a checkup?' }).expect(200);
    await auth(request(app).post('/api/v1/ai-agent/evaluation/run')).send({
      cases: [{ question: 'How much is a checkup?', mustInclude: ['500'] }],
    }).expect(200);

    const usage = await auth(request(app).get('/api/v1/ai-agent/usage'));
    expect(usage.status).toBe(200);
    const u = usage.body.data;
    expect(u.totals).toMatchObject({ requests: 2, promptTokens: 2000, completionTokens: 400, totalTokens: 2400 });
    expect(u.totals.costUsd).toBeCloseTo(0.0006, 4);
    expect(u.totals.averageCostPerRequestUsd).toBeCloseTo(0.0003, 5);
    expect(u.byActivity[0]).toMatchObject({ activityType: 'PromptTest', requests: 2 });
    expect(u.byModel[0].model).toBe('gpt-4o-mini');
    expect(u.cap).toMatchObject({ capUsd: 50, enforced: true, reached: false });
    expect(u.cap.remainingUsd).toBeCloseTo(50 - 0.0006, 3);
    expect(u.basis).toMatch(/estimated/i);

    // The evaluation audit row is not double-counted.
    expect(m.logs.filter((l) => l.activityType === 'EvaluationRun').every((l) => Number(l.tokenCostUsd) === 0)).toBe(true);

    // Other workspace sees nothing; invalid month is rejected; an empty month is empty.
    const other = await auth(request(app).get('/api/v1/ai-agent/usage'), t2);
    expect(other.body.data.totals.requests).toBe(0);
    expect((await auth(request(app).get('/api/v1/ai-agent/usage?month=2026-13'))).status).toBe(400);
    const past = await auth(request(app).get('/api/v1/ai-agent/usage?month=2020-01'));
    expect(past.body.data.totals.requests).toBe(0);
  });

  it('enforces monthlySpendCapUsd: stops the evaluation run, blocks the test console, and 0 means unlimited', async () => {
    openAiMode.promptTokens = 1_000_000; // 0.15 USD per call at the estimate rate
    openAiMode.completionTokens = 0;
    m.configs.get(CUST_1)!.monthlySpendCapUsd = '0.2000';

    const run = await auth(request(app).post('/api/v1/ai-agent/evaluation/run')).send({
      cases: Array.from({ length: 4 }, (_, i) => ({ question: `Question number ${i}`, mustInclude: ['not sure'] })),
    });
    expect(run.status).toBe(200);
    expect(run.body.data.results.map((r: any) => r.status)).toEqual(['passed', 'passed', 'skipped', 'skipped']);
    expect(run.body.data.summary).toMatchObject({ completed: 2, skipped: 2, accuracy: 1 });
    expect(run.body.data.results[2].error).toMatch(/spend cap/i);
    expect(openAiMode.calls).toBe(2); // no OpenAI call once the cap is reached

    const blocked = await auth(request(app).post('/api/v1/ai-agent/test')).send({ message: 'hello there' });
    expect(blocked.status).toBe(400);
    expect(blocked.body.error.message).toMatch(/spend cap/i);
    expect(openAiMode.calls).toBe(2);

    const usage = await auth(request(app).get('/api/v1/ai-agent/usage'));
    expect(usage.body.data.cap).toMatchObject({ enforced: true, reached: true, remainingUsd: 0, percentUsed: 100 });

    // Raising the cap re-enables replies; 0 disables the limit.
    await auth(request(app).put('/api/v1/ai-agent')).send({ monthlySpendCapUsd: 100 }).expect(200);
    expect((await auth(request(app).post('/api/v1/ai-agent/test')).send({ message: 'hello again' })).status).toBe(200);
    await auth(request(app).put('/api/v1/ai-agent')).send({ monthlySpendCapUsd: 0 }).expect(200);
    const unlimited = await auth(request(app).get('/api/v1/ai-agent/usage'));
    expect(unlimited.body.data.cap).toMatchObject({ enforced: false, reached: false, remainingUsd: null });
    expect((await auth(request(app).post('/api/v1/ai-agent/test')).send({ message: 'still works' })).status).toBe(200);

    // Spend of another workspace never affects this one's cap.
    expect((await auth(request(app).post('/api/v1/ai-agent/test'), t2).send({ message: 'other tenant' })).status).toBe(200);
  });

  it('exposes disclosure config (defaults and custom) and the test response carries it', async () => {
    const initial = await auth(request(app).get('/api/v1/ai-agent'));
    expect(initial.body.data.config.disclosure).toEqual({ enabled: true, text: DEFAULT_DISCLOSURE_TEXT });

    await auth(request(app).put('/api/v1/ai-agent')).send({
      settings: { disclosuresEnabled: true, disclosureBannerText: 'You are chatting with our AI assistant.' },
    }).expect(200);
    const custom = await auth(request(app).get('/api/v1/ai-agent'));
    expect(custom.body.data.config.disclosure).toEqual({ enabled: true, text: 'You are chatting with our AI assistant.' });

    const test = await auth(request(app).post('/api/v1/ai-agent/test')).send({ message: 'hi' });
    expect(test.body.data.disclosure).toEqual({ enabled: true, text: 'You are chatting with our AI assistant.' });

    await auth(request(app).put('/api/v1/ai-agent')).send({ settings: { disclosuresEnabled: false } }).expect(200);
    const off = await auth(request(app).post('/api/v1/ai-agent/test')).send({ message: 'hi' });
    expect(off.body.data.disclosure.enabled).toBe(false);
    expect(off.body.data.disclosure.text).toBe('You are chatting with our AI assistant.'); // earlier keys preserved by the merge

    const other = await auth(request(app).get('/api/v1/ai-agent'), t2);
    expect(other.body.data.config.disclosure.text).toBe(DEFAULT_DISCLOSURE_TEXT);
  });

  it('merges partial settings saves and protects server-managed evaluation data', async () => {
    await auth(request(app).put('/api/v1/ai-agent/evaluation/cases')).send({ cases }).expect(200);
    await auth(request(app).put('/api/v1/ai-agent')).send({ settings: { tone: 'Friendly', disclosuresEnabled: false } }).expect(200);
    // Another partial save (as the UI does for the spend cap / instructions) must not drop earlier keys or the dataset.
    await auth(request(app).put('/api/v1/ai-agent')).send({ monthlySpendCapUsd: 20, settings: { tone: 'Formal' } }).expect(200);
    // A client cannot overwrite or erase the evaluation blob through settings: rejected outright.
    await auth(request(app).put('/api/v1/ai-agent')).send({ settings: { evaluation: { cases: [] } } }).expect(400);

    const stored = m.configs.get(CUST_1)!.settings;
    expect(stored.tone).toBe('Formal');
    expect(stored.disclosuresEnabled).toBe(false);
    expect(stored.evaluation.cases).toHaveLength(3);

    const read = await auth(request(app).get('/api/v1/ai-agent'));
    expect(read.body.data.config.settings.evaluation).toBeUndefined();
    expect(read.body.data.config.settings.tone).toBe('Formal');
    expect(read.body.data.config.monthlySpendCapUsd).toBe(20);
  });

  it('rejects null, array and oversized settings payloads and leaves stored settings untouched', async () => {
    await auth(request(app).put('/api/v1/ai-agent')).send({ settings: { tone: 'Friendly' } }).expect(200);
    await auth(request(app).put('/api/v1/ai-agent')).send({ settings: null }).expect(400);
    await auth(request(app).put('/api/v1/ai-agent')).send({ settings: [1, 2] }).expect(400);
    await auth(request(app).put('/api/v1/ai-agent')).send({ settings: 'x' }).expect(400);
    await auth(request(app).put('/api/v1/ai-agent')).send({ settings: { blob: 'x'.repeat(25_000) } }).expect(400);
    expect(m.configs.get(CUST_1)!.settings).toEqual({ tone: 'Friendly' });
  });

  it('concurrent settings save + evaluation case save + run lose no updates (compare-and-swap)', async () => {
    openAiMode.replies = { 'How much is a checkup?': 'Dental Checkup costs INR 500' };
    await auth(request(app).put('/api/v1/ai-agent')).send({ settings: { tone: 'Friendly' } }).expect(200);
    m.hooks.readDelayMs = 25; // both writers read the same snapshot before either writes
    const [a, b] = await Promise.all([
      auth(request(app).put('/api/v1/ai-agent')).send({ settings: { tone: 'Formal', extra: 1 } }),
      auth(request(app).put('/api/v1/ai-agent/evaluation/cases')).send({ cases }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    m.hooks.readDelayMs = 0;
    const stored = m.configs.get(CUST_1)!.settings;
    expect(stored.tone).toBe('Formal');
    expect(stored.extra).toBe(1);
    expect(stored.evaluation.cases).toHaveLength(3);

    // an evaluation run racing a settings save keeps both the run and the new setting
    m.hooks.readDelayMs = 25;
    const [c, d] = await Promise.all([
      auth(request(app).post('/api/v1/ai-agent/evaluation/run')).send({}),
      auth(request(app).put('/api/v1/ai-agent')).send({ settings: { tone: 'Casual' } }),
    ]);
    m.hooks.readDelayMs = 0;
    expect(c.status).toBe(200);
    expect(d.status).toBe(200);
    const after = m.configs.get(CUST_1)!.settings;
    expect(after.tone).toBe('Casual');
    expect(after.extra).toBe(1);
    expect(after.evaluation.cases).toHaveLength(3);
    expect(after.evaluation.lastRun).toBeTruthy();
  });

  it('keeps existing test console behaviour (reply, tokens, cost) intact', async () => {
    openAiMode.replies = { 'How much is a checkup?': 'It is INR 500.' };
    const res = await auth(request(app).post('/api/v1/ai-agent/test')).send({ message: 'How much is a checkup?' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ generated: true, reply: 'It is INR 500.', provider: 'chatgpt', promptTokens: 1000, completionTokens: 200, handoverNeeded: false });
    expect(res.body.data.estimatedCostUsd).toBeCloseTo(0.0003, 4);
    const logs = await auth(request(app).get('/api/v1/ai-agent/logs'));
    expect(logs.body.data[0]).toMatchObject({ activityType: 'PromptTest', status: 'Success' });
    expect((await request(app).get('/api/v1/ai-agent/usage')).status).toBe(401);
  });
});
