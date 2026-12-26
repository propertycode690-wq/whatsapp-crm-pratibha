import { z } from 'zod';

/**
 * AI-5: deterministic evaluation scoring, usage aggregation and disclosure defaults.
 * No LLM judge is used: scoring is explainable and reproducible from the stored cases.
 */

export const MAX_EVAL_CASES = 100;
export const MAX_EVAL_CASES_PER_RUN = 25;
/** A run is only considered representative of the 90% target with at least this many completed cases. */
export const MIN_REPRESENTATIVE_CASES = 20;
export const TARGET_ACCURACY = 0.9;
export const EXPECTED_ANSWER_PASS_COVERAGE = 0.6;

const textList = z.array(z.string().trim().min(1).max(200)).max(10);

export const evalCaseSchema = z
  .object({
    id: z.string().trim().min(1).max(64).optional(),
    question: z.string().trim().min(2).max(500),
    /** Reference answer. Key facts (numbers and significant words) must appear in the AI reply. */
    expectedAnswer: z.string().trim().min(1).max(1000).optional(),
    /** Phrases that must all appear in the reply (case-insensitive). */
    mustInclude: textList.optional(),
    /** Phrases that must not appear in the reply. */
    mustNotInclude: textList.optional(),
    /** Whether the AI should (true) or should not (false) request a human handover. */
    expectHandover: z.boolean().optional(),
  })
  .strict()
  .refine(
    (c) =>
      Boolean(c.expectedAnswer) ||
      (c.mustInclude?.length ?? 0) > 0 ||
      (c.mustNotInclude?.length ?? 0) > 0 ||
      c.expectHandover !== undefined,
    { message: 'Each test case needs at least one expectation (expectedAnswer, mustInclude, mustNotInclude or expectHandover)' }
  );

export const saveEvalCasesDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    cases: z.array(evalCaseSchema).max(MAX_EVAL_CASES),
  })
  .strict();

export const runEvaluationDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    /** Ad-hoc dataset. When omitted the saved cases are used. */
    cases: z.array(evalCaseSchema).min(1).max(MAX_EVAL_CASES_PER_RUN).optional(),
  })
  .strict();

export const usageQuerySchema = z
  .object({
    customerId: z.string().uuid().optional(),
    month: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'month must be YYYY-MM')
      .optional(),
  })
  .strict();

export type EvalCase = z.infer<typeof evalCaseSchema>;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'was', 'were', 'you', 'your', 'our', 'with', 'that', 'this', 'from', 'have', 'has',
  'will', 'can', 'not', 'but', 'all', 'any', 'its', 'also', 'per', 'out', 'who', 'how', 'what', 'when', 'where',
  'which', 'their', 'there', 'than', 'then', 'into', 'about', 'would', 'could', 'should', 'may', 'might', 'been',
  'being', 'they', 'them', 'these', 'those', 'such', 'only', 'just', 'more', 'most', 'some', 'very', 'including',
]);

