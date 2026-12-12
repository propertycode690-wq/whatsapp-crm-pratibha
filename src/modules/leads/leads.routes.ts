import { Router } from 'express';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import { LeadsController } from './leads.controller';
import { LeadsService } from './leads.service';

export interface CreateLeadsRouterOptions {
  env?: AppEnv;
  leadsService?: LeadsService;
}

export function createLeadsRouter(options: CreateLeadsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const leadsService = options.leadsService ?? new LeadsService(getPrismaClient);
  const controller = new LeadsController(leadsService);
  const authenticate = createAuthenticateJwt(env);

  const router = Router();
  // Shared Leads Pool: SUPER_ADMIN and all CUSTOMER_ADMINs access shared leads;
  // AGENT visibility (assigned + own-tenant unassigned) is enforced in LeadsService.
  router.use(authenticate, (req, _res, next) => {
    req.tenantCustomerId = req.user?.customerId ?? null;
    next();
  });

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
  router.post('/', asyncHandler(controller.create));
  router.patch('/:id', asyncHandler(controller.update));
  router.post('/:id/notes', asyncHandler(controller.addNote));
  router.post('/:id/claim', asyncHandler(controller.claim));

  router.patch(
    '/:id/assign',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    asyncHandler(controller.assign)
  );
  router.post(
    '/:id/merge',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    asyncHandler(controller.merge)
  );
  router.delete(
    '/:id',
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    asyncHandler(controller.remove)
  );

  return router;
}
