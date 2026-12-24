import { Router } from 'express';
import { ForbiddenError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { QuotaService } from './quota.service';

export interface CreateQuotaRouterOptions {
  env?: AppEnv;
  quotaService?: QuotaService;
}

/**
 * Read-only monthly quota usage for the caller's own workspace. Available to every tenant role
 * (admins and agents) so the Inbox and Campaign screens can show the warning / exhausted notice.
 * There is intentionally no write endpoint: only Super Admin can change a quota
 * (PATCH /customers/:id).
 */
export function createQuotaRouter(options: CreateQuotaRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const quotaService = options.quotaService ?? new QuotaService(getPrismaClient);
  const router = Router();
  router.use(createAuthenticateJwt(env), enforceTenantScope());

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      if (!req.tenantCustomerId) {
        throw new ForbiddenError('Tenant workspace context is required');
      }
      sendSuccess(res, await quotaService.getUsage(req.tenantCustomerId));
    })
  );
  return router;
}
