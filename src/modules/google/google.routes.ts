import { Router } from 'express';
import { z } from 'zod';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { sendSuccess } from '../../common/responses/apiResponse';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import {
  GoogleService,
  deleteExtractedBusinessesDtoSchema,
  googlePlacesSearchDtoSchema,
  importBusinessesDtoSchema,
  listExtractedBusinessesQuerySchema,
  updateBusinessStatusDtoSchema,
  upsertGoogleBusinessDtoSchema,
} from './google.service';

export interface CreateGoogleRouterOptions {
  env?: AppEnv;
  googleService?: GoogleService;
}

const searchIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export function createGoogleBusinessRouter(options: CreateGoogleRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const service = options.googleService ?? new GoogleService(getPrismaClient, env);
  const router = Router();
  router.use(
    createAuthenticateJwt(env),
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get('/', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.getBusinessProfile(req.tenantCustomerId ?? null));
  }));
  router.put('/', asyncHandler(async (req, res) => {
    const dto = upsertGoogleBusinessDtoSchema.parse(req.body);
    sendSuccess(res, await service.upsertBusinessProfile(req.tenantCustomerId ?? null, dto));
  }));

  return router;
}

export function createGooglePlacesRouter(options: CreateGoogleRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const service = options.googleService ?? new GoogleService(getPrismaClient, env);
  const router = Router();
  router.use(
    createAuthenticateJwt(env),
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get('/quota', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.getQuotaSummary(req.tenantCustomerId ?? null));
  }));
  router.get('/searches', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listSearches(req.tenantCustomerId ?? null));
  }));
  router.get('/searches/:id', asyncHandler(async (req, res) => {
    const { id } = searchIdParamsSchema.parse(req.params);
    sendSuccess(res, await service.getSearchStatus(req.tenantCustomerId ?? null, id));
  }));
  router.post('/search', asyncHandler(async (req, res) => {
    const dto = googlePlacesSearchDtoSchema.parse(req.body);
    sendSuccess(res, await service.searchPlaces(req.tenantCustomerId ?? null, dto), 201);
  }));
  router.delete('/searches/:id', asyncHandler(async (req, res) => {
    const { id } = searchIdParamsSchema.parse(req.params);
    sendSuccess(res, await service.deleteSearch(req.tenantCustomerId ?? null, id));
  }));

  router.get('/businesses', asyncHandler(async (req, res) => {
    const query = listExtractedBusinessesQuerySchema.parse(req.query);
    sendSuccess(res, await service.listBusinesses(req.tenantCustomerId ?? null, query));
  }));
  router.get('/businesses/:id/details', asyncHandler(async (req, res) => {
    const { id } = searchIdParamsSchema.parse(req.params);
    sendSuccess(res, await service.getBusinessLiveDetails(req.tenantCustomerId ?? null, id));
  }));
  router.patch('/businesses/:id', asyncHandler(async (req, res) => {
    const { id } = searchIdParamsSchema.parse(req.params);
    const dto = updateBusinessStatusDtoSchema.parse(req.body);
    sendSuccess(res, await service.updateBusinessStatus(req.tenantCustomerId ?? null, id, dto));
  }));
  router.delete('/businesses', asyncHandler(async (req, res) => {
    const dto = deleteExtractedBusinessesDtoSchema.parse(req.body);
    sendSuccess(res, await service.deleteBusinesses(req.tenantCustomerId ?? null, dto));
  }));
  router.post('/businesses/import', asyncHandler(async (req, res) => {
    const dto = importBusinessesDtoSchema.parse(req.body);
    sendSuccess(
      res,
      await service.importBusinessesToLeads(req.tenantCustomerId ?? null, dto, req.user?.userId ?? null)
    );
  }));
  router.get('/businesses/export', asyncHandler(async (req, res) => {
    const query = listExtractedBusinessesQuerySchema.partial().parse(req.query);
    const csv = await service.exportBusinessesCsv(req.tenantCustomerId ?? null, query);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="google-extracted-businesses.csv"');
    res.status(200).send(csv);
  }));

  return router;
}
