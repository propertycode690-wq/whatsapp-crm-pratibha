import type { NextFunction, Request, Response } from 'express';
import { ACTIVE_ROLES } from '../common/constants/roles';
import { verifyAccessToken } from '../common/utils/jwt';
import { getEnv, type AppEnv } from '../config/env';
import type { SubscriptionService } from '../modules/subscriptions/subscription.service';

/**
 * Global API guard: any request carrying a valid tenant-user access token is rejected with
 * 403 SUBSCRIPTION_EXPIRED when that workspace's subscription has expired. Super Admins and
 * requests without a valid JWT (public routes, API-key routes) pass through untouched;
 * route-level authentication still decides those. The expiry is read from the DB on every
 * request, so a delayed or failed background job cannot leave an expired workspace accessible.
 */
export function createEnforceSubscription(service: SubscriptionService, env?: AppEnv) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const header = req.headers.authorization;
      if (!header || !header.startsWith('Bearer ')) {
        next();
        return;
      }
      let claims;
      try {
        claims = verifyAccessToken(header.slice(7).trim(), env ?? getEnv());
      } catch {
        next();
        return;
      }
      if (claims.role === ACTIVE_ROLES.SUPER_ADMIN || !claims.customerId) {
        next();
        return;
      }
      await service.assertWorkspaceActive(claims.customerId);
      next();
    } catch (err) {
      next(err);
    }
  };
}
