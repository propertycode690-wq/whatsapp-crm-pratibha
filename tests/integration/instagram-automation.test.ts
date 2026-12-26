import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MetaGraphError } from '../../src/common/services/metaGraphClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { parseExplicitConsent } from '../../src/modules/ingest/ingest.service';
import {
  DM_WINDOW_MS,
  InstagramService,
  MAX_EVENT_ATTEMPTS,
  PRIVATE_REPLY_WINDOW_MS,
  classifyInstagramError,
  keywordMatches,
} from '../../src/modules/instagram/instagram.service';
import {
  buildWhatsAppLink,
  renderReplyWithWhatsAppLink,
  validateReplyLinks,
} from '../../src/modules/instagram/whatsappLink';
import { LeadAssignmentService } from '../../src/modules/leads/leadAssignment.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars!!',
});

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const BIZ_A = '15550100100';
type Row = Record<string, any>;
let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

const matches = (row: Row, where: Row = {}): boolean =>
  Object.entries(where).every(([k, v]) => {
    if (v === undefined) return true;
    if (k === 'OR') return (v as Row[]).some((w) => matches(row, w));
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('gt' in v) return row[k] != null && row[k] > v.gt;
      if ('not' in v) return row[k] !== v.not;
      if ('in' in v) return v.in.includes(row[k]);
      if ('dashboardTier' in v) return true;
      return true;
    }
    return (row[k] ?? null) === v || row[k] === v;
  });

function createDb() {
  const token = (t: string) => ({ encrypted: encryptSecret(JSON.stringify({ accessToken: t }), env) });
  const leadSources: Row[] = [
    { id: 'ls-a', customerId: A, sourceKey: 'meta_ads', enabled: true, externalAccountId: 'page-A', metadata: { instagramAccountId: 'ig-A' }, credentialsEncrypted: token('TOK_A'), fieldMapping: null, receivedCount: 0 },
    { id: 'ls-b', customerId: B, sourceKey: 'meta_ads', enabled: true, externalAccountId: 'page-B', metadata: { instagramAccountId: 'ig-B' }, credentialsEncrypted: token('TOK_B'), fieldMapping: null, receivedCount: 0 },
  ];
  const rules: Row[] = [];
  const logs: Row[] = [];
  const leads: Row[] = [];
  const users: Row[] = [];
  const notifications: Row[] = [];
  let chain: Promise<unknown> = Promise.resolve();

  const db: Row = {
    leadSources, rules, logs, leads, users, notifications,
    leadSource: {
      findMany: async ({ where }: Row) => leadSources.filter((s) => matches(s, where)),
      update: async ({ where, data }: Row) => {
        const s = leadSources.find((x) => x.id === where.id)!;
        if (data.receivedCount?.increment) s.receivedCount += data.receivedCount.increment;
        return s;
      },
    },
    instagramCommentRule: { findMany: async ({ where }: Row) => rules.filter((r) => matches(r, where)) },
    instagramCommentLog: {
      create: async ({ data }: Row) => {
        if (data.eventKey && logs.some((l) => l.customerId === data.customerId && l.eventKey === data.eventKey)) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        const row = { id: uid(), guardrailExpiresAt: null, publicReplyId: null, attempts: 0, createdAt: new Date(), updatedAt: new Date(), ...data };
        logs.push(row);
        return row;
      },
      findFirst: async ({ where }: Row) => logs.find((l) => matches(l, where)) ?? null,
      update: async ({ where, data }: Row) => Object.assign(logs.find((l) => l.id === where.id)!, data, { updatedAt: new Date() }),
      updateMany: async ({ where, data }: Row) => {
        const hit = logs.filter((l) => matches(l, where));
        for (const l of hit) {
          const { attempts, ...rest } = data;
          Object.assign(l, rest, { updatedAt: new Date() });
          if (attempts?.increment) l.attempts += attempts.increment;
        }
        return { count: hit.length };
      },
    },
    channelAccount: {
      findFirst: async ({ where }: Row) =>
        where.customerId === A ? { phoneOrUsername: '+1 555 010 0100' } : null,
    },
    customer: { findFirst: async () => ({ whatsappNumber: null }) },
    lead: {
      findFirst: async ({ where }: Row) => leads.find((l) => matches(l, where) && !l.deletedAt) ?? null,
      count: async ({ where }: Row) => leads.filter((l) => matches(l, where)).length,
      updateMany: async ({ where, data }: Row) => {
        const hit = leads.filter((l) => l.id === where.id && l.customerId === where.customerId && l.assignedTo === where.assignedTo);
        hit.forEach((l) => Object.assign(l, data));
        return { count: hit.length };
      },
    },
    user: {
      findMany: async ({ where }: Row) =>
        users
          .filter((u) => u.customerId === where.customerId && u.status === where.status && !u.deletedAt && u.tier === 'AGENT')
          .sort((x, y) => String(x.id).localeCompare(String(y.id)))
          .map((u) => ({ id: u.id })),
    },
    notification: { create: async ({ data }: Row) => (notifications.push(data), data) },
    $transaction: (fn: (tx: Row) => Promise<unknown>) => {
      const run = chain.then(() => fn(db));
      chain = run.catch(() => undefined);
      return run;
    },
  };
  return db;
}

