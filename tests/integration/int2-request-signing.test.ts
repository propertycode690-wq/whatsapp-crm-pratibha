import dns from 'node:dns/promises';
import crypto from 'node:crypto';
import express from 'express';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../src/config/env';
import { createLogger } from '../../src/config/logger';
import { decryptSecret, encryptSecret } from '../../src/common/utils/crypto';
import {
  buildSignatureHeaders,
  computeSignatureHex,
  generateSigningSecret,
  verifyRequestSignature,
} from '../../src/common/utils/requestSignature';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import { createAuthenticateApiKey } from '../../src/middleware/authenticateApiKey';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { createIngestRouter } from '../../src/modules/ingest/ingest.routes';
import { hashApiKey, IngestService, parseExplicitConsent } from '../../src/modules/ingest/ingest.service';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars!!',
});

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const KEY_LEGACY = 'wcrm_live_legacy_key_00000000000000000000000001';
const KEY_SIGNED = 'wcrm_live_signed_key_00000000000000000000000002';
const KEY_REQUIRED = 'wcrm_live_required_key_000000000000000000000003';
const KEY_REVOKED = 'wcrm_live_revoked_key_000000000000000000000004';
const KEY_T2 = 'wcrm_live_tenant2_key_000000000000000000000005';
const SECRET_SIGNED = generateSigningSecret();
const SECRET_REQUIRED = generateSigningSecret();
const SECRET_REVOKED = generateSigningSecret();
const SECRET_T2 = generateSigningSecret();

function keyRow(id: string, customerId: string, raw: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    customerId,
    integrationId: null,
    name: id,
    keyPrefix: raw.slice(0, 18),
    keyHash: hashApiKey(raw),
    lastUsedAt: null as Date | null,
    revokedAt: null as Date | null,
    createdAt: new Date(),
    signingSecretEncrypted: null as string | null,
    signatureRequired: false,
    ...extra,
  };
}

function createMock() {
  const keys = [
    keyRow('k-legacy', T1, KEY_LEGACY),
    keyRow('k-signed', T1, KEY_SIGNED, {
      signingSecretEncrypted: encryptSecret(SECRET_SIGNED, env),
    }),
    keyRow('k-required', T1, KEY_REQUIRED, {
      signingSecretEncrypted: encryptSecret(SECRET_REQUIRED, env),
      signatureRequired: true,
    }),
    keyRow('k-revoked', T1, KEY_REVOKED, {
      signingSecretEncrypted: encryptSecret(SECRET_REVOKED, env),
      revokedAt: new Date('2026-01-01T00:00:00Z'),
    }),
    keyRow('k-t2', T2, KEY_T2, {
      signingSecretEncrypted: encryptSecret(SECRET_T2, env),
      signatureRequired: true,
    }),
  ];
  const receipts: Array<{ customerId: string; externalEventId: string; id: string }> = [];
  const processed: Array<{ customerId: string; externalEventId: string }> = [];

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    customer: {
      findFirst: async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        status: 'Active',
        subscriptionExpiresAt: null,
      }),
    },
    integrationLicense: {
      findUnique: async ({ where }: { where: { customerId: string } }) => ({
        id: `lic-${where.customerId}`,
        status: 'Active',
      }),
    },
    workspaceApiKey: {
      findUnique: async ({ where }: { where: { keyHash: string } }) =>
        keys.find((k) => k.keyHash === where.keyHash) ?? null,
      findFirst: async ({ where }: { where: { id: string; customerId: string } }) =>
        keys.find((k) => k.id === where.id && k.customerId === where.customerId) ?? null,
      findMany: async ({ where }: { where: { customerId: string } }) =>
        keys.filter((k) => k.customerId === where.customerId),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = keyRow(`k-new-${keys.length}`, String(data.customerId), 'x'.repeat(30), {
          ...data,
        });
        keys.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = keys.find((k) => k.id === where.id);
        if (!found) throw new Error('not found');
        Object.assign(found, data);
        return found;
      },
    },
  };

  /** Real auth + real signature enforcement; only the event persistence is stubbed with receipt dedup/retry. */
  class TestIngestService extends IngestService {
    failNext = false;
    override async processInboundEvent(params: {
      customerId: string;
      integrationId?: string | null;
      dto: { externalEventId: string; eventType: string };
    }) {
      const existing = receipts.find(
        (r) => r.customerId === params.customerId && r.externalEventId === params.dto.externalEventId
      );
      if (existing) {
        return { duplicate: true, externalEventId: params.dto.externalEventId, receiptId: existing.id };
      }
      if (this.failNext) {
        this.failNext = false;
        throw new Error('downstream failure');
      }
      processed.push({ customerId: params.customerId, externalEventId: params.dto.externalEventId });
      const receipt = { id: `r-${receipts.length}`, customerId: params.customerId, externalEventId: params.dto.externalEventId };
      receipts.push(receipt);
      return { duplicate: false, externalEventId: params.dto.externalEventId, receiptId: receipt.id };
    }
  }

  const ingestService = new TestIngestService(() => prisma as unknown as PrismaClient, env);

  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use('/ingest', createIngestRouter({ env, ingestService }));
  const echoed: unknown[] = [];
  app.post(
    '/external/contacts',
    createAuthenticateApiKey(() => prisma as unknown as PrismaClient, env),
    (req, res) => {
      echoed.push({ customerId: req.apiKeyContext?.customerId, body: req.body });
      res.status(201).json({ ok: true, customerId: req.apiKeyContext?.customerId });
    }
  );
  app.use(createErrorHandler(createLogger(env), 'test'));

  return { app, keys, receipts, processed, ingestService, echoed, prisma };
}