export function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^a-z0-9\u0900-\u097f%.\s'-]/gi, ' ')
    .replace(/\.(?!\d)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function keyTokens(expected: string): string[] {
  const seen = new Set<string>();
  for (const raw of normalizeForMatch(expected).split(' ')) {
    const tok = raw.replace(/^[-'.]+|[-'.]+$/g, '');
    if (!tok) continue;
    const isNumeric = /\d/.test(tok);
    if (!isNumeric && (tok.length < 3 || STOPWORDS.has(tok))) continue;
    seen.add(tok);
  }
  return Array.from(seen);
}

function containsToken(haystackNorm: string, token: string): boolean {
  const padded = ` ${haystackNorm} `;
  return padded.includes(` ${token} `) || padded.includes(` ${token}s `) || (token.length >= 5 && padded.includes(token));
}

export interface EvalCheck {
  name: 'expectedAnswer' | 'mustInclude' | 'mustNotInclude' | 'expectHandover';
  passed: boolean;
  score: number;
  detail: string;
}

export interface EvalCaseScore {
  passed: boolean;
  score: number;
  checks: EvalCheck[];
}

export function scoreEvalCase(testCase: EvalCase, reply: string, handoverNeeded: boolean): EvalCaseScore {
  const replyNorm = normalizeForMatch(reply);
  const checks: EvalCheck[] = [];

  if (testCase.expectedAnswer) {
    const tokens = keyTokens(testCase.expectedAnswer);
    const missing = tokens.filter((t) => !containsToken(replyNorm, t));
    const coverage = tokens.length === 0 ? 1 : (tokens.length - missing.length) / tokens.length;
    const missingNumbers = missing.filter((t) => /\d/.test(t));
    const passed = coverage >= EXPECTED_ANSWER_PASS_COVERAGE && missingNumbers.length === 0;
    checks.push({
      name: 'expectedAnswer',
      passed,
      score: Number(coverage.toFixed(4)),
      detail: passed
        ? `Matched ${tokens.length - missing.length}/${tokens.length} key facts`
        : `Missing: ${missing.slice(0, 8).join(', ')}`,
    });
  }

  if (testCase.mustInclude && testCase.mustInclude.length > 0) {
    const missing = testCase.mustInclude.filter((p) => !replyNorm.includes(normalizeForMatch(p)));
    checks.push({
      name: 'mustInclude',
      passed: missing.length === 0,
      score: Number(((testCase.mustInclude.length - missing.length) / testCase.mustInclude.length).toFixed(4)),
      detail: missing.length === 0 ? 'All required phrases present' : `Missing: ${missing.join(', ')}`,
    });
  }

  if (testCase.mustNotInclude && testCase.mustNotInclude.length > 0) {
    const present = testCase.mustNotInclude.filter((p) => replyNorm.includes(normalizeForMatch(p)));
    checks.push({
      name: 'mustNotInclude',
      passed: present.length === 0,
      score: present.length === 0 ? 1 : 0,
      detail: present.length === 0 ? 'No forbidden phrases present' : `Forbidden present: ${present.join(', ')}`,
    });
  }

  if (testCase.expectHandover !== undefined) {
    const passed = testCase.expectHandover === handoverNeeded;
    checks.push({
      name: 'expectHandover',
      passed,
      score: passed ? 1 : 0,
      detail: passed
        ? `Handover ${handoverNeeded ? 'requested' : 'not requested'} as expected`
        : `Expected handover=${testCase.expectHandover}, got ${handoverNeeded}`,
    });
  }

  const score = checks.length === 0 ? 0 : checks.reduce((a, c) => a + c.score, 0) / checks.length;
  return { passed: checks.length > 0 && checks.every((c) => c.passed), score: Number(score.toFixed(4)), checks };
}

export interface EvalCaseResult {
  id: string;
  question: string;
  status: 'passed' | 'failed' | 'error' | 'skipped';
  score: number;
  reply: string | null;
  checks: EvalCheck[];
  error?: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
}

export function summarizeEvaluation(results: EvalCaseResult[]) {
  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  const errored = results.filter((r) => r.status === 'error').length;
  const skipped = results.filter((r) => r.status === 'skipped').length;
  const completed = passed + failed;
  const accuracy = completed === 0 ? null : Number((passed / completed).toFixed(4));
  const representative = completed >= MIN_REPRESENTATIVE_CASES;
  let targetStatus: 'met' | 'not_met' | 'unverified';
  if (accuracy === null || !representative) targetStatus = 'unverified';
  else targetStatus = accuracy >= TARGET_ACCURACY ? 'met' : 'not_met';
  return {
    total: results.length,
    completed,
    passed,
    failed,
    errored,
    skipped,
    accuracy,
    averageScore: completed === 0 ? null : Number((results.filter((r) => r.status === 'passed' || r.status === 'failed').reduce((a, r) => a + r.score, 0) / completed).toFixed(4)),
    targetAccuracy: TARGET_ACCURACY,
    minRepresentativeCases: MIN_REPRESENTATIVE_CASES,
    targetStatus,
    targetNote:
      targetStatus === 'unverified'
        ? accuracy === null
          ? 'No completed test cases: the 90% target is unverified.'
          : `Only ${completed} completed case(s); at least ${MIN_REPRESENTATIVE_CASES} representative cases are needed, so the 90% target is unverified.`
        : targetStatus === 'met'
          ? `Measured accuracy ${(accuracy! * 100).toFixed(1)}% meets the 90% target on this dataset.`
          : `Measured accuracy ${(accuracy! * 100).toFixed(1)}% is below the 90% target on this dataset.`,
    promptTokens: results.reduce((a, r) => a + r.promptTokens, 0),
    completionTokens: results.reduce((a, r) => a + r.completionTokens, 0),
    costUsd: Number(results.reduce((a, r) => a + r.costUsd, 0).toFixed(4)),
  };
}

// ---------------------------------------------------------------------------
// Usage / cost aggregation (from AiActivityLog rows)
// ---------------------------------------------------------------------------
export interface UsageLogRow {
  activityType: string;
  provider: string;
  details: string;
  status: string;
  tokenCostUsd: unknown;
  createdAt: Date;
}

const TOKENS_RE = /Tokens:\s*(\d+)\s*\+\s*(\d+)/i;
const MODEL_RE = /Model:\s*([^|]+?)\s*(?:\||$)|\(([^)]+)\)\s*\|\s*Tokens:/i;

