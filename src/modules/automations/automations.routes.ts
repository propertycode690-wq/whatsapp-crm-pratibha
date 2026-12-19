import { Router } from 'express';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import { AutomationsController } from './automations.controller';
import { AutomationsService } from './automations.service';

export interface CreateAutomationsRouterOptions {
  env?: AppEnv;
  automationsService?: AutomationsService;
}

export function createAutomationsRouter(options: CreateAutomationsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const automationsService = options.automationsService ?? new AutomationsService(getPrismaClient);
  const controller = new AutomationsController(automationsService);
  const authenticate = createAuthenticateJwt(env);

  const router = Router();
  router.use(
    authenticate,
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get('/', asyncHandler(controller.list));
  router.get('/executions', asyncHandler(controller.listExecutions));
  router.post('/', asyncHandler(controller.create));
  router.patch('/:id', asyncHandler(controller.update));
  router.delete('/:id', asyncHandler(controller.remove));
  router.post('/:id/test', asyncHandler(controller.testRun));
  router.post('/:id/execute', asyncHandler(controller.execute));

  return router;
}
