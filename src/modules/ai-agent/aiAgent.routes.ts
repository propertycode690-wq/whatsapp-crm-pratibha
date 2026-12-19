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
  AiAgentService,
  createKnowledgeDtoSchema,
  knowledgeIdParamsSchema,
  testAiPromptDtoSchema,
  updateKnowledgeDtoSchema,
  uploadPdfKnowledgeDtoSchema,
  upsertAiAgentDtoSchema,
} from './aiAgent.service';

export interface CreateAiAgentRouterOptions {
  env?: AppEnv;
  aiAgentService?: AiAgentService;
}

export function createAiAgentRouter(options: CreateAiAgentRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const service = options.aiAgentService ?? new AiAgentService(getPrismaClient, env);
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
      const data = await service.getWorkspaceAi({
        userId: req.user.userId,
        role: req.user.role,
        tenantCustomerId: req.tenantCustomerId ?? null,
      });
      sendSuccess(res, data);
    })
  );

  router.put(
    '/',
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const dto = upsertAiAgentDtoSchema.parse(req.body);
      const updated = await service.upsertConfig(dto, {
        userId: req.user.userId,
        role: req.user.role,
        tenantCustomerId: req.tenantCustomerId ?? null,
      });
      sendSuccess(res, updated);
    })
  );

  router.post(
    '/knowledge',
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const dto = createKnowledgeDtoSchema.parse(req.body);
      const created = await service.addKnowledge(dto, {
        userId: req.user.userId,
        role: req.user.role,
        tenantCustomerId: req.tenantCustomerId ?? null,
      });
      sendSuccess(res, created, 201);
    })
  );

  router.patch(
    '/knowledge/:id',
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const { id } = knowledgeIdParamsSchema.parse(req.params);
      const dto = updateKnowledgeDtoSchema.parse(req.body);
      const updated = await service.updateKnowledge(id, dto, {
        userId: req.user.userId,
        role: req.user.role,
        tenantCustomerId: req.tenantCustomerId ?? null,
      });
      sendSuccess(res, updated);
    })
  );

  router.post(
    '/knowledge/pdf',
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const dto = uploadPdfKnowledgeDtoSchema.parse(req.body);
      const created = await service.uploadPdfKnowledge(dto, {
        userId: req.user.userId,
        role: req.user.role,
        tenantCustomerId: req.tenantCustomerId ?? null,
      });
      sendSuccess(res, created, 201);
    })
  );

  router.delete(
    '/knowledge/:id',
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const { id } = knowledgeIdParamsSchema.parse(req.params);
      await service.deleteKnowledge(id, {
        userId: req.user.userId,
        role: req.user.role,
        tenantCustomerId: req.tenantCustomerId ?? null,
      });
      sendSuccess(res, { deleted: true });
    })
  );

  router.get(
    '/logs',
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const logs = await service.listLogs({
        userId: req.user.userId,
        role: req.user.role,
        tenantCustomerId: req.tenantCustomerId ?? null,
      });
      sendSuccess(res, logs);
    })
  );

  router.post(
    '/test',
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const dto = testAiPromptDtoSchema.parse(req.body);
      const result = await service.testPrompt(dto, {
        userId: req.user.userId,
        role: req.user.role,
        tenantCustomerId: req.tenantCustomerId ?? null,
      });
      sendSuccess(res, result);
    })
  );

  return router;
}
