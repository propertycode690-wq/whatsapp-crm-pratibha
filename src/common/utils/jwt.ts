import crypto from 'node:crypto';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { getAuthSecrets, getEnv, type AppEnv } from '../../config/env';
import type { ActiveRole, DashboardTier } from '../constants/roles';

export interface AccessTokenClaims {
  sub: string;
  customerId: string | null;
  role: ActiveRole;
  dashboardTier: DashboardTier;
  email: string;
  type: 'access';
}

export interface RefreshTokenClaims {
  sub: string;
  familyId: string;
  jti: string;
  type: 'refresh';
}

export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function signAccessToken(
  claims: Omit<AccessTokenClaims, 'type'>,
  env: AppEnv = getEnv()
): string {
  const { accessSecret } = getAuthSecrets(env);
  const payload: AccessTokenClaims = { ...claims, type: 'access' };
  const options: SignOptions = {
    expiresIn: env.JWT_ACCESS_EXPIRES_IN as SignOptions['expiresIn'],
  };
  return jwt.sign(payload, accessSecret, options);
}

export function verifyAccessToken(token: string, env: AppEnv = getEnv()): AccessTokenClaims {
  const { accessSecret } = getAuthSecrets(env);
  const decoded = jwt.verify(token, accessSecret) as Partial<AccessTokenClaims>;
  if (
    !decoded ||
    decoded.type !== 'access' ||
    typeof decoded.sub !== 'string' ||
    typeof decoded.role !== 'string' ||
    typeof decoded.dashboardTier !== 'string' ||
    typeof decoded.email !== 'string'
  ) {
    throw new Error('Invalid access token payload');
  }
  return decoded as AccessTokenClaims;
}

export function signRefreshToken(
  claims: Omit<RefreshTokenClaims, 'type'>,
  env: AppEnv = getEnv()
): string {
  const { refreshSecret } = getAuthSecrets(env);
  const payload: RefreshTokenClaims = { ...claims, type: 'refresh' };
  const options: SignOptions = {
    expiresIn: env.JWT_REFRESH_EXPIRES_IN as SignOptions['expiresIn'],
  };
  return jwt.sign(payload, refreshSecret, options);
}

export function verifyRefreshToken(token: string, env: AppEnv = getEnv()): RefreshTokenClaims {
  const { refreshSecret } = getAuthSecrets(env);
  const decoded = jwt.verify(token, refreshSecret) as Partial<RefreshTokenClaims>;
  if (
    !decoded ||
    decoded.type !== 'refresh' ||
    typeof decoded.sub !== 'string' ||
    typeof decoded.familyId !== 'string' ||
    typeof decoded.jti !== 'string'
  ) {
    throw new Error('Invalid refresh token payload');
  }
  return decoded as RefreshTokenClaims;
}
