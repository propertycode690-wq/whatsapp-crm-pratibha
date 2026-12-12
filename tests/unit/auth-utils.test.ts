import { describe, expect, it } from 'vitest';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import {
  hashToken,
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
} from '../../src/common/utils/jwt';
import { hashPassword, verifyPassword } from '../../src/common/utils/password';
import { getAuthSecrets, parseEnv } from '../../src/config/env';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  JWT_ACCESS_EXPIRES_IN: '15m',
  JWT_REFRESH_EXPIRES_IN: '7d',
});

describe('Auth Utilities (Password & JWT)', () => {
  it('hashes and verifies passwords with Argon2id', async () => {
    const hash = await hashPassword('StrongPass@123');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(hash, 'StrongPass@123')).toBe(true);
    expect(await verifyPassword(hash, 'WrongPass@123')).toBe(false);
    expect(await verifyPassword('not-a-valid-hash', 'StrongPass@123')).toBe(false);
  });

  it('signs and verifies access tokens with strict type checking', () => {
    const token = signAccessToken(
      {
        sub: 'user-1',
        customerId: 'cust-1',
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        email: 'admin@example.com',
      },
      testEnv
    );

    const decoded = verifyAccessToken(token, testEnv);
    expect(decoded.sub).toBe('user-1');
    expect(decoded.customerId).toBe('cust-1');
    expect(decoded.role).toBe(ACTIVE_ROLES.CUSTOMER_ADMIN);
    expect(decoded.type).toBe('access');
    expect(() => verifyRefreshToken(token, testEnv)).toThrow();
  });

  it('signs and verifies refresh tokens with strict type checking', () => {
    const token = signRefreshToken(
      {
        sub: 'user-1',
        familyId: 'fam-1',
        jti: 'jti-1',
      },
      testEnv
    );

    const decoded = verifyRefreshToken(token, testEnv);
    expect(decoded.sub).toBe('user-1');
    expect(decoded.familyId).toBe('fam-1');
    expect(decoded.jti).toBe('jti-1');
    expect(decoded.type).toBe('refresh');
    expect(() => verifyAccessToken(token, testEnv)).toThrow();
  });

  it('produces deterministic SHA-256 token hashes', () => {
    const first = hashToken('raw-refresh-token');
    const second = hashToken('raw-refresh-token');
    expect(first).toBe(second);
    expect(first).toHaveLength(64);
    expect(first).not.toBe('raw-refresh-token');
  });

  it('throws when JWT secrets are missing', () => {
    const envWithoutSecrets = parseEnv({ NODE_ENV: 'production' });
    expect(() => getAuthSecrets(envWithoutSecrets)).toThrow(
      'JWT_ACCESS_SECRET and JWT_REFRESH_SECRET'
    );
  });
});
