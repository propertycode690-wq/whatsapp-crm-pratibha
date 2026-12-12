import { Router } from 'express';
import { ACTIVE_ROLES } from '../../common/constants/roles';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { requireRoles } from '../../middleware/requireRoles';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';

export interface CreateBillingRouterOptions {
  env?: AppEnv;
  billingService?: BillingService;
}

export function createBillingRouter(options: CreateBillingRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const billingService = options.billingService ?? new BillingService(getPrismaClient);
  const controller = new BillingController(billingService);
  const authenticate = createAuthenticateJwt(env);

  const router = Router();
  router.use(authenticate, requireRoles(ACTIVE_ROLES.SUPER_ADMIN));

  router.get('/overview', asyncHandler(controller.overview));
  router.post('/adjust', asyncHandler(controller.adjust));
  router.put('/pricing', asyncHandler(controller.updatePricing));

  return router;
}
