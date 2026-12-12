import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../src/app';
import { BadRequestError } from '../../src/common/errors/AppError';
import { parseEnv } from '../../src/config/env';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  PORT: '4000',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
});

describe('Phase 1 Express Foundation Smoke Tests', () => {
  it('GET /health returns 200 and server liveness without DB/Redis', async () => {
    const app = createApp({ env: testEnv });
    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('ok');
    expect(res.body.data.service).toBe('whatsappcrm-backend');
  });

  it('GET /ready returns 503 and truthfully reports postgres and redis as not_configured', async () => {
    const app = createApp({ env: testEnv });
    const res = await request(app).get('/ready');

    expect(res.status).toBe(503);
    expect(res.body.success).toBe(true);
    expect(res.body.data.ready).toBe(false);
    expect(res.body.data.dependencies.postgres.status).toBe('not_configured');
    expect(res.body.data.dependencies.redis.status).toBe('not_configured');
  });

  it('GET /ready returns 200 when postgres is connected', async () => {
    const app = createApp({
      env: testEnv,
      checkReadiness: () => ({
        postgres: { status: 'connected', detail: 'PostgreSQL connected' },
        redis: { status: 'not_configured', detail: 'Redis scheduled for later phase' },
      }),
    });
    const res = await request(app).get('/ready');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.ready).toBe(true);
    expect(res.body.data.dependencies.postgres.status).toBe('connected');
    expect(res.body.data.dependencies.redis.status).toBe('not_configured');
  });

  it('GET /api/docs/ serves Swagger UI', async () => {
    const app = createApp({ env: testEnv });
    const res = await request(app).get('/api/docs/');

    expect(res.status).toBe(200);
    expect(res.text).toContain('Swagger UI');
  });

  it('allows configured CORS origin and blocks unauthorized origin', async () => {
    const app = createApp({ env: testEnv });

    const allowed = await request(app).get('/health').set('Origin', 'http://localhost:3000');
    expect(allowed.status).toBe(200);
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');

    const blocked = await request(app).get('/health').set('Origin', 'http://unauthorized.example.com');
    expect(blocked.status).toBe(403);
    expect(blocked.body.success).toBe(false);
    expect(blocked.body.error.code).toBe('CORS_FORBIDDEN');
  });

  it('returns structured JSON 404 for unknown routes', async () => {
    const app = createApp({ env: testEnv });
    const res = await request(app).get('/api/v1/does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      success: false,
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found: GET /api/v1/does-not-exist',
      },
    });
  });

  it('handles AppError, ZodError, and unexpected 500 errors centrally', async () => {
    const prodEnv = parseEnv({
      NODE_ENV: 'production',
      PORT: '4000',
      API_PREFIX: '/api/v1',
      CORS_ORIGINS: 'http://localhost:3000',
    });

    const app = createApp({
      env: prodEnv,
      registerTestRoutes(expressApp) {
        expressApp.get('/__test/bad-request', (_req, _res, next) => {
          next(new BadRequestError('Invalid payload', [{ field: 'email', message: 'Invalid' }]));
        });
        expressApp.get('/__test/zod', (_req, _res, next) => {
          try {
            z.object({ count: z.number() }).parse({ count: 'abc' });
          } catch (err) {
            next(err);
          }
        });
        expressApp.get('/__test/crash', (_req, _res, next) => {
          next(new Error('sensitive internal db string'));
        });
      },
    });

    const badReq = await request(app).get('/__test/bad-request');
    expect(badReq.status).toBe(400);
    expect(badReq.body.error.code).toBe('BAD_REQUEST');

    const zodRes = await request(app).get('/__test/zod');
    expect(zodRes.status).toBe(400);
    expect(zodRes.body.error.code).toBe('VALIDATION_ERROR');

    const crashRes = await request(app).get('/__test/crash');
    expect(crashRes.status).toBe(500);
    expect(crashRes.body.error.code).toBe('INTERNAL_SERVER_ERROR');
    expect(crashRes.body.error.message).not.toContain('sensitive internal db string');
  });
});
