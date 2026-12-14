import { Router } from 'express';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { createRateLimiter } from '../../middleware/rateLimit';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import { ChannelsController } from './channels.controller';
import { ChannelsService } from './channels.service';

export interface CreateChannelsRouterOptions {
  env?: AppEnv;
  channelsService?: ChannelsService;
}

export function createChannelsRouter(options: CreateChannelsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const channelsService = options.channelsService ?? new ChannelsService(getPrismaClient, env);
  const controller = new ChannelsController(channelsService);
  const authenticate = createAuthenticateJwt(env);

  const channelConnectLimiter = createRateLimiter({
    name: 'whatsapp-channel-connect',
    windowMs: 15 * 60_000,
    max: 30,
    env,
  });

  const router = Router();
  router.use(authenticate, enforceTenantScope());

  router.get('/', asyncHandler(controller.list));
  router.get('/whatsapp/status', asyncHandler(controller.getWhatsAppStatus));
  router.get(
    '/whatsapp/embedded-signup/session',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    channelConnectLimiter,
    asyncHandler(controller.createEmbeddedSignupSession)
  );
  router.post(
    '/whatsapp/connect',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    channelConnectLimiter,
    asyncHandler(controller.connectWhatsApp)
  );
  router.post(
    '/whatsapp/embedded-signup',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    channelConnectLimiter,
    asyncHandler(controller.embeddedSignupWhatsApp)
  );
  router.post(
    '/whatsapp/disconnect',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    channelConnectLimiter,
    asyncHandler(controller.disconnectWhatsApp)
  );

  return router;
}