function sign(secret: string, body: string, tsOffsetSec = 0) {
  const ts = String(Math.floor(Date.now() / 1000) + tsOffsetSec);
  return {
    'X-WCRM-Timestamp': ts,
    'X-WCRM-Signature': `sha256=${computeSignatureHex(secret, ts, body)}`,
  };
}

function eventBody(id: string) {
  return JSON.stringify({
    externalEventId: id,
    eventType: 'customer.upsert',
    data: { name: 'A', phone: '919800000001' },
  });
}

async function post(
  app: express.Express,
  path: string,
  key: string | null,
  body: string,
  headers: Record<string, string> = {}
) {
  let r = request(app).post(path).set('Content-Type', 'application/json');
  if (key) r = r.set('x-api-key', key);
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r.send(body);
}

describe('INT-2 signing primitives', () => {
  const secret = 'unit-secret';
  const body = '{"a":1}';

  it('round-trips and rejects wrong secret/body/format/clock', () => {
    const now = Date.now();
    const { timestamp, signature } = buildSignatureHeaders(secret, body, now);
    const base = { secret, rawBody: body, timestampHeader: timestamp, signatureHeader: signature, nowMs: now };
    expect(verifyRequestSignature(base)).toEqual({ ok: true });
    expect(verifyRequestSignature({ ...base, secret: 'other' })).toEqual({ ok: false, reason: 'signature_mismatch' });
    expect(verifyRequestSignature({ ...base, rawBody: '{"a":2}' })).toEqual({ ok: false, reason: 'signature_mismatch' });
    expect(verifyRequestSignature({ ...base, signatureHeader: signature.slice(7) })).toEqual({ ok: false, reason: 'malformed_signature' });
    expect(verifyRequestSignature({ ...base, signatureHeader: 'sha256=zz' })).toEqual({ ok: false, reason: 'malformed_signature' });
    expect(verifyRequestSignature({ ...base, timestampHeader: 'abc' })).toEqual({ ok: false, reason: 'malformed_timestamp' });
    expect(verifyRequestSignature({ ...base, rawBody: undefined })).toEqual({ ok: false, reason: 'missing_raw_body' });
  });

  it('enforces the tolerance window on both sides (default 300s) and its boundary', () => {
    const now = 1_800_000_000_000;
    const at = (offsetSec: number, tol?: number) => {
      const ts = String(Math.floor(now / 1000) + offsetSec);
      return verifyRequestSignature({
        secret,
        rawBody: body,
        timestampHeader: ts,
        signatureHeader: `sha256=${computeSignatureHex(secret, ts, body)}`,
        nowMs: now,
        ...(tol ? { toleranceSec: tol } : {}),
      });
    };
    expect(at(-300).ok).toBe(true);
    expect(at(300).ok).toBe(true);
    expect(at(-301)).toEqual({ ok: false, reason: 'timestamp_expired' });
    expect(at(301)).toEqual({ ok: false, reason: 'timestamp_in_future' });
    expect(at(-60, 30)).toEqual({ ok: false, reason: 'timestamp_expired' });
  });

  it('uses 300s default tolerance from env', () => {
    expect(env.INBOUND_SIGNATURE_TOLERANCE_SEC).toBe(300);
  });
});