const prismaOf = (db: Row) => db as unknown as PrismaClient;

function makeMeta() {
  return {
    replyToInstagramComment: vi.fn().mockResolvedValue({ id: 'pub-1' }),
    sendInstagramPrivateReply: vi.fn().mockResolvedValue({ message_id: 'm1' }),
    sendInstagramDirectMessage: vi.fn().mockResolvedValue({ message_id: 'm2' }),
    fetchMetaLeadGenDetails: vi.fn(),
  };
}

function addRule(db: Row, over: Row = {}) {
  const rule = {
    id: uid(), customerId: A, keyword: 'price', publicReply: 'Check your DMs!', privateReply: 'Chat with us: {{whatsapp_link}}',
    trigger: 'comment', enabled: true, createdAt: new Date(Date.now() - 1000), ...over,
  };
  db.rules.push(rule);
  return rule;
}

const comment = (over: Row = {}) => ({
  igAccountId: 'ig-A', commentId: 'c1', mediaId: 'media-1', commenterUsername: 'buyer', commenterId: 'u-1', text: 'What is the PRICE?', ...over,
});
const dm = (over: Row = {}) => ({ igAccountId: 'ig-A', senderId: 'user-1', messageId: 'mid-1', text: 'send me the price list', timestamp: new Date(), ...over });

describe('WhatsApp link validation', () => {
  it('builds a canonical wa.me link and expands the placeholder with the workspace number', () => {
    expect(buildWhatsAppLink('+1 (555) 010-0100')).toBe(`https://wa.me/${BIZ_A}`);
    expect(buildWhatsAppLink(BIZ_A, 'Hi, price?')).toBe(`https://wa.me/${BIZ_A}?text=Hi%2C%20price%3F`);
    const r = renderReplyWithWhatsAppLink('Chat: {{whatsapp_link|Hello there}}', BIZ_A);
    expect(r).toEqual({ ok: true, text: `Chat: https://wa.me/${BIZ_A}?text=Hello%20there` });
  });

  it('accepts only links to the configured business number', () => {
    expect(validateReplyLinks(`Chat https://wa.me/${BIZ_A}`, BIZ_A).ok).toBe(true);
    expect(validateReplyLinks(`Chat https://api.whatsapp.com/send?phone=${BIZ_A}`, BIZ_A).ok).toBe(true);
    expect(validateReplyLinks('Chat https://wa.me/15559999999', BIZ_A).ok).toBe(false); // different number
    expect(validateReplyLinks(`Chat https://wa.me/${BIZ_A}`, null).ok).toBe(false); // no configured number
  });

  it('rejects malformed, lookalike and unsafe URLs', () => {
    const bad = [
      'http://wa.me/15550100100',
      'https://wa.me.evil.com/15550100100',
      'https://evilwhatsapp.com/send?phone=15550100100',
      'https://user:pw@wa.me/15550100100',
      'https://wa.me:8443/15550100100',
      'https://wa.me/15550100100/extra',
      'https://wa.me/abc',
      'https://wa.me/15550100100?redirect=http://evil.com',
      'javascript:alert(1)',
      'ftp://files.example.com/x',
    ];
    for (const url of bad) {
      expect(validateReplyLinks(`Click ${url}`, BIZ_A).ok, url).toBe(false);
    }
    expect(validateReplyLinks('See https://example.com/pricing', BIZ_A).ok).toBe(true);
  });

  it('refuses to expand the placeholder without a configured number', () => {
    expect(renderReplyWithWhatsAppLink('Chat {{whatsapp_link}}', null).ok).toBe(false);
  });
});

describe('keyword matching and error classification', () => {
  it('matches whole words case-insensitively', () => {
    expect(keywordMatches('How much is the PRICE?', 'price')).toBe(true);
    expect(keywordMatches('priceless', 'price')).toBe(false);
    expect(keywordMatches('quote me please', 'quote me')).toBe(true);
  });
  it('classifies Graph errors', () => {
    expect(classifyInstagramError(new MetaGraphError('x', 500))).toBe('retryable');
    expect(classifyInstagramError(new MetaGraphError('x', 429))).toBe('retryable');
    expect(classifyInstagramError(new MetaGraphError('x', 400, 10))).toBe('permission');
    expect(classifyInstagramError(new MetaGraphError('x', 400, 190))).toBe('permission');
    expect(classifyInstagramError(new MetaGraphError('x', 400, 100))).toBe('permanent');
    expect(classifyInstagramError(new Error('ECONNRESET'))).toBe('retryable');
  });
});

