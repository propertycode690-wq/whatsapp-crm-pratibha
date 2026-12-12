import { Router } from 'express';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import { ContactsController } from './contacts.controller';
import { ContactsService } from './contacts.service';

export interface CreateContactsRouterOptions {
  env?: AppEnv;
  contactsService?: ContactsService;
}

export function createContactsRouter(options: CreateContactsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const contactsService = options.contactsService ?? new ContactsService(getPrismaClient);
  const controller = new ContactsController(contactsService);
  const authenticate = createAuthenticateJwt(env);

  const router = Router();
  router.use(authenticate, enforceTenantScope());

  router.get(
    '/export',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    asyncHandler(controller.exportCsv)
  );

  router.post(
    '/import',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    asyncHandler(controller.bulkImport)
  );

  router.get('/', asyncHandler(controller.list));
  router.get('/:id', asyncHandler(controller.getById));
  router.post('/', asyncHandler(controller.create));
  router.patch('/:id', asyncHandler(controller.update));
  router.delete(
    '/:id',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    asyncHandler(controller.remove)
  );

  return router;
}