describe('INT-2 inbound HMAC on /ingest/events', () => {
  let m: ReturnType<typeof createMock>;
  beforeEach(() => {
    m = createMock();
  });

  it('accepts a valid signature and processes the event', async () => {
    const body = eventBody('evt-1');
    const res = await post(m.app, '/ingest/events', KEY_SIGNED, body, sign(SECRET_SIGNED, body));
    expect(res.status).toBe(201);
    expect(res.body.data.duplicate).toBe(false);
  });

  it('keeps unsigned legacy clients working when signing is not required (with and without a secret)', async () => {
    const a = await post(m.app, '/ingest/events', KEY_LEGACY, eventBody('evt-l1'));
    expect(a.status).toBe(201);
    const b = await post(m.app, '/ingest/events', KEY_SIGNED, eventBody('evt-l2'));
    expect(b.status).toBe(201);
    const bearer = await request(m.app)
      .post('/ingest/events')
      .set('Authorization', `Bearer ${KEY_LEGACY}`)
      .set('Content-Type', 'application/json')
      .send(eventBody('evt-l3'));
    expect(bearer.status).toBe(201);
  });

  it('always validates a signature that is supplied, even when not required (never silently ignored)', async () => {
    const body = eventBody('evt-bad-1');
    const bad = await post(m.app, '/ingest/events', KEY_SIGNED, body, {
      'X-WCRM-Timestamp': String(Math.floor(Date.now() / 1000)),
      'X-WCRM-Signature': `sha256=${'0'.repeat(64)}`,
    });
    expect(bad.status).toBe(401);
    expect(m.processed).toHaveLength(0);

    // Supplying signature headers to a key that has no signing secret is rejected too.
    const noSecret = await post(m.app, '/ingest/events', KEY_LEGACY, body, sign('whatever', body));
    expect(noSecret.status).toBe(401);
  });

  it('returns 401 for unsigned requests when signatureRequired is enabled', async () => {
    const res = await post(m.app, '/ingest/events', KEY_REQUIRED, eventBody('evt-r1'));
    expect(res.status).toBe(401);
    expect(m.processed).toHaveLength(0);
    const ok = await post(m.app, '/ingest/events', KEY_REQUIRED, eventBody('evt-r2'), sign(SECRET_REQUIRED, eventBody('evt-r2')));
    expect(ok.status).toBe(201);
  });

  it('rejects missing timestamp, missing signature, malformed values, expired and future timestamps', async () => {
    const body = eventBody('evt-t1');
    const good = sign(SECRET_SIGNED, body);
    const cases: Array<Record<string, string>> = [
      { 'X-WCRM-Signature': good['X-WCRM-Signature'] },
      { 'X-WCRM-Timestamp': good['X-WCRM-Timestamp'] },
      { ...good, 'X-WCRM-Timestamp': 'not-a-number' },
      { ...good, 'X-WCRM-Signature': 'md5=abc' },
      { ...good, 'X-WCRM-Signature': good['X-WCRM-Signature'].replace('sha256=', '') },
      sign(SECRET_SIGNED, body, -301),
      sign(SECRET_SIGNED, body, 301),
    ];
    for (const headers of cases) {
      const res = await post(m.app, '/ingest/events', KEY_SIGNED, body, headers);
      expect(res.status).toBe(401);
    }
    expect(m.processed).toHaveLength(0);
  });

  it('rejects a tampered body, a signature over re-serialised JSON, and a wrong secret', async () => {
    const body = eventBody('evt-x1');
    const headers = sign(SECRET_SIGNED, body);
    const tampered = await post(m.app, '/ingest/events', KEY_SIGNED, eventBody('evt-x2'), headers);
    expect(tampered.status).toBe(401);

    // Same JSON value, different bytes (extra whitespace) -> must fail: exact raw bytes are signed.
    const spaced = body.replace('{', '{ ');
    const reformatted = await post(m.app, '/ingest/events', KEY_SIGNED, spaced, headers);
    expect(reformatted.status).toBe(401);

    const wrongSecret = await post(m.app, '/ingest/events', KEY_SIGNED, body, sign(SECRET_REQUIRED, body));
    expect(wrongSecret.status).toBe(401);
    expect(m.processed).toHaveLength(0);
  });

  it('rejects revoked keys even with a valid signature', async () => {
    const body = eventBody('evt-rev');
    const res = await post(m.app, '/ingest/events', KEY_REVOKED, body, sign(SECRET_REVOKED, body));
    expect(res.status).toBe(401);
    expect(m.processed).toHaveLength(0);
  });

  it('isolates tenants: a tenant 1 signature cannot be used with tenant 2 key and events land in the key tenant', async () => {
    const body = eventBody('evt-iso');
    const cross = await post(m.app, '/ingest/events', KEY_T2, body, sign(SECRET_SIGNED, body));
    expect(cross.status).toBe(401);

    const ok = await post(m.app, '/ingest/events', KEY_T2, body, sign(SECRET_T2, body));
    expect(ok.status).toBe(201);
    expect(m.processed).toEqual([{ customerId: T2, externalEventId: 'evt-iso' }]);
    // Same event id under tenant 1 is independent (dedup is per tenant).
    const t1 = await post(m.app, '/ingest/events', KEY_SIGNED, body, sign(SECRET_SIGNED, body));
    expect(t1.status).toBe(201);
  });

  it('preserves deduplication and retry: replay returns duplicate, failed event can be retried with same id', async () => {
    const body = eventBody('evt-dup');
    const first = await post(m.app, '/ingest/events', KEY_SIGNED, body, sign(SECRET_SIGNED, body));
    expect(first.status).toBe(201);
    const replay = await post(m.app, '/ingest/events', KEY_SIGNED, body, sign(SECRET_SIGNED, body));
    expect(replay.status).toBe(200);
    expect(replay.body.data.duplicate).toBe(true);
    expect(m.processed).toHaveLength(1);

    m.ingestService.failNext = true;
    const retryBody = eventBody('evt-retry');
    const failed = await post(m.app, '/ingest/events', KEY_SIGNED, retryBody, sign(SECRET_SIGNED, retryBody));
    expect(failed.status).toBeGreaterThanOrEqual(500);
    const retried = await post(m.app, '/ingest/events', KEY_SIGNED, retryBody, sign(SECRET_SIGNED, retryBody));
    expect(retried.status).toBe(201);
    expect(retried.body.data.duplicate).toBe(false);
  });

  it('does not leak secrets or signatures in error responses', async () => {
    const body = eventBody('evt-leak');
    const headers = sign(SECRET_SIGNED, body, -1000);
    const res = await post(m.app, '/ingest/events', KEY_SIGNED, body, headers);
    const text = JSON.stringify(res.body);
    expect(res.status).toBe(401);
    expect(text).not.toContain(SECRET_SIGNED);
    expect(text).not.toContain(headers['X-WCRM-Signature'].slice(7));
    expect(text).not.toMatch(/expired|future|mismatch/i);
  });
});