describe('Instagram comment automation', () => {
  let db: Row;
  let meta: ReturnType<typeof makeMeta>;
  let svc: InstagramService;
  beforeEach(() => {
    seq = 0;
    db = createDb();
    meta = makeMeta();
    svc = new InstagramService(() => prismaOf(db), env, meta as never);
    addRule(db);
  });

  it('replies publicly and privately (with a validated wa.me link) and logs the outcome', async () => {
    expect(await svc.handleComment(comment())).toBe('replied');
    expect(meta.replyToInstagramComment).toHaveBeenCalledWith({ commentId: 'c1', message: 'Check your DMs!', pageAccessToken: 'TOK_A' });
    expect(meta.sendInstagramPrivateReply).toHaveBeenCalledWith(
      expect.objectContaining({ igAccountId: 'ig-A', commentId: 'c1', message: `Chat with us: https://wa.me/${BIZ_A}`, pageAccessToken: 'TOK_A' })
    );
    expect(db.logs[0]).toMatchObject({ customerId: A, status: 'Replied', eventKey: 'comment:c1', attempts: 1 });
    expect(db.logs[0].guardrailExpiresAt).toBeInstanceOf(Date);
  });

  it('ignores comments without a keyword match and the business\'s own comments', async () => {
    expect(await svc.handleComment(comment({ text: 'priceless photo!' }))).toBe('ignored');
    expect(await svc.handleComment(comment({ commenterId: 'ig-A' }))).toBe('ignored');
    expect(meta.sendInstagramPrivateReply).not.toHaveBeenCalled();
    expect(db.logs).toHaveLength(0);
  });

  it('never replies twice to a repeated webhook event, even when delivered concurrently', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => svc.handleComment(comment())));
    expect(results.filter((r) => r === 'replied')).toHaveLength(1);
    expect(results.filter((r) => r === 'duplicate')).toHaveLength(4);
    expect(meta.sendInstagramPrivateReply).toHaveBeenCalledTimes(1);
    expect(meta.replyToInstagramComment).toHaveBeenCalledTimes(1);
    expect(await svc.handleComment(comment())).toBe('duplicate'); // and later redelivery
    expect(db.logs).toHaveLength(1);
  });

  it('enforces the 7-day private-reply window', async () => {
    const eightDays = new Date(Date.now() - PRIVATE_REPLY_WINDOW_MS - 3_600_000);
    expect(await svc.handleComment(comment({ commentCreatedAt: eightDays }))).toBe('skipped:window_expired');
    expect(meta.sendInstagramPrivateReply).not.toHaveBeenCalled();
    expect(db.logs[0].status).toMatch(/7-day/);

    const sixDays = new Date(Date.now() - PRIVATE_REPLY_WINDOW_MS + 24 * 3_600_000);
    expect(await svc.handleComment(comment({ commentId: 'c2', commenterUsername: 'other', commentCreatedAt: sixDays }))).toBe('replied');
  });

  it('applies the per-commenter 24h guardrail to a different comment from the same person', async () => {
    expect(await svc.handleComment(comment())).toBe('replied');
    expect(await svc.handleComment(comment({ commentId: 'c2' }))).toBe('skipped:cooldown');
    expect(await svc.handleComment(comment({ commentId: 'c3', commenterUsername: 'someone_else' }))).toBe('replied');
    expect(meta.sendInstagramPrivateReply).toHaveBeenCalledTimes(2);
  });

  it('retries a transient Graph failure without re-posting the public reply', async () => {
    meta.sendInstagramPrivateReply.mockRejectedValueOnce(new MetaGraphError('server error', 500));
    await expect(svc.handleComment(comment())).rejects.toBeInstanceOf(MetaGraphError);
    expect(db.logs[0].status).toMatch(/^Failed \(retryable\)/);
    expect(db.logs[0].publicReplyId).toBe('pub-1');

    expect(await svc.handleComment(comment())).toBe('replied'); // webhook retry
    expect(meta.replyToInstagramComment).toHaveBeenCalledTimes(1);
    expect(meta.sendInstagramPrivateReply).toHaveBeenCalledTimes(2);
    expect(db.logs).toHaveLength(1);
    expect(db.logs[0]).toMatchObject({ status: 'Replied', attempts: 2 });
  });

  it('gives up after the maximum number of attempts', async () => {
    meta.sendInstagramPrivateReply.mockRejectedValue(new MetaGraphError('server error', 500));
    for (let i = 0; i < MAX_EVENT_ATTEMPTS; i += 1) {
      await expect(svc.handleComment(comment())).rejects.toBeTruthy();
    }
    expect(await svc.handleComment(comment())).toBe('duplicate');
    expect(db.logs[0].status).toMatch(/gave up/);
    expect(meta.sendInstagramPrivateReply).toHaveBeenCalledTimes(MAX_EVENT_ATTEMPTS);
  });

  it('treats missing permissions as a permanent, logged failure (no retry storm)', async () => {
    meta.replyToInstagramComment.mockRejectedValue(new MetaGraphError('(#10) Application does not have permission', 400, 10));
    expect(await svc.handleComment(comment())).toBe('failed:permission');
    expect(db.logs[0].status).toMatch(/^Failed \(permission\)/);
    expect(await svc.handleComment(comment())).toBe('duplicate');
    expect(meta.replyToInstagramComment).toHaveBeenCalledTimes(1);
  });

  it('blocks replies whose WhatsApp link is invalid and sends nothing', async () => {
    db.rules.length = 0;
    addRule(db, { privateReply: 'Chat https://wa.me/15559999999' });
    expect(await svc.handleComment(comment())).toBe('skipped:invalid_link');
    expect(meta.sendInstagramPrivateReply).not.toHaveBeenCalled();
    expect(meta.replyToInstagramComment).not.toHaveBeenCalled();
  });

  it('is tenant-safe: uses only the owning workspace\'s rules and token', async () => {
    addRule(db, { customerId: B, keyword: 'demo', publicReply: null, privateReply: 'B only' });
    expect(await svc.handleComment(comment({ igAccountId: 'ig-B', text: 'price?' }))).toBe('ignored'); // A's rule must not fire for B
    expect(await svc.handleComment(comment({ igAccountId: 'ig-B', commentId: 'cb', text: 'a demo please' }))).toBe('replied');
    expect(meta.sendInstagramPrivateReply).toHaveBeenCalledWith(expect.objectContaining({ message: 'B only', pageAccessToken: 'TOK_B' }));
    expect(db.logs.every((l: Row) => l.customerId === B)).toBe(true);
    // the same comment id in two workspaces does not collide
    expect(await svc.handleComment(comment({ commentId: 'cb' }))).toBe('replied');
  });

  it('refuses events for an Instagram account claimed by two workspaces', async () => {
    db.leadSources[1].metadata = { instagramAccountId: 'ig-A' };
    expect(await svc.handleComment(comment())).toBe('ignored');
    expect(meta.sendInstagramPrivateReply).not.toHaveBeenCalled();
  });
});

