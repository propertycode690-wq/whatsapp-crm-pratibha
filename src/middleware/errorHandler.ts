import type { NextFunction, Request, Response } from 'express';
import type pino from 'pino';
import { ZodError } from 'zod';
import { AppError, NotFoundError } from '../common/errors/AppError';
import { sendError } from '../common/responses/apiResponse';

export function notFoundHandler(req: Request, _res: Response, next: NextFunction): void {
  next(new NotFoundError(`Route not found: ${req.method} ${req.originalUrl}`));
}

export function createErrorHandler(logger: pino.Logger, nodeEnv: string) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    if (err instanceof AppError) {
      if (err.statusCode >= 500) {
        logger.error({ err, path: req.originalUrl }, err.message);
      }
      sendError(res, err.statusCode, err.code, err.message, err.details);
      return;
    }

    if (err instanceof ZodError) {
      const details = err.issues.map((issue) => ({
        field: issue.path.join('.') || undefined,
        message: issue.message,
      }));
      sendError(res, 400, 'VALIDATION_ERROR', 'Request validation failed', details);
      return;
    }

    if (err instanceof Error && err.message === 'CORS origin not allowed') {
      sendError(res, 403, 'CORS_FORBIDDEN', 'Origin is not permitted by CORS policy');
      return;
    }

    logger.error({ err, path: req.originalUrl, method: req.method }, 'Unhandled server error');
    const message =
      nodeEnv === 'production'
        ? 'An unexpected internal server error occurred'
        : err instanceof Error
          ? err.message
          : 'An unexpected internal server error occurred';

    sendError(res, 500, 'INTERNAL_SERVER_ERROR', message);
  };
}
