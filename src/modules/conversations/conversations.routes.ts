import { Router } from 'express';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { createRateLimiter } from '../../middleware/rateLimit';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';
import { registerHandoverRoutes } from '../handover/handover.routes';
import { HandoverService } from '../handover/handover.service';

export interface CreateConversationsRouterOptions {
  env?: AppEnv;
  conversationsService?: ConversationsService;
  handoverService?: HandoverService;
}

export function createConversationsRouter(
  options: CreateConversationsRouterOptions = {}
): Router {
  const env = options.env ?? getEnv();
  const conversationsService =
    options.conversationsService ?? new ConversationsService(getPrismaClient);
  const controller = new ConversationsController(conversationsService);
  const authenticate = createAuthenticateJwt(env);

  const outboundMessageLimiter = createRateLimiter({
    name: 'outbound-message-send',
    windowMs: 60_000,
    max: 120,
    env,
  });

  const router = Router();
  router.use(authenticate, enforceTenantScope());

  router.get('/', asyncHandler(controller.list));
  router.post('/', asyncHandler(controller.create));
  router.post('/media', outboundMessageLimiter, asyncHandler(controller.uploadMedia));
  router.get('/media/:mediaId', asyncHandler(controller.getMedia));
  router.patch('/:id', asyncHandler(controller.update));
  router.delete(
    '/:id',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    asyncHandler(controller.remove)
  );
  router.get('/:id/messages', asyncHandler(controller.listMessages));
  router.post('/:id/messages', outboundMessageLimiter, asyncHandler(controller.sendMessage));
  registerHandoverRoutes(router, options.handoverService ?? new HandoverService(getPrismaClient));

  return router;
}

export function createMessagesRouter(options: CreateConversationsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const conversationsService =
    options.conversationsService ?? new ConversationsService(getPrismaClient);
  const controller = new ConversationsController(conversationsService);
  const authenticate = createAuthenticateJwt(env);

  const retryMessageLimiter = createRateLimiter({
    name: 'outbound-message-retry',
    windowMs: 60_000,
    max: 60,
    env,
  });

  const router = Router();
  router.use(authenticate, enforceTenantScope());
  router.post('/:id/retry', retryMessageLimiter, asyncHandler(controller.retryMessage));

  return router;
}