describe('Instagram DM keyword automation', () => {
  let db: Row;
  let meta: ReturnType<typeof makeMeta>;
  let svc: InstagramService;
  beforeEach(() => {
    seq = 0;
    db = createDb();
    meta = makeMeta();
    svc = new InstagramService(() => prismaOf(db), env, meta as never);
  });

  it('replies to a DM keyword (rule trigger dm/both) and ignores comment-only rules', async () => {
    addRule(db, { trigger: 'comment', keyword: 'price' });
    expect(await svc.handleDirectMessage(dm())).toBe('ignored');
    addRule(db, { trigger: 'dm', keyword: 'price list', privateReply: 'Here: {{whatsapp_link}}' });
    expect(await svc.handleDirectMessage(dm())).toBe('replied');
    expect(meta.sendInstagramDirectMessage).toHaveBeenCalledWith({
      igAccountId: 'ig-A', recipientId: 'user-1', message: `Here: https://wa.me/${BIZ_A}`, pageAccessToken: 'TOK_A',
    });
    expect(db.logs[0]).toMatchObject({ eventType: 'dm', eventKey: 'dm:mid-1', status: 'Replied' });
  });

  it('a "both" rule fires for comments and DMs', async () => {
    addRule(db, { trigger: 'both', keyword: 'price', publicReply: null });
    expect(await svc.handleDirectMessage(dm())).toBe('replied');
    expect(await svc.handleComment(comment())).toBe('replied');
  });

  it('handles repeated DM events and unsupported messages safely', async () => {
    addRule(db, { trigger: 'dm' });
    expect(await svc.handleDirectMessage(dm({ messageId: 'mid-9' }))).toBe('replied');
    expect(await svc.handleDirectMessage(dm({ messageId: 'mid-9' }))).toBe('duplicate');
    expect(meta.sendInstagramDirectMessage).toHaveBeenCalledTimes(1);
    expect(await svc.handleDirectMessage(dm({ messageId: 'mid-10', text: undefined, unsupported: true }))).toBe('ignored');
    expect(await svc.handleDirectMessage(dm({ messageId: 'mid-11', text: '   ' }))).toBe('ignored');
    expect(await svc.handleDirectMessage(dm({ messageId: 'mid-12', senderId: 'ig-A' }))).toBe('ignored');
    expect(meta.sendInstagramDirectMessage).toHaveBeenCalledTimes(1);
  });

  it('respects the 24h messaging window', async () => {
    addRule(db, { trigger: 'dm' });
    const old = new Date(Date.now() - DM_WINDOW_MS - 60_000);
    expect(await svc.handleDirectMessage(dm({ timestamp: old }))).toBe('skipped:window_expired');
    expect(meta.sendInstagramDirectMessage).not.toHaveBeenCalled();
  });

  it('handles permission failures without retrying, and retries transient ones', async () => {
    addRule(db, { trigger: 'dm' });
    meta.sendInstagramDirectMessage.mockRejectedValueOnce(new MetaGraphError('(#200) requires instagram_manage_messages', 400, 200));
    expect(await svc.handleDirectMessage(dm({ messageId: 'p1' }))).toBe('failed:permission');
    expect(await svc.handleDirectMessage(dm({ messageId: 'p1' }))).toBe('duplicate');

    meta.sendInstagramDirectMessage.mockRejectedValueOnce(new MetaGraphError('unavailable', 503));
    await expect(svc.handleDirectMessage(dm({ messageId: 't1' }))).rejects.toBeTruthy();
    expect(await svc.handleDirectMessage(dm({ messageId: 't1' }))).toBe('replied');
  });

  it('is tenant-safe', async () => {
    addRule(db, { trigger: 'dm', customerId: A });
    expect(await svc.handleDirectMessage(dm({ igAccountId: 'ig-B' }))).toBe('ignored');
    expect(meta.sendInstagramDirectMessage).not.toHaveBeenCalled();
  });
});