describe('INT-2 inbound HMAC on API-key middleware (/external/contacts)', () => {
  let m: ReturnType<typeof createMock>;
  beforeEach(() => {
    m = createMock();
  });
  const body = JSON.stringify({ contacts: [{ name: 'A', phone: '+919800000001' }] });

  it('accepts valid signatures, legacy unsigned, and rejects invalid/required-unsigned/revoked', async () => {
    expect((await post(m.app, '/external/contacts', KEY_SIGNED, body, sign(SECRET_SIGNED, body))).status).toBe(201);
    expect((await post(m.app, '/external/contacts', KEY_LEGACY, body)).status).toBe(201);
    expect((await post(m.app, '/external/contacts', KEY_REQUIRED, body)).status).toBe(401);
    expect((await post(m.app, '/external/contacts', KEY_REQUIRED, body, sign(SECRET_REQUIRED, body, -400))).status).toBe(401);
    expect((await post(m.app, '/external/contacts', KEY_SIGNED, body + ' ', sign(SECRET_SIGNED, body))).status).toBe(401);
    expect((await post(m.app, '/external/contacts', KEY_REVOKED, body, sign(SECRET_REVOKED, body))).status).toBe(401);
    expect((await post(m.app, '/external/contacts', KEY_T2, body, sign(SECRET_SIGNED, body))).status).toBe(401);
    const t2 = await post(m.app, '/external/contacts', KEY_T2, body, sign(SECRET_T2, body));
    expect(t2.status).toBe(201);
    expect(t2.body.customerId).toBe(T2);
    expect(m.echoed).toHaveLength(3);
  });
});

