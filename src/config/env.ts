import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config({ quiet: true } as Parameters<typeof dotenv.config>[0]);

/** Meta runs this app's calls on v27.0 even when an older version is requested. */
export const DEFAULT_META_GRAPH_API_VERSION = 'v27.0';

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  API_PREFIX: z
    .string()
    .trim()
    .min(1)
    .refine((val) => val.startsWith('/'), 'API_PREFIX must start with /')
    .default('/api/v1'),
  CORS_ORIGINS: z
    .string()
    .trim()
    .default('http://localhost:3000')
    .transform((val) =>
      val
        .split(',')
        .map((origin) => origin.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    )
    .refine((origins) => origins.length > 0, 'CORS_ORIGINS must include at least one origin'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().trim().min(1).optional(),
  REDIS_URL: z.string().trim().min(1).optional(),
  JWT_ACCESS_SECRET: z.string().trim().min(32).optional(),
  JWT_REFRESH_SECRET: z.string().trim().min(32).optional(),
  JWT_ACCESS_EXPIRES_IN: z.string().trim().min(1).default('15m'),
  JWT_REFRESH_EXPIRES_IN: z.string().trim().min(1).default('7d'),
  JWT_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  WALLET_WEBHOOK_SECRET: z.string().trim().min(16).optional(),
  TELEGRAM_WEBHOOK_SECRET: z.string().trim().min(16).optional(),
  ENCRYPTION_KEY: z.string().trim().min(32).optional(),
  INBOUND_SIGNATURE_TOLERANCE_SEC: z.coerce.number().int().min(30).max(3600).default(300),
  APP_PUBLIC_URL: z.string().trim().url().default('http://localhost:4000'),
  META_GRAPH_API_VERSION: z.string().trim().min(2).default(DEFAULT_META_GRAPH_API_VERSION),
  META_APP_ID: z.string().trim().min(4).optional(),
  META_APP_SECRET: z.string().trim().min(16).optional(),
  META_WEBHOOK_VERIFY_TOKEN: z.string().trim().min(8).optional(),
  META_EMBEDDED_SIGNUP_CONFIG_ID: z.string().trim().min(4).optional(),
  META_OAUTH_REDIRECT_URI: z.string().trim().url().optional(),
  GOOGLE_CLIENT_ID: z.string().trim().min(6).optional(),
  GOOGLE_CLIENT_SECRET: z.string().trim().min(6).optional(),
  GOOGLE_REDIRECT_URI: z.string().trim().url().optional(),
  GOOGLE_ADS_REDIRECT_URI: z.string().trim().url().optional(),
  GOOGLE_ADS_DEVELOPER_TOKEN: z.string().trim().min(6).optional(),
  GOOGLE_OAUTH_SUCCESS_REDIRECT_URL: z.string().trim().url().optional(),
  OPENAI_API_KEY: z.string().trim().min(10).optional(),
  OPENAI_MODEL: z.string().trim().min(2).default('gpt-4o-mini'),
  RAZORPAY_KEY_ID: z.string().trim().min(6).optional(),
  RAZORPAY_KEY_SECRET: z.string().trim().min(8).optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().trim().min(8).optional(),
  GOOGLE_PLACES_API_KEY: z.string().trim().min(10).optional(),
  GOOGLE_SCRAPER_URL: z.string().trim().url().optional(),
  GOOGLE_SCRAPER_MAX_TIME_SEC: z.coerce.number().int().min(30).max(600).default(180),
});

export type AppEnv = z.infer<typeof envSchema>;

export interface AuthSecrets {
  accessSecret: string;
  refreshSecret: string;
}

export function getAuthSecrets(env: AppEnv = getEnv()): AuthSecrets {
  if (!env.JWT_ACCESS_SECRET || !env.JWT_REFRESH_SECRET) {
    throw new Error('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET (min 32 chars each) must be configured.');
  }
  return {
    accessSecret: env.JWT_ACCESS_SECRET,
    refreshSecret: env.JWT_REFRESH_SECRET,
  };
}

export function parseEnv(rawEnv: NodeJS.ProcessEnv): AppEnv {
  return envSchema.parse(rawEnv);
}

let cachedEnv: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (!cachedEnv) {
    cachedEnv = parseEnv(process.env);
  }
  return cachedEnv;
}
