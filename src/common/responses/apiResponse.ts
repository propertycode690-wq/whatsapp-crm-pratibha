import type { Response } from 'express';
import type { ErrorDetail } from '../errors/AppError';
import type { ApiErrorResponse, ApiSuccessResponse, PaginationMeta } from '../types/api.types';

export function sendSuccess<T>(
  res: Response,
  data: T,
  statusCode = 200,
  meta?: PaginationMeta
): Response<ApiSuccessResponse<T>> {
  const payload: ApiSuccessResponse<T> = meta ? { success: true, data, meta } : { success: true, data };
  return res.status(statusCode).json(payload);
}

export function sendError(
  res: Response,
  statusCode: number,
  code: string,
  message: string,
  details?: ErrorDetail[]
): Response<ApiErrorResponse> {
  const payload: ApiErrorResponse = {
    success: false,
    error: details ? { code, message, details } : { code, message },
  };
  return res.status(statusCode).json(payload);
}
