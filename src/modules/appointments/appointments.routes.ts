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
  appointmentIdParamsSchema,
  AppointmentsService,
  createAppointmentDtoSchema,
  listAppointmentsQuerySchema,
  updateAppointmentDtoSchema,
} from './appointments.service';

export interface CreateAppointmentsRouterOptions {
  env?: AppEnv;
  appointmentsService?: AppointmentsService;
}

export function createAppointmentsRouter(options: CreateAppointmentsRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const service = options.appointmentsService ?? new AppointmentsService(getPrismaClient);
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
      const query = listAppointmentsQuerySchema.parse(req.query);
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
      const dto = createAppointmentDtoSchema.parse(req.body);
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
      const { id } = appointmentIdParamsSchema.parse(req.params);
      const dto = updateAppointmentDtoSchema.parse(req.body);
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
