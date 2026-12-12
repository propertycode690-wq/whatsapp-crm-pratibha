import type { NextFunction, Request, Response } from 'express';
import { ACTIVE_ROLES } from '../common/constants/roles';
import { ForbiddenError, UnauthorizedError } from '../common/errors/AppError';

function extractRequestedCustomerId(req: Request): string | undefined {
  const paramId = typeof req.params?.customerId === 'string' ? req.params.customerId.trim() : undefined;
  const queryId = typeof req.query?.customerId === 'string' ? req.query.customerId.trim() : undefined;
  const bodyObj = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : undefined;
  const bodyId = typeof bodyObj?.customerId === 'string' ? bodyObj.customerId.trim() : undefined;

  return paramId || queryId || bodyId;
}

export interface EnforceTenantScopeOptions {
  allowSuperAdminCrossTenant?: boolean;
}

export function enforceTenantScope(options: EnforceTenantScopeOptions = {}) {
  const allowSuperAdminCrossTenant = options.allowSuperAdminCrossTenant ?? true;

  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new UnauthorizedError('Authentication required'));
      return;
    }

    if (req.user.role === ACTIVE_ROLES.SUPER_ADMIN) {
      const requestedCustomerId = extractRequestedCustomerId(req);
      req.tenantCustomerId = allowSuperAdminCrossTenant ? (requestedCustomerId ?? null) : null;
      next();
      return;
    }

    if (!req.user.customerId) {
      next(new ForbiddenError('Tenant context is required for this account'));
      return;
    }

    const requestedCustomerId = extractRequestedCustomerId(req);
    if (requestedCustomerId && requestedCustomerId !== req.user.customerId) {
      next(new ForbiddenError('Cross-tenant access is forbidden'));
      return;
    }

    req.tenantCustomerId = req.user.customerId;
    next();
  };
}
