import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env';

describe('Environment Validation (Zod)', () => {
  it('applies safe defaults when optional variables are omitted', () => {
    const parsed = parseEnv({});
    expect(parsed.NODE_ENV).toBe('development');
    expect(parsed.PORT).toBe(4000);
    expect(parsed.API_PREFIX).toBe('/api/v1');
    expect(parsed.CORS_ORIGINS).toEqual(['http://localhost:3000']);
    expect(parsed.LOG_LEVEL).toBe('info');
  });

  it('parses comma-separated CORS_ORIGINS and custom port', () => {
    const parsed = parseEnv({
      NODE_ENV: 'production',
      PORT: '4500',
      API_PREFIX: '/api/v1',
      CORS_ORIGINS: 'http://localhost:3000, https://crm.example.com',
    });
    expect(parsed.PORT).toBe(4500);
    expect(parsed.CORS_ORIGINS).toEqual(['http://localhost:3000', 'https://crm.example.com']);
  });

  it('rejects invalid PORT and invalid API_PREFIX', () => {
    expect(() => parseEnv({ PORT: '99999' })).toThrow();
    expect(() => parseEnv({ API_PREFIX: 'api/v1' })).toThrow();
  });
});
