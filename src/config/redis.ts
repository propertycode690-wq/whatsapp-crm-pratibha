import Redis from 'ioredis';
import type { DependencyReadiness } from '../common/types/api.types';
import type { AppEnv } from './env';

let sharedRedis: Redis | null = null;
const bullClients: Redis[] = [];

export function getRedisClient(env: Pick<AppEnv, 'REDIS_URL'>): Redis | null {
  if (!env.REDIS_URL) {
    return null;
  }

  if (!sharedRedis) {
    sharedRedis = new Redis(env.REDIS_URL, {
      family: 0,
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
      lazyConnect: true,
    });

    // Prevent unhandled error events from crashing the process
    sharedRedis.on('error', () => {});
  }

  return sharedRedis;
}

export function createBullRedisConnection(env: Pick<AppEnv, 'REDIS_URL'>): Redis | null {
  if (!env.REDIS_URL) {
    return null;
  }

  const client = new Redis(env.REDIS_URL, {
    family: 0,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });
  client.on('error', () => {});
  bullClients.push(client);
  return client;
}

export async function checkRedisReadiness(
  env: Pick<AppEnv, 'REDIS_URL'>
): Promise<DependencyReadiness['redis']> {
  if (!env.REDIS_URL) {
    return {
      status: 'not_configured',
      detail: 'REDIS_URL is not configured.',
    };
  }

  const client = getRedisClient(env);
  if (!client) {
    return { status: 'not_configured', detail: 'REDIS_URL is not configured.' };
  }

  try {
    if (client.status === 'wait') {
      await client.connect();
    }
    const pong = await client.ping();
    return pong === 'PONG'
      ? { status: 'connected', detail: 'Redis ping succeeded' }
      : { status: 'disconnected', detail: `Unexpected ping response: ${pong}` };
  } catch (error) {
    return {
      status: 'disconnected',
      detail: error instanceof Error ? error.message : 'Redis connection failed',
    };
  }
}

export async function disconnectRedis(): Promise<void> {
  const clientsToClose: Redis[] = [...bullClients];
  bullClients.length = 0;

  if (sharedRedis) {
    clientsToClose.push(sharedRedis);
    sharedRedis = null;
  }

  await Promise.allSettled(
    clientsToClose.map(async (client) => {
      try {
        await client.quit();
      } catch {
        client.disconnect();
      }
    })
  );
}
