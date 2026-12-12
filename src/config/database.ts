import { PrismaClient } from '@prisma/client';
import type { DependencyStatus } from '../common/types/api.types';

let prismaInstance: PrismaClient | null = null;

export function getPrismaClient(): PrismaClient {
  if (!prismaInstance) {
    prismaInstance = new PrismaClient({
      log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
    });
  }
  return prismaInstance;
}

export async function disconnectDatabase(): Promise<void> {
  if (prismaInstance) {
    await prismaInstance.$disconnect();
    prismaInstance = null;
  }
}

export async function checkPostgresReadiness(): Promise<{ status: DependencyStatus; detail: string }> {
  try {
    const prisma = getPrismaClient();
    await prisma.$queryRaw`SELECT 1`;
    return {
      status: 'connected',
      detail: 'PostgreSQL connection verified.',
    };
  } catch (err) {
    return {
      status: 'disconnected',
      detail: err instanceof Error ? err.message : 'PostgreSQL connection failed.',
    };
  }
}
