import { Router } from 'express';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { createRateLimiter } from '../../middleware/rateLimit';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import { CampaignsController } from './campaigns.controller';
import { CampaignsService } from './campaigns.service';

export interface CreateCampaignsRouterOptions {
  env?: AppEnv;
  campaignsService?: CampaignsService;
}

export function createCampaignsRouter(options: CreateCampaignsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const campaignsService = options.campaignsService ?? new CampaignsService(getPrismaClient);
  const controller = new CampaignsController(campaignsService);
  const authenticate = createAuthenticateJwt(env);

  const router = Router();
  router.use(authenticate);

  const testSendLimiter = createRateLimiter({
    name: 'campaign-test-send',
    windowMs: 60_000,
    max: 15,
    env,
    keyGenerator: (req) => req.tenantCustomerId || req.user?.userId || req.ip || 'unknown',
  });

  // Failed contacts visibility is permitted for Super Admin, Customer Admin, and Agent (tenant-scoped)
  router.get(
    '/failed-recipients',
    requireDashboardTiers(
      DASHBOARD_TIERS.SUPER_ADMIN,
      DASHBOARD_TIERS.CUSTOMER_ADMIN,
      DASHBOARD_TIERS.AGENT
    ),
    enforceTenantScope(),
    asyncHandler(controller.listFailedRecipients)
  );
  router.get(
    '/:id/failed-recipients',
    requireDashboardTiers(
      DASHBOARD_TIERS.SUPER_ADMIN,
      DASHBOARD_TIERS.CUSTOMER_ADMIN,
      DASHBOARD_TIERS.AGENT
    ),
    enforceTenantScope(),
    asyncHandler(controller.listCampaignFailedRecipients)
  );

  router.use(
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get('/', asyncHandler(controller.list));
  router.post('/estimate', asyncHandler(controller.estimate));
  router.post('/test-send', testSendLimiter, asyncHandler(controller.testSend));
  router.get('/:id', asyncHandler(controller.getById));
  router.post('/', asyncHandler(controller.create));
  router.patch('/:id', asyncHandler(controller.update));
  router.delete('/:id', asyncHandler(controller.remove));
  router.post('/:id/send', asyncHandler(controller.send));
  router.post('/:id/pause', asyncHandler(controller.pause));
  router.post('/:id/resume', asyncHandler(controller.resume));
  router.post('/:id/cancel', asyncHandler(controller.cancel));
  router.post('/:id/retry-failed', asyncHandler(controller.retryFailed));

  return router;
}

export function createAudiencesRouter(options: CreateCampaignsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const campaignsService = options.campaignsService ?? new CampaignsService(getPrismaClient);
  const controller = new CampaignsController(campaignsService);
  const authenticate = createAuthenticateJwt(env);

  const router = Router();
  router.use(
    authenticate,
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get('/', asyncHandler(controller.listAudiences));
  router.post('/import-csv', asyncHandler(controller.importAudienceCsv));
  router.delete('/:id', asyncHandler(controller.deleteAudience));

  return router;
}
