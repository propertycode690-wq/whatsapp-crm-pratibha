import { Router } from 'express';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

export interface CreateNotificationsRouterOptions {
  env?: AppEnv;
  notificationsService?: NotificationsService;
}

export function createNotificationsRouter(options: CreateNotificationsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const notificationsService =
    options.notificationsService ?? new NotificationsService(getPrismaClient);
  const controller = new NotificationsController(notificationsService);
  const authenticate = createAuthenticateJwt(env);

  const router = Router();
  router.use(authenticate, enforceTenantScope());

  router.get('/', asyncHandler(controller.list));
  router.post('/read-all', asyncHandler(controller.markAllAsRead));
  router.patch('/:id/read', asyncHandler(controller.markAsRead));

  return router;
}
