import { Router } from 'express';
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
  googlePlacesSearchDtoSchema,
  upsertGoogleBusinessDtoSchema,
} from './google.service';

export interface CreateGoogleRouterOptions {
  env?: AppEnv;
  googleService?: GoogleService;
}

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

  router.get('/searches', asyncHandler(async (req, res) => {
    sendSuccess(res, await service.listSearches(req.tenantCustomerId ?? null));
  }));
  router.post('/search', asyncHandler(async (req, res) => {
    const dto = googlePlacesSearchDtoSchema.parse(req.body);
    sendSuccess(res, await service.searchPlaces(req.tenantCustomerId ?? null, dto), 201);
  }));

  return router;
}
