import { Router } from 'express';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createAuthenticateJwt } from '../../middleware/authenticateJwt';
import { createRateLimiter } from '../../middleware/rateLimit';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

export interface CreateAuthRouterOptions {
  env?: AppEnv;
  authService?: AuthService;
}

export function createAuthRouter(options: CreateAuthRouterOptions = {}): Router {
  const env = options.env ?? getEnv();
  const authService = options.authService ?? new AuthService(getPrismaClient, env);
  const controller = new AuthController(authService, env);
  const authenticate = createAuthenticateJwt(env);

  const loginLimiter = createRateLimiter({
    name: 'auth-login',
    windowMs: 15 * 60_000,
    max: 25,
    env,
    keyGenerator: (req) => req.ip || 'unknown',
  });

  const authMutationLimiter = createRateLimiter({
    name: 'auth-mutation',
    windowMs: 15 * 60_000,
    max: 60,
    env,
    keyGenerator: (req) => req.ip || 'unknown',
  });

  const router = Router();

  router.post('/login', loginLimiter, asyncHandler(controller.login));
  router.post('/refresh', authMutationLimiter, asyncHandler(controller.refresh));
  router.post('/logout', asyncHandler(controller.logout));
  router.get('/me', authenticate, asyncHandler(controller.me));
  router.patch('/profile', authenticate, asyncHandler(controller.updateProfile));
  router.post('/change-password', authenticate, authMutationLimiter, asyncHandler(controller.changePassword));

  return router;
}
