import { z } from 'zod';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { BadRequestError, UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { enforceTenantScope } from '../../middleware/enforceTenantScope';
import { createRateLimiter } from '../../middleware/rateLimit';
import { requireDashboardTiers } from '../../middleware/requireRoles';
import {
  AiAgentService,
  createKnowledgeDtoSchema,
  ingestWebsiteKnowledgeDtoSchema,
  knowledgeIdParamsSchema,
  knowledgeTypeEnum,
  testAiPromptDtoSchema,
  updateKnowledgeDtoSchema,
  uploadPdfKnowledgeDtoSchema,
  upsertAiAgentDtoSchema,
} from './aiAgent.service';
import { runEvaluationDtoSchema, saveEvalCasesDtoSchema, usageQuerySchema } from './aiEvaluation';

function parseMultipartPdfPayload(contentType: string, bodyBuffer: Buffer) {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = boundaryMatch?.[1] || boundaryMatch?.[2];
  if (!boundary) {
    throw new BadRequestError('Invalid multipart/form-data boundary');
  }

  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const fields: Record<string, string> = {};
  let file: { buffer: Buffer; filename?: string; mimeType?: string } | null = null;

  let offset = bodyBuffer.indexOf(delimiter);
  while (offset !== -1) {
    const partStart = offset + delimiter.length;
    if (bodyBuffer.subarray(partStart, partStart + 2).toString('latin1') === '--') break;
    const headerStart =
      bodyBuffer.subarray(partStart, partStart + 2).toString('latin1') === '\r\n'
        ? partStart + 2
        : partStart;
    const headerEnd = bodyBuffer.indexOf('\r\n\r\n', headerStart, 'latin1');
    if (headerEnd === -1) break;

    const headersRaw = bodyBuffer.subarray(headerStart, headerEnd).toString('utf8');
    const contentStart = headerEnd + 4;
    const nextBoundary = bodyBuffer.indexOf(delimiter, contentStart);
    if (nextBoundary === -1) break;

    const contentEnd =
      bodyBuffer.subarray(nextBoundary - 2, nextBoundary).toString('latin1') === '\r\n'
        ? nextBoundary - 2
        : nextBoundary;
    const partBuffer = bodyBuffer.subarray(contentStart, contentEnd);

    const nameMatch = /name="([^"]+)"/i.exec(headersRaw);
    const filenameMatch = /filename="([^"]*)"/i.exec(headersRaw);
    const mimeMatch = /Content-Type:\s*([^\r\n;]+)/i.exec(headersRaw);

    if (filenameMatch) {
      file = {
        buffer: Buffer.from(partBuffer),
        filename: filenameMatch[1] || 'document.pdf',
        mimeType: mimeMatch?.[1]?.trim(),
      };
    } else if (nameMatch?.[1]) {
      fields[nameMatch[1]] = partBuffer.toString('utf8').trim();
    }

    offset = nextBoundary;
  }

  if (!file) {
    throw new BadRequestError('No PDF file provided in multipart upload');
  }

  return { file, fields };
}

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

  const actorOf = (req: Request) => ({
    userId: req.user!.userId,
    role: req.user!.role,
    tenantCustomerId: req.tenantCustomerId ?? null,
  });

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
    '/knowledge/website',
    createRateLimiter({
      name: 'ai-knowledge-website',
      windowMs: 60_000,
      max: 10,
      env,
      keyGenerator: (req) => req.tenantCustomerId || req.user?.userId || req.ip || 'unknown',
    }),
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const dto = ingestWebsiteKnowledgeDtoSchema.parse(req.body);
      const result = await service.ingestWebsiteKnowledge(dto, {
        userId: req.user.userId,
        role: req.user.role,
        tenantCustomerId: req.tenantCustomerId ?? null,
      });
      sendSuccess(res, result, result.duplicate ? 200 : 201);
    })
  );

  router.post(
    '/knowledge/pdf',
    express.raw({ type: 'multipart/form-data', limit: '5.5mb' }),
    (err: unknown, _req: Request, _res: Response, next: NextFunction) => {
      if (err && typeof err === 'object' && 'type' in err && (err as { type?: string }).type === 'entity.too.large') {
        next(new BadRequestError('PDF file exceeds maximum 5 MB size'));
        return;
      }
      next(err);
    },
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const actor = {
        userId: req.user.userId,
        role: req.user.role,
        tenantCustomerId: req.tenantCustomerId ?? null,
      };
      const contentType = String(req.headers['content-type'] || '');
      if (contentType.toLowerCase().includes('multipart/form-data') && Buffer.isBuffer(req.body)) {
        const { file, fields } = parseMultipartPdfPayload(contentType, req.body);
        const parsedType = fields.type ? knowledgeTypeEnum.parse(fields.type) : 'document';
        const created = await service.uploadPdfKnowledgeBuffer(
          {
            title: fields.title || file.filename || 'Uploaded PDF',
            type: parsedType,
            fileBuffer: file.buffer,
            mimeType: file.mimeType,
            fileName: file.filename,
            customerId: fields.customerId,
          },
          actor
        );
        sendSuccess(res, created, 201);
        return;
      }
      const dto = uploadPdfKnowledgeDtoSchema.parse(req.body);
      const created = await service.uploadPdfKnowledge(dto, actor);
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

  router.get(
    '/usage',
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const query = usageQuerySchema.parse(req.query);
      sendSuccess(res, await service.getUsageReport(query, actorOf(req)));
    })
  );

  router.get(
    '/evaluation',
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const { customerId } = z.object({ customerId: z.string().uuid().optional() }).parse(req.query);
      sendSuccess(res, await service.getEvaluation(actorOf(req), customerId));
    })
  );

  router.put(
    '/evaluation/cases',
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const dto = saveEvalCasesDtoSchema.parse(req.body);
      sendSuccess(res, await service.saveEvaluationCases(dto, actorOf(req)));
    })
  );

  router.post(
    '/evaluation/run',
    createRateLimiter({
      name: 'ai-evaluation-run',
      windowMs: 60_000,
      max: 5,
      env,
      keyGenerator: (req) => req.tenantCustomerId || req.user?.userId || req.ip || 'unknown',
    }),
    asyncHandler(async (req, res) => {
      if (!req.user) throw new UnauthorizedError();
      const dto = runEvaluationDtoSchema.parse(req.body ?? {});
      sendSuccess(res, await service.runEvaluation(dto, actorOf(req)));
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
