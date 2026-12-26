import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import {
  fetchPublicPage,
  isBlockedAddress,
  nodeTransport,
  PageFetchError,
  parsePublicUrl,
  UnsafeUrlError,
  type PageTransport,
  type TransportRequest,
} from '../../src/common/utils/safePublicFetch';
import { parseEnv } from '../../src/config/env';
import { resetInMemoryRateLimiters } from '../../src/middleware/rateLimit';
import { AiAgentService } from '../../src/modules/ai-agent/aiAgent.service';
import { AiProviderRegistry } from '../../src/modules/ai-agent/providers/aiProvider.registry';
import {
  chunkText,
  extractReadableText,
  normalizeSourceUrl,
} from '../../src/modules/ai-agent/websiteContent';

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

const PUBLIC_IP = '93.184.216.34';
const publicLookup = async () => [{ address: PUBLIC_IP, family: 4 }];

function pageHtml(extra = '') {
  return `<!DOCTYPE html><html><head><title>Apex Dental &amp; Care</title>
<style>.x{color:red}</style><script>window.secret = 'SCRIPT_LEAK';</script></head>
<body>
<div id="cookie-banner">We use cookies. ACCEPT_COOKIES_LEAK</div>
<nav><a href="/">Home</a><a href="/about">NAV_LEAK</a></nav>
<header><div class="menu">MENU_LEAK</div></header>
<main>
  <h1>Welcome to Apex Dental</h1>
  <p>We offer a full Dental Checkup for INR 500 including X-ray and cleaning. Our clinic is open Monday to Saturday, 9am to 7pm.</p>
  <p>Teeth whitening costs INR 3,500 &mdash; book ahead &amp; save.</p>
  <button>BUTTON_LEAK</button>
  <noscript>NOSCRIPT_LEAK</noscript>
  <div hidden>HIDDEN_LEAK</div>
  ${extra}
</main>
<aside>SIDEBAR_LEAK</aside>
<footer>FOOTER_LEAK &copy; 2026</footer>
</body></html>`;
}

function response(status: number, headers: Record<string, string>, body = '') {
  return { status, headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])), body: Buffer.from(body), truncated: false };
}
const html200 = (body: string) => response(200, { 'content-type': 'text/html; charset=utf-8' }, body);

describe('AI-2 HTML extraction', () => {
  it('keeps readable content and removes scripts, styles, nav, cookie banners, hidden and footer markup', () => {
    const { title, text } = extractReadableText(pageHtml());
    expect(title).toBe('Apex Dental & Care');
    expect(text).toContain('Welcome to Apex Dental');
    expect(text).toContain('Dental Checkup for INR 500');
    expect(text).toContain('INR 3,500 \u2014 book ahead & save.');
    for (const leak of [
      'SCRIPT_LEAK', 'ACCEPT_COOKIES_LEAK', 'NAV_LEAK', 'MENU_LEAK', 'BUTTON_LEAK', 'NOSCRIPT_LEAK',
      'HIDDEN_LEAK', 'SIDEBAR_LEAK', 'FOOTER_LEAK', 'color:red',
    ]) {
      expect(text).not.toContain(leak);
    }
    expect(text).not.toMatch(/<[a-z]/i);
  });

  it('falls back to the body when there is no <main>, and normalises whitespace/duplicates', () => {
    const { text } = extractReadableText(
      '<html><body><div>Opening   hours:\n\n  9 to 5</div><p>Menu</p><p>A</p><p>Menu</p><p>B</p><p>Menu</p><p>C</p><p>Menu</p></body></html>'
    );
    expect(text).toContain('Opening hours: 9 to 5');
    expect(text.match(/Menu/g)?.length).toBe(2);
  });

  it('returns almost nothing for JavaScript-only shells', () => {
    const { text } = extractReadableText(
      '<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>'
    );
    expect(text.length).toBeLessThan(10);
  });

  it('chunks long text on paragraph/sentence boundaries and caps the number of chunks', () => {
    const para = 'Sentence number one is here. '.repeat(40);
    const text = Array.from({ length: 30 }, () => para).join('\n');
    const { chunks, truncated } = chunkText(text, 3500, 8);
    expect(chunks.length).toBe(8);
    expect(truncated).toBe(true);
    expect(chunks.every((c) => c.length <= 3500)).toBe(true);
    const single = chunkText('short text', 3500, 8);
    expect(single).toEqual({ chunks: ['short text'], truncated: false });
  });

  it('normalises source URLs for duplicate detection', () => {
    expect(normalizeSourceUrl('HTTPS://Example.COM:443/#frag')).toBe('https://example.com');
    expect(normalizeSourceUrl('http://example.com:80/a?b=1#x')).toBe('http://example.com/a?b=1');
  });
});

