import type { NextFunction, Request, Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import { ForbiddenError, SubscriptionExpiredError, UnauthorizedError } from '../common/errors/AppError';
import { getPrismaClient } from '../config/database';
import { isSubscriptionExpired } from '../modules/subscriptions/subscription.utils';
import { getEnv, type AppEnv } from '../config/env';
import { enforceInboundSignature, hashApiKey } from '../modules/ingest/ingest.service';

export interface ApiKeyContext {
  apiKeyId: string;
  customerId: string;
  integrationId: string | null;
  keyPrefix: string;
}

declare global {
  namespace Express {
    interface Request {
      apiKeyContext?: ApiKeyContext;
    }
  }
}

/**
 * Authenticates external client requests using a WorkspaceApiKey passed via `X-API-Key`
 * (or `Authorization: Bearer <key>` fallback), resolving the tenant `customerId` strictly from the DB.
 */
export function createAuthenticateApiKey(
  getPrisma: () => PrismaClient = getPrismaClient,
  env: AppEnv = getEnv()
) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const headerKey = req.get('x-api-key');
      const authHeader = req.get('authorization');
      const bearerKey = authHeader?.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : undefined;
      const rawKey = (headerKey ?? bearerKey)?.trim();

      if (!rawKey) {
        next(new UnauthorizedError('Missing X-API-Key header'));
        return;
      }

      const prisma = getPrisma();
      const keyHash = hashApiKey(rawKey);
      const keyRecord = await prisma.workspaceApiKey.findUnique({
        where: { keyHash },
        select: {
          id: true,
          customerId: true,
          integrationId: true,
          keyPrefix: true,
          revokedAt: true,
          signingSecretEncrypted: true,
          signatureRequired: true,
        },
      });

      if (!keyRecord || keyRecord.revokedAt) {
        next(new UnauthorizedError('Invalid or revoked API key'));
        return;
      }

      const [customer, license] = await Promise.all([
        prisma.customer.findFirst({
          where: { id: keyRecord.customerId, deletedAt: null },
          select: { id: true, status: true, subscriptionExpiresAt: true },
        }),
        prisma.integrationLicense.findUnique({
          where: { customerId: keyRecord.customerId },
          select: { id: true, status: true },
        }),
      ]);

      if (!customer || customer.status !== 'Active') {
        next(new ForbiddenError('Workspace is inactive or suspended'));
        return;
      }

      if (isSubscriptionExpired(customer.subscriptionExpiresAt)) {
        next(new SubscriptionExpiredError());
        return;
      }

      if (!license || license.status !== 'Active') {
        next(new ForbiddenError('External integration license is inactive or revoked'));
        return;
      }

      // INT-2: verified after tenant/license checks, before any state change.
      enforceInboundSignature({
        key: keyRecord,
        rawBody: (req as Request & { rawBody?: Buffer }).rawBody,
        getHeader: (name) => req.get(name),
        env,
      });

      await prisma.workspaceApiKey
        .update({
          where: { id: keyRecord.id },
          data: { lastUsedAt: new Date() },
        })
        .catch(() => {});

      req.apiKeyContext = {
        apiKeyId: keyRecord.id,
        customerId: keyRecord.customerId,
        integrationId: keyRecord.integrationId ?? null,
        keyPrefix: keyRecord.keyPrefix,
      };

      next();
    } catch (err) {
      next(err);
    }
  };
}
