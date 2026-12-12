import type { NextFunction, Request, Response } from 'express';
import type { ActiveRole, DashboardTier } from '../common/constants/roles';
import { UnauthorizedError } from '../common/errors/AppError';
import { verifyAccessToken } from '../common/utils/jwt';
import { getEnv, type AppEnv } from '../config/env';

export interface AuthenticatedUser {
  userId: string;
  customerId: string | null;
  role: ActiveRole;
  dashboardTier: DashboardTier;
  email: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      tenantCustomerId?: string | null;
    }
  }
}

export function createAuthenticateJwt(env?: AppEnv) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      next(new UnauthorizedError('Missing or invalid authorization header'));
      return;
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      next(new UnauthorizedError('Missing access token'));
      return;
    }

    try {
      const claims = verifyAccessToken(token, env ?? getEnv());
      req.user = {
        userId: claims.sub,
        customerId: claims.customerId ?? null,
        role: claims.role,
        dashboardTier: claims.dashboardTier,
        email: claims.email,
      };
      next();
    } catch {
      next(new UnauthorizedError('Invalid or expired access token'));
    }
  };
}

export const authenticateJwt = createAuthenticateJwt();