describe('AI-2 SSRF protections', () => {
  it('rejects unsafe URLs syntactically', () => {
    const bad = [
      'not a url', 'ftp://example.com/', 'file:///etc/passwd', 'javascript:alert(1)', 'gopher://example.com',
      'http://localhost/', 'http://sub.localhost/', 'http://127.0.0.1/', 'http://127.1/', 'http://2130706433/',
      'http://0x7f.1/', 'http://10.0.0.5/', 'http://172.16.0.1/', 'http://192.168.1.1/', 'http://169.254.169.254/latest/meta-data',
      'http://100.64.0.1/', 'http://0.0.0.0/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/',
      'http://[fe80::1]/', 'http://[fc00::1]/', 'http://[64:ff9b::7f00:1]/', 'http://[2002:7f00:1::]/',
      'http://printer.local/', 'http://db.internal/', 'http://intranet/', 'https://user:pass@example.com/',
      'http://example.com:8080/', 'http://example.com:22/',
    ];
    for (const url of bad) {
      expect(() => parsePublicUrl(url), url).toThrow(UnsafeUrlError);
    }
    expect(() => parsePublicUrl('https://www.example.com/path?q=1')).not.toThrow();
    expect(() => parsePublicUrl('http://93.184.216.34/')).not.toThrow();
    expect(() => parsePublicUrl('http://[2606:4700:4700::1111]/')).not.toThrow();
  });

  it('classifies IPv4 and IPv6 addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.31.255.255', '192.168.0.1', '169.254.1.1', '100.100.1.1', '224.0.0.1', '255.255.255.255', '::1', '::', 'fd00::1', 'fe80::abcd', '::ffff:10.0.0.1', 'garbage']) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
  });

  it('blocks hostnames that resolve to private addresses, including mixed DNS answers, without any request', async () => {
    const transport = vi.fn<PageTransport>();
    await expect(
      fetchPublicPage('https://evil.example.com/', { transport, lookup: async () => [{ address: '127.0.0.1', family: 4 }] })
    ).rejects.toThrow(UnsafeUrlError);
    await expect(
      fetchPublicPage('https://evil.example.com/', {
        transport,
        lookup: async () => [{ address: PUBLIC_IP, family: 4 }, { address: '10.0.0.8', family: 4 }],
      })
    ).rejects.toThrow(UnsafeUrlError);
    await expect(
      fetchPublicPage('https://evil.example.com/', { transport, lookup: async () => [{ address: '::1', family: 6 }] })
    ).rejects.toThrow(UnsafeUrlError);
    expect(transport).not.toHaveBeenCalled();
  });

  it('connects to the validated address only (pinned) and sends no credentials/cookies', async () => {
    const seen: TransportRequest[] = [];
    const transport: PageTransport = async (req) => {
      seen.push(req);
      return html200('<p>ok</p>');
    };
    await fetchPublicPage('https://www.example.com/a', { transport, lookup: publicLookup });
    expect(seen[0]!.address).toBe(PUBLIC_IP);
    expect(Object.keys(seen[0]!.headers).map((h) => h.toLowerCase())).not.toContain('cookie');
    expect(Object.keys(seen[0]!.headers).map((h) => h.toLowerCase())).not.toContain('authorization');
  });

  it('re-validates every redirect destination', async () => {
    const lookups: string[] = [];
    const lookup = async (host: string) => {
      lookups.push(host);
      return host === 'internal.example.com' ? [{ address: '192.168.1.10', family: 4 }] : [{ address: PUBLIC_IP, family: 4 }];
    };
    const redirectTo = (location: string): PageTransport => vi.fn(async () => response(302, { location }));

    // Redirect to a loopback IP literal, a metadata IP, a non-http protocol, a blocked port and a host resolving privately.
    for (const location of [
      'http://127.0.0.1/admin', 'http://169.254.169.254/latest/meta-data', 'ftp://example.com/x',
      'http://localhost/', 'https://www.example.com:8443/', 'https://internal.example.com/secret',
    ]) {
      const transport = redirectTo(location);
      await expect(fetchPublicPage('https://www.example.com/', { transport, lookup }), location).rejects.toThrow(UnsafeUrlError);
      expect(transport).toHaveBeenCalledTimes(1); // the unsafe destination was never requested
    }
    expect(lookups).toContain('internal.example.com');
  });

  it('follows safe redirects (relative and absolute), validating each hop, and caps redirect chains', async () => {
    const calls: string[] = [];
    const transport: PageTransport = async (req) => {
      calls.push(req.url.toString());
      if (req.url.pathname === '/a') return response(301, { location: '/b' });
      if (req.url.pathname === '/b') return response(308, { location: 'https://cdn.example.org/final' });
      return html200('<p>done</p>');
    };
    const page = await fetchPublicPage('http://www.example.com/a', { transport, lookup: publicLookup });
    expect(calls).toEqual(['http://www.example.com/a', 'http://www.example.com/b', 'https://cdn.example.org/final']);
    expect(page.finalUrl).toBe('https://cdn.example.org/final');
    expect(page.redirects).toBe(2);

    const loop: PageTransport = async () => response(302, { location: '/again' });
    await expect(fetchPublicPage('https://www.example.com/', { transport: loop, lookup: publicLookup })).rejects.toThrow(/redirected too many times/);
  });

  it('handles unreachable hosts, HTTP errors, login walls, non-HTML and invalid redirects safely', async () => {
    const failing: PageTransport = async () => {
      throw new PageFetchError('The website could not be reached');
    };
    await expect(fetchPublicPage('https://www.example.com/', { transport: failing, lookup: publicLookup })).rejects.toThrow(PageFetchError);
    await expect(fetchPublicPage('https://www.example.com/', { lookup: async () => { throw new Error('ENOTFOUND'); } })).rejects.toThrow(/DNS/);
    const status = (code: number): PageTransport => async () => response(code, { 'content-type': 'text/html' }, 'x');
    await expect(fetchPublicPage('https://www.example.com/', { transport: status(404), lookup: publicLookup })).rejects.toThrow(/HTTP 404/);
    await expect(fetchPublicPage('https://www.example.com/', { transport: status(500), lookup: publicLookup })).rejects.toThrow(/HTTP 500/);
    await expect(fetchPublicPage('https://www.example.com/', { transport: status(401), lookup: publicLookup })).rejects.toThrow(/login/);
    const pdf: PageTransport = async () => response(200, { 'content-type': 'application/pdf' }, '%PDF');
    await expect(fetchPublicPage('https://www.example.com/', { transport: pdf, lookup: publicLookup })).rejects.toThrow(/HTML/);
    const noLocation: PageTransport = async () => response(302, {});
    await expect(fetchPublicPage('https://www.example.com/', { transport: noLocation, lookup: publicLookup })).rejects.toThrow(/redirect/);
  });
});