describe('Instagram webhook parsing', () => {
  const makeWebhooks = () => {
    const ws = new WebhooksService(() => ({}) as PrismaClient, env);
    const comments: Row[] = [];
    const messages: Row[] = [];
    ws.setInstagramCommentHandler(async (p) => void comments.push(p));
    ws.setInstagramMessageHandler(async (p) => void messages.push(p));
    return { ws, comments, messages };
  };

  it('routes DMs, skips echoes/reads/deletions, and flags attachment-only messages as unsupported', async () => {
    const { ws, messages } = makeWebhooks();
    const res = await ws.processMetaWebhook({
      object: 'instagram',
      entry: [{
        id: 'ig-A',
        messaging: [
          { sender: { id: 'u1' }, recipient: { id: 'ig-A' }, timestamp: 1_700_000_000_000, message: { mid: 'm1', text: 'hello price' } },
          { sender: { id: 'ig-A' }, recipient: { id: 'u1' }, message: { mid: 'm2', text: 'our reply', is_echo: true } },
          { sender: { id: 'u1' }, message: { mid: 'm3', attachments: [{ type: 'image' }] } },
          { sender: { id: 'u1' }, message: { mid: 'm4', text: 'gone', is_deleted: true } },
          { sender: { id: 'u1' } }, // read receipt: no message
          { sender: { id: 'u1' }, message: { text: 'no mid' } }, // malformed
        ],
      }],
    });
    expect(res.processedInstagramMessages).toBe(2);
    expect(messages.map((m) => [m.messageId, m.unsupported])).toEqual([['m1', false], ['m3', true]]);
    expect(messages[0].timestamp).toEqual(new Date(1_700_000_000_000));
  });

  it('passes the comment creation time and commenter id for the 7-day guardrail', async () => {
    const { ws, comments } = makeWebhooks();
    await ws.processMetaWebhook({
      object: 'instagram',
      entry: [{ id: 'ig-A', time: 1_700_000_000, changes: [{ field: 'comments', value: { id: 'c1', text: 'price', from: { id: 'u1', username: 'buyer' }, media: { id: 'm' } } }] }],
    });
    expect(comments[0]).toMatchObject({ commentId: 'c1', commenterId: 'u1', commenterUsername: 'buyer' });
    expect(comments[0].commentCreatedAt).toEqual(new Date(1_700_000_000_000));
  });

  it('re-throws a retryable automation error after processing the rest, so the event is retried', async () => {
    const ws = new WebhooksService(() => ({}) as PrismaClient, env);
    const seen: string[] = [];
    ws.setInstagramMessageHandler(async (p) => {
      seen.push(p.messageId);
      if (p.messageId === 'm1') throw new MetaGraphError('boom', 503);
    });
    await expect(
      ws.processMetaWebhook({
        object: 'instagram',
        entry: [{ id: 'ig-A', messaging: [{ sender: { id: 'u' }, message: { mid: 'm1', text: 'a' } }, { sender: { id: 'u' }, message: { mid: 'm2', text: 'b' } }] }],
      })
    ).rejects.toBeInstanceOf(MetaGraphError);
    expect(seen).toEqual(['m1', 'm2']);
  });

  it('rejects an invalid payload envelope', () => {
    const ws = new WebhooksService(() => ({}) as PrismaClient, env);
    expect(() => ws.validateWebhookEnvelope({ entry: 'nope' })).toThrow(/Invalid Meta webhook payload/);
    expect(() => ws.validateWebhookEnvelope(null)).toThrow();
  });
});

