import { Router } from 'express';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import { asyncHandler } from '../../common/utils/asyncHandler';
import {
  assignHandoverDtoSchema,
  requestHandoverDtoSchema,
  type HandoverActor,
  type HandoverService,
} from './handover.service';
import { z } from 'zod';

const idParams = z.object({ id: z.string().uuid('Valid conversation ID is required') });

function actorOf(req: import('express').Request): HandoverActor {
  if (!req.user) throw new UnauthorizedError('Authentication required');
  return {
    userId: req.user.userId,
    role: req.user.role,
    dashboardTier: req.user.dashboardTier,
    tenantCustomerId: req.tenantCustomerId ?? null,
  };
}

/**
 * Mounted on the conversations router AFTER authenticateJwt + enforceTenantScope,
 * so req.tenantCustomerId is always set from the verified token.
 */
export function registerHandoverRoutes(router: Router, service: HandoverService): void {
  router.post(
    '/:id/handover',
    asyncHandler(async (req, res) => {
      const { id } = idParams.parse(req.params);
      const dto = requestHandoverDtoSchema.parse(req.body ?? {});
      sendSuccess(res, await service.manualRequest(id, dto.note, actorOf(req)), 201);
    })
  );
  router.post(
    '/:id/handover/assign',
    asyncHandler(async (req, res) => {
      const { id } = idParams.parse(req.params);
      const dto = assignHandoverDtoSchema.parse(req.body);
      sendSuccess(res, await service.assign(id, dto.assignedTo, actorOf(req)));
    })
  );
  router.post(
    '/:id/handover/take-over',
    asyncHandler(async (req, res) => {
      const { id } = idParams.parse(req.params);
      sendSuccess(res, await service.takeOver(id, actorOf(req)));
    })
  );
  router.post(
    '/:id/handover/resume-ai',
    asyncHandler(async (req, res) => {
      const { id } = idParams.parse(req.params);
      sendSuccess(res, await service.resumeAi(id, actorOf(req)));
    })
  );
}