export function parseUsageDetails(details: string): { model: string | null; promptTokens: number; completionTokens: number } | null {
  const t = TOKENS_RE.exec(details);
  if (!t) return null;
  const m = MODEL_RE.exec(details);
  return {
    model: (m?.[1] ?? m?.[2] ?? null)?.trim() || null,
    promptTokens: Number(t[1]),
    completionTokens: Number(t[2]),
  };
}

export function monthBoundsUtc(month?: string, now: Date = new Date()): { start: Date; end: Date; label: string } {
  let y = now.getUTCFullYear();
  let mo = now.getUTCMonth();
  if (month) {
    y = Number(month.slice(0, 4));
    mo = Number(month.slice(5, 7)) - 1;
  }
  const start = new Date(Date.UTC(y, mo, 1));
  const end = new Date(Date.UTC(y, mo + 1, 1));
  return { start, end, label: `${y}-${String(mo + 1).padStart(2, '0')}` };
}

export function aggregateUsage(rows: UsageLogRow[]) {
  const byActivity = new Map<string, { requests: number; promptTokens: number; completionTokens: number; costUsd: number }>();
  const byModel = new Map<string, { requests: number; promptTokens: number; completionTokens: number; costUsd: number }>();
  const byDay = new Map<string, { requests: number; costUsd: number }>();
  let requests = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let costUsd = 0;

  const bump = <K extends { requests: number; promptTokens?: number; completionTokens?: number; costUsd: number }>(
    map: Map<string, K>,
    key: string,
    init: () => K,
    usage: { p: number; c: number; cost: number },
    isRequest: boolean
  ) => {
    const cur = map.get(key) ?? init();
    if (isRequest) cur.requests += 1;
    if (cur.promptTokens !== undefined) cur.promptTokens += usage.p;
    if (cur.completionTokens !== undefined) cur.completionTokens += usage.c;
    cur.costUsd += usage.cost;
    map.set(key, cur);
  };

  for (const row of rows) {
    const cost = Number(row.tokenCostUsd ?? 0) || 0;
    const parsed = parseUsageDetails(row.details ?? '');
    costUsd += cost;
    const p = parsed?.promptTokens ?? 0;
    const c = parsed?.completionTokens ?? 0;
    const isRequest = parsed !== null;
    if (isRequest) {
      requests += 1;
      promptTokens += p;
      completionTokens += c;
    }
    const usage = { p, c, cost };
    if (isRequest || cost > 0) {
      bump(byActivity, row.activityType, () => ({ requests: 0, promptTokens: 0, completionTokens: 0, costUsd: 0 }), usage, isRequest);
      bump(byModel, parsed?.model ?? 'unknown', () => ({ requests: 0, promptTokens: 0, completionTokens: 0, costUsd: 0 }), usage, isRequest);
      const day = row.createdAt.toISOString().slice(0, 10);
      bump(byDay, day, () => ({ requests: 0, costUsd: 0 }), usage, isRequest);
    }
  }

  const round = (n: number) => Number(n.toFixed(4));
  return {
    requests,
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    costUsd: round(costUsd),
    averageCostPerRequestUsd: requests === 0 ? 0 : Number((costUsd / requests).toFixed(6)),
    byActivity: Array.from(byActivity, ([activityType, v]) => ({ activityType, ...v, costUsd: round(v.costUsd) })).sort((a, b) => b.costUsd - a.costUsd),
    byModel: Array.from(byModel, ([model, v]) => ({ model, ...v, costUsd: round(v.costUsd) })).sort((a, b) => b.costUsd - a.costUsd),
    byDay: Array.from(byDay, ([date, v]) => ({ date, ...v, costUsd: round(v.costUsd) })).sort((a, b) => a.date.localeCompare(b.date)),
  };
}

// ---------------------------------------------------------------------------
// Disclosure (existing config keys: settings.disclosuresEnabled / settings.disclosureBannerText)
// ---------------------------------------------------------------------------
export const DEFAULT_DISCLOSURE_TEXT =
  'AI Disclosure: You are chatting with an automated AI assistant. Complex medical, legal, or regulatory cases are escalated to a human specialist.';

export function resolveDisclosure(settings: unknown): { enabled: boolean; text: string } {
  const s = settings && typeof settings === 'object' ? (settings as Record<string, unknown>) : {};
  const text =
    typeof s.disclosureBannerText === 'string' && s.disclosureBannerText.trim()
      ? s.disclosureBannerText.trim()
      : DEFAULT_DISCLOSURE_TEXT;
  return { enabled: s.disclosuresEnabled !== false, text };
}
