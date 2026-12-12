import { Router } from 'express';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { sendSuccess } from '../../common/responses/apiResponse';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import { ReportsService } from './reports.service';

export interface CreateReportsRouterOptions {
  env?: AppEnv;
  reportsService?: ReportsService;
}

export function createReportsRouter(options: CreateReportsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const service = options.reportsService ?? new ReportsService(getPrismaClient);
  const authenticate = createAuthenticateJwt(env);

  const router = Router();
  router.use(
    authenticate,
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get(
    '/overview',
    asyncHandler(async (req, res) => {
      const data = await service.getOverviewReports(req.tenantCustomerId ?? null);
      sendSuccess(res, data);
    })
  );

  router.get(
    '/daily',
    asyncHandler(async (req, res) => {
      const data = await service.getDailySummary(req.tenantCustomerId ?? null);
      sendSuccess(res, data);
    })
  );

  router.get(
    '/agents',
    asyncHandler(async (req, res) => {
      const data = await service.getAgentReports(req.tenantCustomerId ?? null);
      sendSuccess(res, data);
    })
  );

  router.get(
    '/agents/export',
    asyncHandler(async (req, res) => {
      const csv = await service.exportAgentReportsCsv(req.tenantCustomerId ?? null);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="agent-reports.csv"');
      res.status(200).send(csv);
    })
  );

  return router;
}
