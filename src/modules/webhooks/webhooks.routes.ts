import { Router } from 'express';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createRateLimiter } from '../../middleware/rateLimit';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

export interface CreateWebhooksRouterOptions {
  env?: AppEnv;
  webhooksService?: WebhooksService;
}

export function createWebhooksRouter(options: CreateWebhooksRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const webhooksService = options.webhooksService ?? new WebhooksService(getPrismaClient, env);
  const controller = new WebhooksController(webhooksService);

  const webhookVerifyLimiter = createRateLimiter({
    name: 'meta-webhook-verify',
    windowMs: 60_000,
    max: 60,
    env,
    keyGenerator: (req) => req.ip || 'unknown',
  });

  // High burst threshold to allow legitimate Meta webhook traffic while blocking abusive floods
  const webhookPostLimiter = createRateLimiter({
    name: 'meta-webhook-post',
    windowMs: 60_000,
    max: 1200,
    env,
    keyGenerator: (req) => req.ip || 'unknown',
  });

  const router = Router();
  router.get('/meta', webhookVerifyLimiter, controller.verifyMeta);
  router.post('/meta', webhookPostLimiter, asyncHandler(controller.receiveMeta));
  router.post('/telegram/:channelAccountId', webhookPostLimiter, asyncHandler(controller.receiveTelegram));

  return router;
}