describe('Instagram Lead Ads ingestion', () => {
  let db: Row;
  let meta: ReturnType<typeof makeMeta>;
  let ingest: { processInboundEvent: ReturnType<typeof vi.fn> };
  let svc: InstagramService;
  const details = (over: Row = {}) => ({
    id: 'lg-1', platform: 'ig', form_id: 'f1', ad_id: 'ad1', campaign_id: 'cp1', campaign_name: 'Spring',
    field_data: [
      { name: 'full_name', values: ['Asha Rao'] },
      { name: 'phone_number', values: ['+91 98765 43210'] },
      { name: 'email', values: ['asha@example.com'] },
    ],
    ...over,
  });

  beforeEach(() => {
    seq = 0;
    db = createDb();
    meta = makeMeta();
    ingest = { processInboundEvent: vi.fn().mockResolvedValue({ duplicate: false, summary: { leadCreated: true, leadId: 'lead-1' } }) };
    db.leads.push({ id: 'lead-1', customerId: A, assignedTo: null, name: 'Asha Rao' });
    db.users.push({ id: 'agent-1', customerId: A, status: 'Active', tier: 'AGENT' }, { id: 'agent-2', customerId: A, status: 'Active', tier: 'AGENT' });
    svc = new InstagramService(() => prismaOf(db), env, meta as never, ingest as never);
  });

  it('maps an Instagram lead into the tenant\'s lead pipeline with attribution and the lead.created flow', async () => {
    meta.fetchMetaLeadGenDetails.mockResolvedValue(details());
    expect(await svc.processLeadGen({ pageId: 'page-A', leadgenId: 'lg-1', formId: 'f1' })).toBe('created');
    expect(meta.fetchMetaLeadGenDetails).toHaveBeenCalledWith({ leadgenId: 'lg-1', accessToken: 'TOK_A' });
    expect(ingest.processInboundEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: A,
        leadSourceId: 'ls-a',
        dto: expect.objectContaining({
          externalEventId: 'meta_leadgen_lg-1',
          eventType: 'lead.created', // existing lead.created automation / approved WhatsApp template follow-up
          data: expect.objectContaining({ name: 'Asha Rao', phone: '+919876543210', source: 'Instagram Lead Ads', externalCampaignId: 'cp1' }),
        }),
      })
    );
    expect(db.leadSources[0].receivedCount).toBe(1);
  });

  it('labels Facebook leads separately and skips leads without a valid phone or matching page', async () => {
    meta.fetchMetaLeadGenDetails.mockResolvedValue(details({ platform: 'fb' }));
    await svc.processLeadGen({ pageId: 'page-A', leadgenId: 'lg-2' });
    expect(ingest.processInboundEvent.mock.calls[0]![0].dto.data.source).toBe('Facebook Lead Ads');

    ingest.processInboundEvent.mockClear();
    meta.fetchMetaLeadGenDetails.mockResolvedValue(details({ field_data: [{ name: 'full_name', values: ['No Phone'] }] }));
    expect(await svc.processLeadGen({ pageId: 'page-A', leadgenId: 'lg-3' })).toBe('ignored');
    expect(await svc.processLeadGen({ pageId: 'unknown-page', leadgenId: 'lg-4' })).toBe('ignored');
    expect(await svc.processLeadGen({ leadgenId: 'lg-5' })).toBe('ignored');
    expect(ingest.processInboundEvent).not.toHaveBeenCalled();
  });

  it('is tenant-safe: a page belonging to workspace B ingests only into B with B\'s token', async () => {
    meta.fetchMetaLeadGenDetails.mockResolvedValue(details());
    await svc.processLeadGen({ pageId: 'page-B', leadgenId: 'lg-6' });
    expect(meta.fetchMetaLeadGenDetails).toHaveBeenCalledWith({ leadgenId: 'lg-6', accessToken: 'TOK_B' });
    expect(ingest.processInboundEvent.mock.calls[0]![0].customerId).toBe(B);
  });

  it('propagates Graph failures so the queue retries, and skips redelivered (duplicate) leads', async () => {
    meta.fetchMetaLeadGenDetails.mockRejectedValueOnce(new MetaGraphError('unavailable', 503));
    await expect(svc.processLeadGen({ pageId: 'page-A', leadgenId: 'lg-7' })).rejects.toBeInstanceOf(MetaGraphError);

    meta.fetchMetaLeadGenDetails.mockResolvedValue(details());
    ingest.processInboundEvent.mockResolvedValue({ duplicate: true });
    expect(await svc.processLeadGen({ pageId: 'page-A', leadgenId: 'lg-7' })).toBe('duplicate');
    expect(db.users.length).toBe(2);
    expect(db.leads[0].assignedTo).toBeNull(); // no assignment on a duplicate
  });

  it('persists the form\'s WhatsApp opt-in answer (or leaves the legacy default when absent)', async () => {
    const consentOf = async (extra: Row[]) => {
      ingest.processInboundEvent.mockClear();
      meta.fetchMetaLeadGenDetails.mockResolvedValue(details({ field_data: [...details().field_data, ...extra] }));
      await svc.processLeadGen({ pageId: 'page-A', leadgenId: `lg-${Math.random()}` });
      return ingest.processInboundEvent.mock.calls[0]![0].dto.data.whatsappOptIn;
    };
    expect(await consentOf([{ name: 'whatsapp_opt_in', values: ['yes'] }])).toBe(true);
    expect(await consentOf([{ name: 'consent_to_contact', values: ['No'] }])).toBe(false);
    expect(await consentOf([])).toBeUndefined();
    expect(parseExplicitConsent('I agree')).toBe('Opted_In');
    expect(parseExplicitConsent('declined')).toBe('Opted_Out');
    expect(parseExplicitConsent('maybe')).toBeUndefined();
  });

  it('forwards raw consent text and created_time when present and omits them when missing', async () => {
    ingest.processInboundEvent.mockClear();
    meta.fetchMetaLeadGenDetails.mockResolvedValue(
      details({
        created_time: '2026-12-20T09:30:00+0000',
        field_data: [
          ...details().field_data,
          { name: 'whatsapp_opt_in', values: ['Yes, send me updates'] },
        ],
      })
    );
    await svc.processLeadGen({ pageId: 'page-A', leadgenId: 'lg-consent-1' });
    expect(ingest.processInboundEvent.mock.calls[0]![0].dto.data).toMatchObject({
      whatsappOptIn: true,
      consentField: 'whatsapp_opt_in',
      consentRawValue: 'Yes, send me updates',
      consentText: 'whatsapp_opt_in: Yes, send me updates',
      consentTimestamp: '2026-12-20T09:30:00.000Z',
    });

    ingest.processInboundEvent.mockClear();
    meta.fetchMetaLeadGenDetails.mockResolvedValue(details({ created_time: undefined }));
    await svc.processLeadGen({ pageId: 'page-A', leadgenId: 'lg-consent-2' });
    const noConsentData = ingest.processInboundEvent.mock.calls[0]![0].dto.data;
    expect(noConsentData.whatsappOptIn).toBeUndefined();
    expect(noConsentData.consentText).toBeUndefined();
    expect(noConsentData.consentTimestamp).toBeUndefined();
  });

  it('auto-assigns newly created leads (balanced round-robin) unless disabled for the source', async () => {
    meta.fetchMetaLeadGenDetails.mockResolvedValue(details());
    await svc.processLeadGen({ pageId: 'page-A', leadgenId: 'lg-8' });
    expect(db.leads[0].assignedTo).toBe('agent-1');
    expect(db.notifications[0]).toMatchObject({ customerId: A, userId: 'agent-1', route: '/leads' });

    db.leads.push({ id: 'lead-2', customerId: A, assignedTo: null, name: 'Second' });
    ingest.processInboundEvent.mockResolvedValue({ duplicate: false, summary: { leadCreated: true, leadId: 'lead-2' } });
    await svc.processLeadGen({ pageId: 'page-A', leadgenId: 'lg-9' });
    expect(db.leads[1].assignedTo).toBe('agent-2');

    db.leadSources[0].metadata = { instagramAccountId: 'ig-A', autoAssignLeads: false };
    db.leads.push({ id: 'lead-3', customerId: A, assignedTo: null, name: 'Third' });
    ingest.processInboundEvent.mockResolvedValue({ duplicate: false, summary: { leadCreated: true, leadId: 'lead-3' } });
    await svc.processLeadGen({ pageId: 'page-A', leadgenId: 'lg-10' });
    expect(db.leads[2].assignedTo).toBeNull();
  });
});

