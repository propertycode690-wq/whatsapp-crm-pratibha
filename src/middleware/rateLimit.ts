import type { NextFunction, Request, Response } from 'express';
import { sendError } from '../common/responses/apiResponse';
import { getEnv, type AppEnv } from '../config/env';
import { getRedisClient } from '../config/redis';

export interface RateLimiterOptions {
  name: string;
  windowMs: number;
  max: number;
  env?: AppEnv;
  keyGenerator?: (req: Request) => string;
}

interface MemoryBucket {
  count: number;
  resetAt: number;
}

const memoryBuckets = new Map<string, MemoryBucket>();

function incrementMemoryBucket(key: string, windowMs: number): { count: number; resetAt: number } {
  const now = Date.now();
  const existing = memoryBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    const next = { count: 1, resetAt: now + windowMs };
    memoryBuckets.set(key, next);
    if (memoryBuckets.size > 10_000) {
      for (const [k, v] of memoryBuckets.entries()) {
        if (v.resetAt <= now) {
          memoryBuckets.delete(k);
        }
      }
    }
    return next;
  }
  existing.count += 1;
  return existing;
}

export function resetInMemoryRateLimiters(): void {
  memoryBuckets.clear();
}

export function createRateLimiter(options: RateLimiterOptions) {
  const { name, windowMs, max } = options;
  const env = options.env ?? getEnv();
  const keyGen =
    options.keyGenerator ??
    ((req: Request) => {
      const tenant = req.tenantCustomerId || req.user?.customerId;
      const actor = req.user?.userId;
      const ip = req.ip || 'unknown';
      return tenant ? `${tenant}:${actor || ip}` : ip;
    });

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const bucketId = keyGen(req);
    const redisKey = `rl:${name}:${bucketId}`;

    let count = 0;
    let retryAfterSec = Math.ceil(windowMs / 1000);

    const redis = env.REDIS_URL ? getRedisClient(env) : null;
    if (redis && redis.status === 'ready') {
      try {
        count = await redis.incr(redisKey);
        if (count === 1) {
          await redis.pexpire(redisKey, windowMs);
        }
        const ttlMs = await redis.pttl(redisKey);
        if (ttlMs > 0) {
          retryAfterSec = Math.max(1, Math.ceil(ttlMs / 1000));
        }
      } catch {
        const mem = incrementMemoryBucket(redisKey, windowMs);
        count = mem.count;
        retryAfterSec = Math.max(1, Math.ceil((mem.resetAt - Date.now()) / 1000));
      }
    } else {
      const mem = incrementMemoryBucket(redisKey, windowMs);
      count = mem.count;
      retryAfterSec = Math.max(1, Math.ceil((mem.resetAt - Date.now()) / 1000));
    }

    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - count)));

    if (count > max) {
      res.setHeader('Retry-After', String(retryAfterSec));
      sendError(res, 429, 'RATE_LIMIT_EXCEEDED', 'Too many requests; please try again later.');
      return;
    }

    next();
  };
}
