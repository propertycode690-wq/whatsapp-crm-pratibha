import { Router } from 'express';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import {
  createPaymentInvoiceDtoSchema,
  listPaymentsQuerySchema,
  paymentIdParamsSchema,
  PaymentsService,
  updatePaymentInvoiceDtoSchema,
} from './payments.service';

export interface CreatePaymentsRouterOptions {
  env?: AppEnv;
  paymentsService?: PaymentsService;
}

export function createPaymentsRouter(options: CreatePaymentsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const service = options.paymentsService ?? new PaymentsService(getPrismaClient);
  const authenticate = createAuthenticateJwt(env);

  const router = Router();
  router.use(
    authenticate,
    requireDashboardTiers(DASHBOARD_TIERS.SUPER_ADMIN, DASHBOARD_TIERS.CUSTOMER_ADMIN),
    enforceTenantScope()
  );

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const query = listPaymentsQuerySchema.parse(req.query);
      const result = await service.list(query, {
        userId: req.user.userId,
        role: req.user.role,
        tenantCustomerId: req.tenantCustomerId ?? null,
      });
      sendSuccess(res, result.items, 200, result.meta);
    })
  );

  router.post(
    '/',
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const dto = createPaymentInvoiceDtoSchema.parse(req.body);
      const created = await service.create(dto, {
        userId: req.user.userId,
        role: req.user.role,
        tenantCustomerId: req.tenantCustomerId ?? null,
      });
      sendSuccess(res, created, 201);
    })
  );

  router.patch(
    '/:id',
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const { id } = paymentIdParamsSchema.parse(req.params);
      const dto = updatePaymentInvoiceDtoSchema.parse(req.body);
      const updated = await service.update(id, dto, {
        userId: req.user.userId,
        role: req.user.role,
        tenantCustomerId: req.tenantCustomerId ?? null,
      });
      sendSuccess(res, updated);
    })
  );

  return router;
}
