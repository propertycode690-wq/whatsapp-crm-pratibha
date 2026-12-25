import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import { decryptSecret } from '../../src/common/utils/crypto';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { ChannelsService } from '../../src/modules/channels/channels.service';

const CUST_1 = '11111111-1111-4111-8111-111111111111';
const CUST_2 = '22222222-2222-4222-8222-222222222222';
const USER_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const APP_ID = '1714106290727286';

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

// wabaId -> phone number IDs on it. waba-old and waba-paid share one number.
const PHONES: Record<string, string[]> = {
  'waba-paid': ['pn-main'],
  'waba-old': ['pn-main'],
  'waba-other': ['pn-other'],
};

let rows: Array<Record<string, unknown>>;
let granted: string[] | undefined;
let appId: string;
let scopes: string[];
let subscribed: string[];

function buildApp() {
  const prisma = {
    channelAccount: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v)) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `row-${rows.length + 1}`, ...data };
        rows.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
        Object.assign(rows.find((r) => r.id === where.id)!, data),
    },
    auditLog: { create: async () => ({}) },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchMock = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/oauth/access_token')) {
      return json({ access_token: 'EAAG_long_lived', expires_in: 5184000 });
    }
    if (url.includes('/debug_token')) {
      return json({
        data: {
          app_id: appId,
          type: 'USER',
          is_valid: true,
          user_id: 'meta-user',
          scopes,
          granular_scopes: scopes.map((scope) => ({ scope, target_ids: granted })),
        },
      });
    }
    const waba = Object.keys(PHONES).find((id) => url.includes(`/${id}`));
    if (!waba) return json({ error: { message: 'not found' } }, 404);
    if (url.includes('/phone_numbers')) {
      return json({ data: PHONES[waba].map((id) => ({ id, display_phone_number: `+91 ${id}` })) });
    }
    if (url.includes('/subscribed_apps')) {
      subscribed.push(waba);
      return json({ success: true });
    }
    return json({ id: waba, name: `Name ${waba}` });
  }) as typeof fetch;
  const service = new ChannelsService(
    () => prisma as unknown as PrismaClient,
    env,
    new MetaGraphClient(env, fetchMock)
  );
  return createApp({ env, channelsService: service });
}

function auth(userId: string, customerId: string) {
  const token = signAccessToken(
    {
      sub: userId,
      customerId,
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
      email: `${userId}@example.com`,
    },
    env
  );
  return `Bearer ${token}`;
}

describe('Connect an existing WhatsApp account through Meta login', () => {
  let app: ReturnType<typeof buildApp>;
  const url = '/api/v1/channels/whatsapp/connect-existing';
  const me = auth(USER_1, CUST_1);

  const connect = async () => {
    const session = await request(app)
      .get('/api/v1/channels/whatsapp/embedded-signup/session')
      .set('Authorization', me);
    return request(app)
      .post(url)
      .set('Authorization', me)
      .send({ accessToken: 'EAAG_short_lived', state: session.body.data.state });
  };

  beforeEach(() => {
    rows = [];
    subscribed = [];
    appId = APP_ID;
    scopes = ['whatsapp_business_management', 'whatsapp_business_messaging'];
    granted = ['waba-paid'];
    app = buildApp();
  });

  it('connects the ticked account and moves an old row for the same number onto it', async () => {
    rows.push({
      id: 'old-row',
      customerId: CUST_1,
      channelType: 'WhatsApp',
      phoneNumberId: 'pn-main',
      wabaId: 'waba-old',
      status: 'disconnected',
      historySyncStatus: 'completed',
    });
    const res = await connect();
    expect(res.status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'old-row',
      wabaId: 'waba-paid',
      status: 'connected',
      tokenType: 'long_lived',
      historySyncStatus: 'completed',
    });
    expect(decryptSecret(String(rows[0].accessTokenEncrypted), env)).toBe('EAAG_long_lived');
    expect(subscribed).toEqual(['waba-paid']);
  });

  it('asks which account to use when several were ticked, then connects only that one', async () => {
    granted = ['waba-paid', 'waba-other'];
    const first = await connect();
    expect(first.status).toBe(200);
    expect(first.body.data.selectionRequired).toBe(true);
    expect(first.body.data.accounts.map((a: { wabaId: string }) => a.wabaId)).toEqual(granted);
    expect(JSON.stringify(first.body)).not.toContain('EAAG');
    expect(rows).toHaveLength(0);

    const pick = { selectionToken: first.body.data.selectionToken };
    const notGranted = await request(app)
      .post(url)
      .set('Authorization', me)
      .send({ ...pick, wabaId: 'waba-old', phoneNumberId: 'pn-main' });
    expect(notGranted.status).toBe(400);
    const otherTenant = await request(app)
      .post(url)
      .set('Authorization', auth(USER_2, CUST_2))
      .send({ ...pick, wabaId: 'waba-other', phoneNumberId: 'pn-other' });
    expect(otherTenant.status).toBe(400);
    expect(rows).toHaveLength(0);

    const ok = await request(app)
      .post(url)
      .set('Authorization', me)
      .send({ ...pick, wabaId: 'waba-other', phoneNumberId: 'pn-other' });
    expect(ok.status).toBe(200);
    expect(rows[0]).toMatchObject({ wabaId: 'waba-other', customerId: CUST_1 });
  });

  it('refuses two ticked accounts that share one number, because billing would be unclear', async () => {
    granted = ['waba-old', 'waba-paid'];
    const res = await connect();
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('waba-old, waba-paid');
    expect(rows).toHaveLength(0);
  });

  it('rejects tokens from another app, missing permissions, unspecified accounts and bad state', async () => {
    appId = 'another-app';
    expect((await connect()).status).toBe(400);
    appId = APP_ID;
    scopes = ['whatsapp_business_management'];
    expect((await connect()).status).toBe(400);
    scopes = ['whatsapp_business_management', 'whatsapp_business_messaging'];
    granted = undefined;
    expect((await connect()).status).toBe(400);
    granted = ['waba-paid'];
    const badState = await request(app)
      .post(url)
      .set('Authorization', me)
      .send({ accessToken: 'EAAG_short_lived', state: 'forged-state-value.signature' });
    expect(badState.status).toBe(400);
    expect(rows).toHaveLength(0);
  });
});