describe('AI-2 real network transport (local test server, address pinned)', () => {
  let server: http.Server;
  let port: number;
  let lastHost: string | undefined;
  beforeEach(async () => {
    server = http.createServer((req, res) => {
      lastHost = req.headers.host;
      if (req.url === '/slow') return; // never answers
      if (req.url === '/big') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('a'.repeat(5000));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<p>hello</p>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const req = (path: string, extra: Partial<TransportRequest> = {}): TransportRequest => ({
    url: new URL(`http://www.example.test:${port}${path}`),
    address: '127.0.0.1',
    family: 4,
    headers: { 'User-Agent': 't' },
    timeoutMs: 500,
    maxBytes: 1024,
    ...extra,
  });

  it('connects to the pinned address regardless of the hostname, and sends the original Host', async () => {
    const res = await nodeTransport(req('/ok'));
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe('<p>hello</p>');
    expect(lastHost).toContain('www.example.test');
  });

  it('times out slow servers and truncates oversized bodies', async () => {
    await expect(nodeTransport(req('/slow'))).rejects.toThrow(/too long/);
    const big = await nodeTransport(req('/big'));
    expect(big.truncated).toBe(true);
    expect(big.body.length).toBe(1024);
  });

  it('reports unreachable servers as a safe error', async () => {
    await expect(nodeTransport(req('/ok', { url: new URL('http://www.example.test:1/') }))).rejects.toThrow(PageFetchError);
  });
});

// ---------------------------------------------------------------------------
// Endpoint + storage + retrieval
// ---------------------------------------------------------------------------
function createMockPrisma() {
  const items: Array<Record<string, any>> = [];
  const logs: Array<Record<string, any>> = [];
  let seq = 0;
  const prisma: any = {
    $transaction: async (fn: (tx: any) => Promise<any>) => fn(prisma),
    user: {
      findFirst: async ({ where }: any) =>
        [
          { id: ADMIN_1, customerId: CUST_1, role: 'CUSTOMER_ADMIN', status: 'Active', deletedAt: null },
          { id: ADMIN_2, customerId: CUST_2, role: 'CUSTOMER_ADMIN', status: 'Active', deletedAt: null },
        ].find((u) => !where?.id || u.id === where.id) ?? null,
    },
    customer: {
      findFirst: async ({ where }: any) =>
        [
          { id: CUST_1, companyName: 'Apex Clinic', status: 'Active', industry: 'Healthcare' },
          { id: CUST_2, companyName: 'Other Co', status: 'Active', industry: 'Retail' },
        ].find((c) => !where?.id || c.id === where.id) ?? null,
    },
    aiAgentConfig: {
      findUnique: async ({ where }: any) => ({
        id: `cfg-${where.customerId}`,
        customerId: where.customerId,
        agentEnabled: true,
        automationEnabled: true,
        selectedProvider: 'chatgpt',
        autoFallbackEnabled: false,
        fallbackProvider: null,
        monthlySpendCapUsd: 50,
        systemInstructions: null,
        settings: null,
      }),
    },
    aiKnowledgeItem: {
      findMany: async ({ where }: any) =>
        items.filter(
          (k) =>
            k.customerId === where.customerId &&
            (where.deletedAt === undefined || k.deletedAt === where.deletedAt) &&
            (!where.sourceUrl?.in || where.sourceUrl.in.includes(k.sourceUrl))
        ),
      findFirst: async ({ where }: any) =>
        items.find((k) => (!where.id || k.id === where.id) && (!where.customerId || k.customerId === where.customerId) && k.deletedAt == null) ?? null,
      create: async ({ data }: any) => {
        const rec = { id: `kb-${++seq}`, deletedAt: null, createdAt: new Date(), updatedAt: new Date(), sourceUrl: null, sourceMeta: null, ...data };
        items.push(rec);
        return rec;
      },
      update: async ({ where, data }: any) => {
        const rec = items.find((k) => k.id === where.id);
        if (!rec) throw new Error('not found');
        Object.assign(rec, data);
        return rec;
      },
    },
    aiActivityLog: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        logs.push(data);
        return data;
      },
    },
  };
  return { prisma: prisma as PrismaClient, items, logs };
}

describe('AI-2 website knowledge ingestion endpoint', () => {
  let t1: string;
  let t2: string;
  let m: ReturnType<typeof createMockPrisma>;
  let service: AiAgentService;
  let app: ReturnType<typeof createApp>;
  let pages: Record<string, string>;
  let fetchCalls: string[];
  let openAiBodies: string[];

  const token = (sub: string, customerId: string) =>
    signAccessToken(
      { sub, email: `${sub}@t.test`, role: ACTIVE_ROLES.CUSTOMER_ADMIN, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN, customerId },
      env
    );

  beforeEach(() => {
    resetInMemoryRateLimiters();
    t1 = token(ADMIN_1, CUST_1);
    t2 = token(ADMIN_2, CUST_2);
    m = createMockPrisma();
    pages = { 'https://clinic.example.com/': pageHtml() };
    fetchCalls = [];
    openAiBodies = [];
    const openAiFetch = vi.fn(async (_url: unknown, init: any) => {
      openAiBodies.push(String(init?.body ?? ''));
      return new Response(
        JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: 'It costs INR 500.' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    service = new AiAgentService(() => m.prisma, env, new AiProviderRegistry('gpt-4o-mini', openAiFetch as any));
    // Real URL validation + redirect logic; only the network transport and DNS are stubbed.
    service.websitePageFetcher = (url, options) =>
      fetchPublicPage(url, {
        ...options,
        lookup: publicLookup,
        transport: async (req) => {
          fetchCalls.push(req.url.toString());
          const body = pages[req.url.toString()] ?? pages[req.url.toString().replace(/\/$/, '')];
          if (body === undefined) return response(404, { 'content-type': 'text/html' }, 'nope');
          if (body.startsWith('REDIRECT ')) return response(301, { location: body.slice(9) });
          return html200(body);
        },
      });
    app = createApp({ env, getPrisma: () => m.prisma, aiAgentService: service });
  });

  const ingest = (url: string, bearer = t1, extra: Record<string, unknown> = {}) =>
    request(app).post('/api/v1/ai-agent/knowledge/website').set('Authorization', `Bearer ${bearer}`).send({ url, ...extra });

  it('requires authentication', async () => {
    const res = await request(app).post('/api/v1/ai-agent/knowledge/website').send({ url: 'https://clinic.example.com/' });
    expect(res.status).toBe(401);
  });

  it('ingests a public page, stores clean text with source URL and metadata, scoped to the tenant', async () => {
    const res = await ingest('https://clinic.example.com/');
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ duplicate: false, refreshed: false, sourceUrl: 'https://clinic.example.com', chunkCount: 1 });
    expect(m.items).toHaveLength(1);
    const item = m.items[0]!;
    expect(item.customerId).toBe(CUST_1);
    expect(item.type).toBe('document');
    expect(item.title).toBe('Apex Dental & Care');
    expect(item.content).toContain('Dental Checkup for INR 500');
    expect(item.content).not.toContain('LEAK');
    expect(item.sourceUrl).toBe('https://clinic.example.com');
    expect(item.sourceMeta).toMatchObject({ kind: 'website', httpStatus: 200, chunkIndex: 0, chunkCount: 1, truncated: false });
    expect(item.sourceMeta.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(item.sourceMeta.fetchedAt)).not.toBeNaN();
  });

  it('splits long pages into several knowledge items', async () => {
    pages['https://clinic.example.com/long'] = pageHtml(
      Array.from({ length: 12 }, (_, i) => `<p>${`Paragraph ${i} about services. `.repeat(60)}</p>`).join('')
    );
    const res = await ingest('https://clinic.example.com/long', t1, { title: 'Long Page' });
    expect(res.status).toBe(201);
    expect(res.body.data.chunkCount).toBeGreaterThan(1);
    expect(m.items[0]!.title).toMatch(/^Long Page \(part 1\/\d+\)$/);
    expect(m.items.every((i) => i.content.length <= 3500)).toBe(true);
    expect(m.items.every((i) => i.sourceMeta.chunkCount === m.items.length)).toBe(true);
  });

  it('does not duplicate an already ingested source, and refreshes it when the page changed', async () => {
    const first = await ingest('https://clinic.example.com/');
    expect(first.status).toBe(201);
    const again = await ingest('https://clinic.example.com/#section');
    expect(again.status).toBe(200);
    expect(again.body.data.duplicate).toBe(true);
    expect(m.items.filter((i) => i.deletedAt === null)).toHaveLength(1);

    pages['https://clinic.example.com/'] = pageHtml('<p>New: Invisalign consultation is free this month for all new patients.</p>');
    const refreshed = await ingest('https://clinic.example.com/');
    expect(refreshed.status).toBe(201);
    expect(refreshed.body.data).toMatchObject({ duplicate: false, refreshed: true });
    const active = m.items.filter((i) => i.deletedAt === null);
    expect(active).toHaveLength(1);
    expect(active[0]!.content).toContain('Invisalign');
    expect(m.items).toHaveLength(2); // previous version soft-deleted, not destroyed
  });

  it('treats a redirecting URL and its destination as the same source', async () => {
    pages['http://clinic.example.com/'] = 'REDIRECT https://clinic.example.com/';
    await ingest('https://clinic.example.com/');
    const res = await ingest('http://clinic.example.com/');
    expect(res.status).toBe(200);
    expect(res.body.data.duplicate).toBe(true);
    expect(m.items).toHaveLength(1);
  });

  it('keeps tenants isolated: same URL ingests independently per workspace', async () => {
    await ingest('https://clinic.example.com/', t1);
    const other = await ingest('https://clinic.example.com/', t2);
    expect(other.status).toBe(201);
    expect(m.items.map((i) => i.customerId).sort()).toEqual([CUST_1, CUST_2]);
  });

  it('rejects invalid, unsafe, unreachable, non-HTML-less and empty pages with clear 400s and stores nothing', async () => {
    pages['https://empty.example.com/'] = '<html><head><title>x</title></head><body><div id="root"></div><script>1</script></body></html>';
    pages['https://redirect.example.com/'] = 'REDIRECT http://169.254.169.254/latest/meta-data';
    const cases: Array<[string, RegExp]> = [
      ['not a url at all', /not valid/],
      ['ftp://clinic.example.com/', /http and https/],
      ['http://localhost/admin', /Local or internal/],
      ['http://127.0.0.1:80/', /not a public website/],
      ['http://10.0.0.1/', /not a public website/],
      ['http://169.254.169.254/latest/meta-data', /not a public website/],
      ['https://redirect.example.com/', /not a public website/],
      ['https://missing.example.com/', /HTTP 404/],
      ['https://empty.example.com/', /No readable text/],
    ];
    for (const [url, message] of cases) {
      const res = await ingest(url);
      expect(res.status, url).toBe(400);
      expect(res.body.error.message, url).toMatch(message);
    }
    expect(m.items).toHaveLength(0);
    expect(fetchCalls.some((u) => u.includes('127.0.0.1') || u.includes('169.254') || u.includes('localhost'))).toBe(false);
  });

  it('validates the request body', async () => {
    expect((await ingest('')).status).toBe(400);
    const extra = await request(app).post('/api/v1/ai-agent/knowledge/website').set('Authorization', `Bearer ${t1}`).send({ url: 'https://clinic.example.com/', foo: 1 });
    expect(extra.status).toBe(400);
  });

  it('feeds ingested website content into AI replies (retrieval) without affecting FAQ items', async () => {
    await request(app)
      .post('/api/v1/ai-agent/knowledge')
      .set('Authorization', `Bearer ${t1}`)
      .send({ type: 'faq', title: 'Parking', content: 'Free parking is available behind the clinic.' })
      .expect(201);
    await ingest('https://clinic.example.com/');

    const reply = await service.generateReplyForCustomer({
      customerId: CUST_1,
      userMessage: 'How much is the dental checkup?',
    });
    expect(reply.generated).toBe(true);
    const prompt = openAiBodies.join(' ');
    expect(prompt).toContain('Dental Checkup for INR 500');
    expect(prompt).toContain('Free parking is available');

    // Another workspace never sees it.
    openAiBodies.length = 0;
    await service.generateReplyForCustomer({ customerId: CUST_2, userMessage: 'How much is the dental checkup?' });
    expect(openAiBodies.join(' ')).not.toContain('INR 500');
  });
});
