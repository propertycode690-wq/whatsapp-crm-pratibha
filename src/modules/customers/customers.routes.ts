import { Router } from 'express';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../common/constants/roles';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { requireDashboardTiers, requireRoles } from '../../middleware/requireRoles';
import { CustomersController } from './customers.controller';
import { CustomersService } from './customers.service';

export interface CreateCustomersRouterOptions {
  env?: AppEnv;
  customersService?: CustomersService;
}

export function createCustomersRouter(options: CreateCustomersRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const customersService = options.customersService ?? new CustomersService(getPrismaClient);
  const controller = new CustomersController(customersService);
  const authenticate = createAuthenticateJwt(env);

  const router = Router();
  router.use(authenticate);

  router.get(
    '/current',
    requireDashboardTiers(DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope(),
    asyncHandler(controller.getCurrent)
  );

  router.get('/', requireRoles(ACTIVE_ROLES.SUPER_ADMIN), asyncHandler(controller.list));
  router.post('/', requireRoles(ACTIVE_ROLES.SUPER_ADMIN), asyncHandler(controller.create));
  router.get('/:id', requireRoles(ACTIVE_ROLES.SUPER_ADMIN), asyncHandler(controller.getById));
  router.patch('/:id', requireRoles(ACTIVE_ROLES.SUPER_ADMIN), asyncHandler(controller.update));
  router.post(
    '/:id/subscription/renew',
    requireRoles(ACTIVE_ROLES.SUPER_ADMIN),
    asyncHandler(controller.renewSubscription)
  );
  router.get(
    '/:id/subscription/history',
    requireRoles(ACTIVE_ROLES.SUPER_ADMIN),
    asyncHandler(controller.subscriptionHistory)
  );
  router.patch(
    '/:id/status',
    requireRoles(ACTIVE_ROLES.SUPER_ADMIN),
    asyncHandler(controller.updateStatus)
  );
  router.patch(
    '/:id/reselling',
    requireRoles(ACTIVE_ROLES.SUPER_ADMIN),
    asyncHandler(controller.updateReselling)
  );

  return router;
}
