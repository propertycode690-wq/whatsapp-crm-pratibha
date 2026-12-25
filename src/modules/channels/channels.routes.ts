import { Router } from 'express';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../common/constants/roles';
import { TemplatesService } from '../templates/templates.service';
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
  const templatesService = new TemplatesService(getPrismaClient, env);
  const channelsService =
    options.channelsService ??
    new ChannelsService(getPrismaClient, env, undefined, (customerId, actor) =>
      templatesService.syncFromMeta({
        userId: actor.userId,
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        tenantCustomerId: customerId,
      })
    );
  const controller = new ChannelsController(channelsService);
  const authenticate = createAuthenticateJwt(env);

  const channelConnectLimiter = createRateLimiter({
    name: 'whatsapp-channel-connect',
    windowMs: 15 * 60_000,
    max: 30,
    env,
  });

  // Meta allows only 10 registrations per number in 72 hours, and codes can be guessed
  const numberActivationLimiter = createRateLimiter({
    name: 'whatsapp-number-activation',
    windowMs: 15 * 60_000,
    max: 10,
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
    '/whatsapp/connect-existing',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    channelConnectLimiter,
    asyncHandler(controller.connectExistingWhatsApp)
  );
  router.get(
    '/whatsapp/number',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    asyncHandler(controller.getWhatsAppNumberStatus)
  );
  router.post(
    '/whatsapp/number/request-code',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    numberActivationLimiter,
    asyncHandler(controller.requestWhatsAppNumberCode)
  );
  router.post(
    '/whatsapp/number/verify-code',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    numberActivationLimiter,
    asyncHandler(controller.verifyWhatsAppNumberCode)
  );
  router.post(
    '/whatsapp/number/activate',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    numberActivationLimiter,
    asyncHandler(controller.activateWhatsAppNumber)
  );
  router.post(
    '/whatsapp/disconnect',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    channelConnectLimiter,
    asyncHandler(controller.disconnectWhatsApp)
  );

  router.post(
    '/telegram/connect',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    channelConnectLimiter,
    asyncHandler(controller.connectTelegram)
  );
  router.post(
    '/telegram/disconnect',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    channelConnectLimiter,
    asyncHandler(controller.disconnectTelegram)
  );
  router.get('/telegram/subscribers', asyncHandler(controller.listTelegramSubscribers));

  return router;
}