describe('INT-2 signing secret management', () => {
  let m: ReturnType<typeof createMock>;
  beforeEach(() => {
    m = createMock();
  });

  it('issues the secret once, stores it encrypted, and never lists it', async () => {
    const created = await m.ingestService.createApiKey(T1, { name: 'New Key', enableSigning: true });
    expect(created.signingSecret).toMatch(/^whsec_/);
    expect(created.signingEnabled).toBe(true);
    expect(created.signatureRequired).toBe(false);
    expect(JSON.stringify(created)).not.toContain('signingSecretEncrypted');
    const stored = m.keys.find((k) => k.id.startsWith('k-new'))!;
    expect(stored.signingSecretEncrypted).not.toContain(created.signingSecret!);
    expect(decryptSecret(stored.signingSecretEncrypted!, env)).toBe(created.signingSecret);

    const listed = await m.ingestService.listApiKeys(T1);
    const text = JSON.stringify(listed);
    expect(text).not.toContain('whsec_');
    expect(text).not.toContain('signingSecretEncrypted');
    expect(listed.keys.find((k) => k.id === 'k-required')).toMatchObject({ signingEnabled: true, signatureRequired: true });
    expect(listed.keys.find((k) => k.id === 'k-legacy')).toMatchObject({ signingEnabled: false, signatureRequired: false });
  });

  it('creating a key without signing options is unchanged (no secret, not required)', async () => {
    const created = await m.ingestService.createApiKey(T1, { name: 'Plain' });
    expect(created.signingSecret).toBeUndefined();
    expect(created.signingEnabled).toBe(false);
  });

  it('enables signing on a legacy key, rotates the secret (old one stops working), and toggles required', async () => {
    const issued = await m.ingestService.updateApiKeySigning(T1, 'k-legacy', { rotateSecret: true });
    expect(issued.signingSecret).toMatch(/^whsec_/);
    const body = eventBody('evt-enable');
    expect((await post(m.app, '/ingest/events', KEY_LEGACY, body, sign(issued.signingSecret!, body))).status).toBe(201);

    const rotated = await m.ingestService.updateApiKeySigning(T1, 'k-legacy', { rotateSecret: true });
    const body2 = eventBody('evt-rotated');
    expect((await post(m.app, '/ingest/events', KEY_LEGACY, body2, sign(issued.signingSecret!, body2))).status).toBe(401);
    expect((await post(m.app, '/ingest/events', KEY_LEGACY, body2, sign(rotated.signingSecret!, body2))).status).toBe(201);

    const required = await m.ingestService.updateApiKeySigning(T1, 'k-legacy', { signatureRequired: true });
    expect(required.signingSecret).toBeUndefined();
    expect((await post(m.app, '/ingest/events', KEY_LEGACY, eventBody('evt-u'))).status).toBe(401);
    await m.ingestService.updateApiKeySigning(T1, 'k-legacy', { signatureRequired: false });
    expect((await post(m.app, '/ingest/events', KEY_LEGACY, eventBody('evt-u2'))).status).toBe(201);
  });

  it('is tenant scoped, rejects revoked keys and empty updates; regenerate carries signing config', async () => {
    await expect(m.ingestService.updateApiKeySigning(T2, 'k-signed', { rotateSecret: true })).rejects.toThrow(/not found/i);
    await expect(m.ingestService.updateApiKeySigning(T1, 'k-revoked', { rotateSecret: true })).rejects.toThrow(/revoked/i);
    await expect(m.ingestService.updateApiKeySigning(T1, 'k-signed', {})).rejects.toThrow();
    await expect(m.ingestService.updateApiKeySigning(T1, 'k-legacy', { signatureRequired: false })).rejects.toThrow();

    const regen = await m.ingestService.regenerateApiKey(T1, 'k-required');
    expect(regen.signingSecret).toMatch(/^whsec_/);
    expect(regen.signatureRequired).toBe(true);
    const plain = await m.ingestService.regenerateApiKey(T1, 'k-legacy');
    expect(plain.signingSecret).toBeUndefined();
    expect(plain.signingEnabled).toBe(false);
  });
});