describe('Lead assignment', () => {
  let db: Row;
  let svc: LeadAssignmentService;
  beforeEach(() => {
    seq = 0;
    db = createDb();
    svc = new LeadAssignmentService(() => prismaOf(db));
    db.users.push(
      { id: 'a1', customerId: A, status: 'Active', tier: 'AGENT' },
      { id: 'a2', customerId: A, status: 'Active', tier: 'AGENT' },
      { id: 'a3-inactive', customerId: A, status: 'Inactive', tier: 'AGENT' },
      { id: 'admin', customerId: A, status: 'Active', tier: 'CUSTOMER_ADMIN' },
      { id: 'b1', customerId: B, status: 'Active', tier: 'AGENT' }
    );
  });
  const lead = (id: string, customerId = A, assignedTo: string | null = null) => {
    db.leads.push({ id, customerId, assignedTo, name: id });
    return id;
  };

  it('distributes leads evenly across the workspace\'s active agents only', async () => {
    const ids = ['l1', 'l2', 'l3', 'l4'].map((i) => lead(i));
    for (const id of ids) await svc.assignRoundRobin({ customerId: A, leadId: id });
    const owners = db.leads.map((l: Row) => l.assignedTo);
    expect(owners.filter((o: string) => o === 'a1')).toHaveLength(2);
    expect(owners.filter((o: string) => o === 'a2')).toHaveLength(2);
    expect(owners).not.toContain('b1');
    expect(owners).not.toContain('a3-inactive');
    expect(owners).not.toContain('admin');
  });

  it('is idempotent and never overrides an existing owner', async () => {
    lead('l1');
    const first = await svc.assignRoundRobin({ customerId: A, leadId: 'l1' });
    const again = await svc.assignRoundRobin({ customerId: A, leadId: 'l1' });
    expect(first.reason).toBe('assigned');
    expect(again).toEqual({ assignedTo: first.assignedTo, reason: 'already_assigned' });
    lead('manual', A, 'a2');
    expect((await svc.assignRoundRobin({ customerId: A, leadId: 'manual' })).assignedTo).toBe('a2');
    expect(db.notifications).toHaveLength(1);
  });

  it('stays balanced under concurrent leads', async () => {
    const ids = Array.from({ length: 8 }, (_, i) => lead(`c${i}`));
    await Promise.all(ids.map((id) => svc.assignRoundRobin({ customerId: A, leadId: id })));
    const count = (u: string) => db.leads.filter((l: Row) => l.assignedTo === u).length;
    expect([count('a1'), count('a2')]).toEqual([4, 4]);
  });

  it('refuses cross-tenant leads and leaves leads unassigned when no agent is eligible', async () => {
    lead('other', B);
    const crossTenant = await svc.assignRoundRobin({ customerId: A, leadId: 'other' });
    expect(crossTenant.reason).toBe('lead_not_found');
    db.users.splice(0, db.users.length);
    lead('lonely');
    expect(await svc.assignRoundRobin({ customerId: A, leadId: 'lonely' })).toEqual({ assignedTo: null, reason: 'no_eligible_agents' });
  });
});

