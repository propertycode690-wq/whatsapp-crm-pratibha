import type { NextFunction, Request, Response } from 'express';
import type { ActiveRole, DashboardTier } from '../common/constants/roles';
import { ForbiddenError, UnauthorizedError } from '../common/errors/AppError';

export function requireRoles(...allowedRoles: ActiveRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new UnauthorizedError('Authentication required'));
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      next(new ForbiddenError('Insufficient role permissions'));
      return;
    }

    next();
  };
}

export function requireDashboardTiers(...allowedTiers: DashboardTier[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new UnauthorizedError('Authentication required'));
      return;
    }

    if (!allowedTiers.includes(req.user.dashboardTier)) {
      next(new ForbiddenError('Insufficient dashboard tier permissions'));
      return;
    }

    next();
  };
}