describe('INT-2 outbound workflow webhook signing', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('{}', { status: 200 }));
  });
  afterEach(() => vi.restoreAllMocks());

  async function runWebhook(config: Record<string, unknown>) {
    const prisma = {
      automationExecution: { create: async ({ data }: { data: Record<string, unknown> }) => ({ id: 'ex-1', ...data }) },
    } as unknown as PrismaClient;
    const svc = new AutomationsService(() => prisma);
    const graph = {
      version: 1,
      nodes: [
        { id: 't', type: 'trigger', label: 'T', config: {} },
        { id: 'w', type: 'webhook', label: 'W', config: { url: 'https://hooks.example.com/crm', bodyTemplate: '{"phone":"{{phone}}"}', ...config } },
      ],
      edges: [{ id: 'e', source: 't', target: 'w', condition: 'default' }],
    };
    await svc.executeWorkflowGraph({
      automation: { id: 'a1', name: 'A', customerId: T1 },
      graph,
      recipientName: 'N',
      recipientPhone: '+919800000001',
      isTest: true,
    } as never);
    const call = fetchSpy.mock.calls[0]!;
    const init = call[1] as { headers: Record<string, string>; body: string };
    return init;
  }

  it('v1 mode sends X-WCRM-Timestamp and sha256= signature that a receiver can verify', async () => {
    const init = await runWebhook({ secret: 'hook-secret', signatureVersion: 'v1' });
    expect(init.headers['X-WCRM-Timestamp']).toMatch(/^\d{10}$/);
    expect(init.headers['X-WCRM-Signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(init.headers['X-WCRM-Signature-V1']).toBeUndefined();
    expect(
      verifyRequestSignature({
        secret: 'hook-secret',
        rawBody: init.body,
        timestampHeader: init.headers['X-WCRM-Timestamp'],
        signatureHeader: init.headers['X-WCRM-Signature'],
      })
    ).toEqual({ ok: true });
    expect(
      verifyRequestSignature({
        secret: 'hook-secret',
        rawBody: init.body + 'x',
        timestampHeader: init.headers['X-WCRM-Timestamp'],
        signatureHeader: init.headers['X-WCRM-Signature'],
      }).ok
    ).toBe(false);
  });

  it('default mode keeps the legacy X-WCRM-Signature intact and adds timestamp + V1 signature', async () => {
    const init = await runWebhook({ secret: 'hook-secret' });
    const legacy = crypto.createHmac('sha256', 'hook-secret').update(init.body).digest('hex');
    expect(init.headers['X-WCRM-Signature']).toBe(legacy);
    expect(
      verifyRequestSignature({
        secret: 'hook-secret',
        rawBody: init.body,
        timestampHeader: init.headers['X-WCRM-Timestamp'],
        signatureHeader: init.headers['X-WCRM-Signature-V1'],
      })
    ).toEqual({ ok: true });
  });

  it('sends no signature headers when no secret is configured', async () => {
    const init = await runWebhook({});
    expect(init.headers['X-WCRM-Signature']).toBeUndefined();
    expect(init.headers['X-WCRM-Timestamp']).toBeUndefined();
  });
});

describe('Instagram consent functionality remains intact', () => {
  it('parseExplicitConsent behaves as before', () => {
    expect(parseExplicitConsent('yes')).toBe('Opted_In');
    expect(parseExplicitConsent(false)).toBe('Opted_Out');
    expect(parseExplicitConsent('maybe')).toBeUndefined();
  });
});
