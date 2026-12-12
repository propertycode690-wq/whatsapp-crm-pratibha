import type { ErrorDetail } from '../errors/AppError';

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface ApiSuccessResponse<T> {
  success: true;
  data: T;
  meta?: PaginationMeta;
}

export interface ApiErrorResponse {
  success: false;
  error: {
    code: string;
    message: string;
    details?: ErrorDetail[];
  };
}

export type DependencyStatus = 'connected' | 'not_configured' | 'disconnected';

export interface DependencyReadiness {
  postgres: {
    status: DependencyStatus;
    detail: string;
  };
  redis: {
    status: DependencyStatus;
    detail: string;
  };
}
