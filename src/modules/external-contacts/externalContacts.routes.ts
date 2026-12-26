import { Router } from 'express';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateApiKey } from '../../middleware/authenticateApiKey';
import { createRateLimiter } from '../../middleware/rateLimit';
import { externalContactsPushEnvelopeSchema } from './externalContacts.dto';
import { ExternalContactsService } from './externalContacts.service';

export interface CreateExternalContactsRouterOptions {
  env?: AppEnv;
  externalContactsService?: ExternalContactsService;
}

export function createExternalContactsRouter(
  options: CreateExternalContactsRouterOptions = {}
): Router {
  const env = options.env ?? getEnv();
  const service = options.externalContactsService ?? new ExternalContactsService(getPrismaClient);
  const authenticateApiKey = createAuthenticateApiKey(() => service.getPrismaClientInstance(), env);

  const pushRateLimiter = createRateLimiter({
    name: 'external-contacts-push',
    windowMs: 60_000,
    max: 60,
    env,
    keyGenerator: (req) => req.apiKeyContext?.customerId || req.ip || 'unknown',
  });

  const router = Router();

  router.post(
    '/',
    authenticateApiKey,
    pushRateLimiter,
    asyncHandler(async (req, res) => {
      if (!req.apiKeyContext) {
        throw new UnauthorizedError('Valid API key context is required');
      }

      const envelope = externalContactsPushEnvelopeSchema.parse(req.body);
      const result = await service.pushContacts(envelope.contacts, {
        customerId: req.apiKeyContext.customerId,
        integrationId: req.apiKeyContext.integrationId,
      });

      const statusCode = result.created > 0 && result.failed === 0 ? 201 : 200;
      sendSuccess(res, result, statusCode);
    })
  );

  return router;
}