describe('Follow-up cancellation when a lead replies', () => {
  it('cancels only that tenant\'s pending lead follow-ups for the replying phone, once', async () => {
    const jobs: Row[] = [
      { id: 'j1', customerId: A, status: 'Pending', eventType: 'lead.created', recipientPhone: '+919876543210' },
      { id: 'j2', customerId: B, status: 'Pending', eventType: 'lead.created', recipientPhone: '+919876543210' },
      { id: 'j3', customerId: A, status: 'Pending', eventType: 'appointment.reminder', recipientPhone: '+919876543210' },
      { id: 'j4', customerId: A, status: 'Pending', eventType: 'lead.created', recipientPhone: '+910000000000' },
    ];
    const prisma = {
      contact: { findMany: async () => [] },
      scheduledAutomationJob: {
        updateMany: async ({ where, data }: Row) => {
          const hit = jobs.filter(
            (j) =>
              j.customerId === where.customerId &&
              j.status === where.status &&
              where.eventType.in.includes(j.eventType) &&
              where.OR.some((c: Row) => c.recipientPhone?.in.includes(j.recipientPhone))
          );
          hit.forEach((j) => Object.assign(j, data));
          return { count: hit.length };
        },
      },
    } as unknown as PrismaClient;
    const automations = new AutomationsService(() => prisma);
    expect(await automations.cancelPendingFollowUpsForLead({ customerId: A, phone: '919876543210' })).toBe(1);
    expect(await automations.cancelPendingFollowUpsForLead({ customerId: A, phone: '919876543210' })).toBe(0);
    expect(jobs.map((j) => j.status)).toEqual(['Cancelled', 'Pending', 'Pending', 'Pending']);
    expect(jobs[0]!.cancelReason).toMatch(/inbound lead reply/);
  });
});
