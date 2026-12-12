import pino from 'pino';
import pinoHttp from 'pino-http';
import type { AppEnv } from './env';

const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'req.query["hub.verify_token"]',
  'req.query.code',
  'req.query.state',
  '*.password',
  '*.token',
  '*.accessToken',
  '*.accessTokenEncrypted',
  '*.botTokenEncrypted',
  '*.refreshToken',
  '*.apiKey',
  '*.secret',
  '*.verifyToken',
  '*.code',
  '*.oauthCode',
];

const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:hub\.verify_token|code|state|access_token|token)=)[^&\s]*/gi;

export function sanitizeUrlForLog(rawUrl: string | undefined): string {
  if (!rawUrl) return '';
  return rawUrl.replace(SENSITIVE_QUERY_PARAM_RE, '$1[REDACTED]');
}

export function createLogger(env: Pick<AppEnv, 'NODE_ENV' | 'LOG_LEVEL'>) {
  return pino({
    level: env.NODE_ENV === 'test' ? 'silent' : env.LOG_LEVEL,
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]',
    },
  });
}

export function createHttpLogger(logger: pino.Logger) {
  return pinoHttp({
    logger,
    customSuccessMessage: (req, res) =>
      `${req.method} ${sanitizeUrlForLog(req.url)} -> ${res.statusCode}`,
    customErrorMessage: (req, res, err) =>
      `${req.method} ${sanitizeUrlForLog(req.url)} -> ${res.statusCode}: ${err.message}`,
  });
}
