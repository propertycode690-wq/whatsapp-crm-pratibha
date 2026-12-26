import { Router } from 'express';
import { z } from 'zod';
import { BadRequestError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import {
  googleAdsLeadWebhookDtoSchema,
  inboundEventDtoSchema,
  enforceInboundSignature,
  IngestService,
  publicLeadDtoSchema,
} from './ingest.service';

const customerIdParamsSchema = z.object({
  customerId: z.string().uuid('Valid customerId is required'),
});

const PUBLIC_RATE_WINDOW_MS = 15 * 60 * 1000;
const PUBLIC_RATE_MAX = 25;
const publicIpBuckets = new Map<string, { count: number; resetAt: number }>();

function enforcePublicLeadRateLimit(ip: string): void {
  const now = Date.now();
  const key = ip || 'unknown';
  const entry = publicIpBuckets.get(key);
  if (!entry || entry.resetAt <= now) {
    publicIpBuckets.set(key, { count: 1, resetAt: now + PUBLIC_RATE_WINDOW_MS });
    return;
  }
  if (entry.count >= PUBLIC_RATE_MAX) {
    throw new BadRequestError('Too many submissions. Please try again later.');
  }
  entry.count += 1;
}

export interface CreateIngestRouterOptions {
  env?: AppEnv;
  ingestService?: IngestService;
}

export function createIngestRouter(options: CreateIngestRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const service = options.ingestService ?? new IngestService(getPrismaClient, env);
  const router = Router();

  // Client Existing Software Inbound REST API & Webhook
  router.post(
    '/events',
    asyncHandler(async (req, res) => {
      const headerKey = req.get('x-api-key');
      const authHeader = req.get('authorization');
      const bearerKey = authHeader?.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : undefined;

      const apiKey = await service.authenticateApiKey(headerKey || bearerKey);
      // INT-2: optional (or required) HMAC over the exact raw request bytes.
      enforceInboundSignature({
        key: apiKey,
        rawBody: (req as typeof req & { rawBody?: Buffer }).rawBody,
        getHeader: (name) => req.get(name),
        env,
      });
      const idempotencyHeader = req.get('x-idempotency-key')?.trim();
      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? {
              ...(req.body as Record<string, unknown>),
              ...(!('externalEventId' in req.body) && idempotencyHeader
                ? { externalEventId: idempotencyHeader }
                : {}),
            }
          : req.body;

      const dto = inboundEventDtoSchema.parse(rawBody);
      const result = await service.processInboundEvent({
        customerId: apiKey.customerId,
        integrationId: apiKey.integrationId,
        dto,
      });

      sendSuccess(res, result, result.duplicate ? 200 : 201);
    })
  );

  // Separate Google Ads Lead Form Webhook
  router.post(
    '/google-ads/:customerId',
    asyncHandler(async (req, res) => {
      const { customerId } = customerIdParamsSchema.parse(req.params);
      const payload = googleAdsLeadWebhookDtoSchema.parse(req.body);
      const result = await service.ingestGoogleAdsWebhook(customerId, payload);
      sendSuccess(res, result, 201);
    })
  );

  // Public Website Lead Form Submission -> Shared Leads Pool
  router.post(
    '/public-lead',
    asyncHandler(async (req, res) => {
      enforcePublicLeadRateLimit(req.ip || '');
      const dto = publicLeadDtoSchema.parse(req.body);
      const result = await service.ingestPublicLead(dto);
      sendSuccess(res, result, 201);
    })
  );

  return router;
}

