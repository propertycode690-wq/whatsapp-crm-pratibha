import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { ChannelsService } from '../../src/modules/channels/channels.service';

const APP_ID = '1714106290727286';
const CUST = '11111111-1111-4111-8111-111111111111';
const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  META_APP_ID: APP_ID,
  META_APP_SECRET: 'meta-existing-secret-for-tests-1234',
  META_WEBHOOK_VERIFY_TOKEN: 'verify-existing-12345',
  META_EMBEDDED_SIGNUP_CONFIG_ID: '1850994089447883',
});
const base = '/api/v1/channels/whatsapp/number';

let calls: Array<{ action: string; body: Record<string, string> }>;
let number: Record<string, unknown>;
let failWith: Record<string, number>;
let audits: unknown[];
let connected: boolean;
let timeOut: boolean;
let testNo = 0;

function buildApp() {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? 'GET') === 'GET') return json(number);
    const action = String(input).split('/').pop() ?? '';
    calls.push({ action, body: JSON.parse(String(init?.body)) });
    if (timeOut) throw new DOMException('timed out', 'TimeoutError');
    if (failWith[action]) {
      return json({ error: { message: 'raw meta text', code: failWith[action] } }, 400);
    }
    return json({ success: true });
  }) as typeof fetch;
  const prisma = {
    channelAccount: {
      findFirst: async ({ where }: { where: { customerId: string; status: string } }) =>
        connected && where.customerId === CUST && where.status === 'connected'
          ? {
              id: 'ch-1',
              phoneNumberId: 'pn-1',
              accessTokenEncrypted: encryptSecret('EAAG_secret', env),
            }
          : null,
    },
    auditLog: { create: async (args: unknown) => audits.push(args) },
  } as unknown as PrismaClient;
  return createApp({
    env,
    channelsService: new ChannelsService(() => prisma, env, new MetaGraphClient(env, fetchMock)),
  });
}

function auth(role: 'CUSTOMER_ADMIN' | 'AGENT') {
  const token = signAccessToken(
    {
      // The activation rate limit is per user, so each test gets its own
      sub: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb${testNo}`,
      customerId: CUST,
      role: ACTIVE_ROLES[role],
      dashboardTier: DASHBOARD_TIERS[role],
      email: 'user@example.com',
    },
    env
  );
  return `Bearer ${token}`;
}

describe('Activating a connected WhatsApp number', () => {
  let app: ReturnType<typeof buildApp>;
  const post = (path: string, body: object, role: 'CUSTOMER_ADMIN' | 'AGENT' = 'CUSTOMER_ADMIN') =>
    request(app).post(`${base}/${path}`).set('Authorization', auth(role)).send(body);

  beforeEach(() => {
    testNo += 1;
    calls = [];
    audits = [];
    failWith = {};
    connected = true;
    timeOut = false;
    number = {
      id: 'pn-1',
      display_phone_number: '+91 99999 99999',
      status: 'DISCONNECTED',
      code_verification_status: 'EXPIRED',
      is_on_biz_app: false,
    };
    app = buildApp();
  });

  it('reports a connected number that Meta has not registered', async () => {
    const res = await request(app).get(base).set('Authorization', auth('CUSTOMER_ADMIN'));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: 'DISCONNECTED',
      codeVerified: false,
      needsActivation: true,
    });
    expect(JSON.stringify(res.body)).not.toContain('EAAG');
  });

  it('sends the code, verifies it and registers with the PIN, without keeping the PIN', async () => {
    expect((await post('request-code', { method: 'SMS' })).status).toBe(200);
    expect((await post('verify-code', { code: '123-456' })).status).toBe(200);
    const done = await post('activate', { pin: '482913' });
    expect(done.status).toBe(200);
    expect(calls).toEqual([
      { action: 'request_code', body: { code_method: 'SMS', language: 'en_US' } },
      { action: 'verify_code', body: { code: '123456' } },
      { action: 'register', body: { messaging_product: 'whatsapp', pin: '482913' } },
    ]);
    expect(audits).toHaveLength(1);
    expect(JSON.stringify([audits, done.body])).not.toContain('482913');
  });

  it('moves on when Meta says the number is already verified, and explains a wrong PIN', async () => {
    failWith = { request_code: 136024, register: 133005 };
    const code = await post('request-code', {});
    expect(code.status).toBe(200);
    expect(code.body.data.alreadyVerified).toBe(true);
    const wrong = await post('activate', { pin: '000000' });
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(wrong.body)).toContain('Wrong PIN');
    expect(audits).toHaveLength(0);
  });

  it('asks the user to wait, not retry, when Meta does not answer in time', async () => {
    timeOut = true;
    const res = await post('activate', { pin: '482913' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('Wait a few minutes');
    expect(calls).toHaveLength(1);
    expect(audits).toHaveLength(0);
  });

  it('never registers an active number or one shared with the WhatsApp Business app', async () => {
    number.status = 'CONNECTED';
    expect((await post('activate', { pin: '482913' })).status).toBe(400);
    number = { ...number, status: 'DISCONNECTED', is_on_biz_app: true };
    expect((await post('activate', { pin: '482913' })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('rejects agents, malformed input and workspaces without a connection', async () => {
    expect((await post('activate', { pin: '482913' }, 'AGENT')).status).toBe(403);
    expect((await post('activate', { pin: '12ab' })).status).toBe(400);
    expect((await post('verify-code', { code: '123' })).status).toBe(400);
    connected = false;
    expect((await post('activate', { pin: '482913' })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});
