import { Router } from 'express';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

export interface CreateUsersRouterOptions {
  env?: AppEnv;
  usersService?: UsersService;
}

export function createUsersRouter(options: CreateUsersRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const usersService = options.usersService ?? new UsersService(getPrismaClient);
  const controller = new UsersController(usersService);
  const authenticate = createAuthenticateJwt(env);

  const router = Router();
  router.use(
    authenticate,
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get('/', asyncHandler(controller.list));
  router.post('/', asyncHandler(controller.create));
  router.patch('/:id', asyncHandler(controller.update));
  router.patch('/:id/status', asyncHandler(controller.updateStatus));
  router.delete('/:id', asyncHandler(controller.remove));

  return router;
}
