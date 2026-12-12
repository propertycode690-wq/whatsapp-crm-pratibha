import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { createLogger } from '../../src/config/logger';
import { createAuthenticateJwt } from '../../src/middleware/authenticateJwt';
import { enforceTenantScope } from '../../src/middleware/enforceTenantScope';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import { requireDashboardTiers, requireRoles } from '../../src/middleware/requireRoles';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});

function buildMiddlewareTestApp() {
  const app = express();
  app.use(express.json());
  const authenticate = createAuthenticateJwt(testEnv);

  app.get(
    '/protected',
    authenticate,
    requireRoles(ACTIVE_ROLES.CUSTOMER_ADMIN, ACTIVE_ROLES.SUPER_ADMIN),
    enforceTenantScope(),
    (req, res) => {
      res.json({
        success: true,
        data: {
          user: req.user,
          tenantCustomerId: req.tenantCustomerId,
        },
      });
    }
  );

  app.get(
    '/tier-agent',
    authenticate,
    requireDashboardTiers(DASHBOARD_TIERS.AGENT),
    (req, res) => {
      res.json({ success: true, data: { role: req.user?.role } });
    }
  );

  app.post(
    '/tenant-write',
    authenticate,
    enforceTenantScope(),
    (req, res) => {
      res.json({ success: true, data: { tenantCustomerId: req.tenantCustomerId } });
    }
  );

  app.use(createErrorHandler(createLogger(testEnv), 'test'));
  return app;
}

describe('Auth, RBAC & Tenant Isolation Middleware', () => {
  it('returns 401 when Authorization header is missing or invalid', async () => {
    const app = buildMiddlewareTestApp();

    const missingRes = await request(app).get('/protected');
    expect(missingRes.status).toBe(401);

    const badTokenRes = await request(app)
      .get('/protected')
      .set('Authorization', 'Bearer invalid.jwt.token');
    expect(badTokenRes.status).toBe(401);
  });

  it('enforces role and dashboard tier restrictions with 403', async () => {
    const app = buildMiddlewareTestApp();
    const agentToken = signAccessToken(
      {
        sub: 'agent-1',
        customerId: 'tenant-1',
        role: ACTIVE_ROLES.AGENT,
        dashboardTier: DASHBOARD_TIERS.AGENT,
        email: 'agent@tenant1.com',
      },
      testEnv
    );

    const deniedRes = await request(app)
      .get('/protected')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(deniedRes.status).toBe(403);

    const allowedTierRes = await request(app)
      .get('/tier-agent')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(allowedTierRes.status).toBe(200);
    expect(allowedTierRes.body.data.role).toBe(ACTIVE_ROLES.AGENT);
  });

  it('forces tenantCustomerId for non-super-admin and blocks cross-tenant IDOR attempts', async () => {
    const app = buildMiddlewareTestApp();
    const adminToken = signAccessToken(
      {
        sub: 'admin-1',
        customerId: 'tenant-1',
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        email: 'admin@tenant1.com',
      },
      testEnv
    );

    const okRes = await request(app)
      .get('/protected')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.tenantCustomerId).toBe('tenant-1');

    const crossTenantBodyRes = await request(app)
      .post('/tenant-write')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ customerId: 'tenant-2' });
    expect(crossTenantBodyRes.status).toBe(403);

    const crossTenantQueryRes = await request(app)
      .get('/protected?customerId=tenant-2')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(crossTenantQueryRes.status).toBe(403);
  });

  it('allows SUPER_ADMIN to target a specific tenant or operate platform-wide', async () => {
    const app = buildMiddlewareTestApp();
    const superToken = signAccessToken(
      {
        sub: 'super-1',
        customerId: null,
        role: ACTIVE_ROLES.SUPER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.SUPER_ADMIN,
        email: 'super@whatsappcrm.local',
      },
      testEnv
    );

    const globalRes = await request(app)
      .get('/protected')
      .set('Authorization', `Bearer ${superToken}`);
    expect(globalRes.status).toBe(200);
    expect(globalRes.body.data.tenantCustomerId).toBeNull();

    const scopedRes = await request(app)
      .get('/protected?customerId=tenant-2')
      .set('Authorization', `Bearer ${superToken}`);
    expect(scopedRes.status).toBe(200);
    expect(scopedRes.body.data.tenantCustomerId).toBe('tenant-2');
  });
});
