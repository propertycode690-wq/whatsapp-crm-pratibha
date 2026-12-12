import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import { parseEnv } from '../../src/config/env';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  APP_PUBLIC_URL: 'https://crm.example.com',
  CORS_ORIGINS: 'http://localhost:5173',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  META_APP_ID: '123456789012345',
  META_APP_SECRET: 'super_secret_meta_app_secret_value',
  META_WEBHOOK_VERIFY_TOKEN: 'super_secret_verify_token_123',
  META_EMBEDDED_SIGNUP_CONFIG_ID: '987654321098765',
});

function makeToken(
  userId: string,
  customerId: string | null,
  role: (typeof ACTIVE_ROLES)[keyof typeof ACTIVE_ROLES],
  tier: (typeof DASHBOARD_TIERS)[keyof typeof DASHBOARD_TIERS]
) {
  return signAccessToken(
    { sub: userId, customerId, role, dashboardTier: tier, email: `${userId}@test.local` },
    testEnv
  );
}

describe('Central Meta App (Option A) — Super Admin Status Endpoint', () => {
  it('returns non-secret Meta status for SUPER_ADMIN and blocks CUSTOMER_ADMIN and AGENT', async () => {
    const app = createApp({ env: testEnv, getPrisma: () => ({} as PrismaClient) });

    const superToken = makeToken(
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      null,
      ACTIVE_ROLES.SUPER_ADMIN,
      DASHBOARD_TIERS.SUPER_ADMIN
    );
    const adminToken = makeToken(
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      '11111111-1111-4111-8111-111111111111',
      ACTIVE_ROLES.CUSTOMER_ADMIN,
      DASHBOARD_TIERS.CUSTOMER_ADMIN
    );
    const agentToken = makeToken(
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      '11111111-1111-4111-8111-111111111111',
      ACTIVE_ROLES.AGENT,
      DASHBOARD_TIERS.AGENT
    );

    const adminRes = await request(app)
      .get('/api/v1/settings/meta-status')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminRes.status).toBe(403);

    const agentRes = await request(app)
      .get('/api/v1/settings/meta-status')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(agentRes.status).toBe(403);

    const superRes = await request(app)
      .get('/api/v1/settings/meta-status')
      .set('Authorization', `Bearer ${superToken}`);
    expect(superRes.status).toBe(200);
    expect(superRes.body.data.architecture).toBe('OPTION_A_CENTRAL_META_APP');
    expect(superRes.body.data.webhookCallbackUrl).toBe('https://crm.example.com/api/v1/webhooks/meta');
    expect(superRes.body.data.configured).toEqual({
      META_APP_ID: true,
      META_APP_SECRET: true,
      META_WEBHOOK_VERIFY_TOKEN: true,
      META_EMBEDDED_SIGNUP_CONFIG_ID: true,
      META_OAUTH_REDIRECT_URI: false,
    });
    expect(superRes.body.data.readyForEmbeddedSignup).toBe(true);
    expect(superRes.body.data.readyForLeadAdsAndWebhooks).toBe(true);

    const serialized = JSON.stringify(superRes.body);
    expect(serialized).not.toContain('super_secret_meta_app_secret_value');
    expect(serialized).not.toContain('super_secret_verify_token_123');
  });

  it('omits redirect_uri for JS SDK Embedded Signup code exchange even when META_OAUTH_REDIRECT_URI is set, while preserving explicit and Pages OAuth redirects', async () => {
    const capturedUrls: string[] = [];
    const mockFetch = (async (input: string | URL) => {
      capturedUrls.push(String(input));
      return new Response(
        JSON.stringify({ access_token: 'EAAG_test_token', token_type: 'bearer' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const envWithRedirect = parseEnv({
      ...testEnv,
      CORS_ORIGINS: 'http://localhost:5173',
      META_OAUTH_REDIRECT_URI: 'https://crm.example.com/admin/integrations',
    });
    const client = new MetaGraphClient(envWithRedirect, mockFetch);

    // 1. Embedded Signup JS SDK popup flow (allowEnvRedirectFallback: false) must NOT send redirect_uri
    await client.exchangeOAuthCode({ code: 'es_popup_code', allowEnvRedirectFallback: false });
    expect(capturedUrls[0]).not.toContain('redirect_uri=');
    expect(capturedUrls[0]).toContain('code=es_popup_code');

    // 2. Explicit redirectUri must be sent
    await client.exchangeOAuthCode({
      code: 'explicit_code',
      redirectUri: 'https://crm.example.com/custom-cb',
    });
    expect(capturedUrls[1]).toContain(
      `redirect_uri=${encodeURIComponent('https://crm.example.com/custom-cb')}`
    );

    // 3. Pages OAuth server-side fallback (allowEnvRedirectFallback: true) preserves META_OAUTH_REDIRECT_URI
    await client.exchangeOAuthCode({ code: 'pages_code', allowEnvRedirectFallback: true });
    expect(capturedUrls[2]).toContain(
      `redirect_uri=${encodeURIComponent('https://crm.example.com/admin/integrations')}`
    );
  });
});

