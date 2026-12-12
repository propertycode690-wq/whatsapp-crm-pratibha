import type { Server as HttpServer } from 'node:http';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import type { Logger } from 'pino';
import { DASHBOARD_TIERS } from '../common/constants/roles';
import { verifyAccessToken, type AccessTokenClaims } from '../common/utils/jwt';
import type { AppEnv } from '../config/env';

let ioInstance: SocketIOServer | null = null;

interface AuthenticatedSocket extends Socket {
  data: {
    user?: AccessTokenClaims;
  };
}

export function initSocketServer(
  httpServer: HttpServer,
  env: AppEnv,
  logger: Logger
): SocketIOServer {
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin(origin, callback) {
        if (!origin || env.CORS_ORIGINS.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(new Error('CORS origin not allowed'));
      },
      credentials: true,
    },
  });

  io.use((socket: AuthenticatedSocket, next) => {
    try {
      const authToken = socket.handshake.auth?.token;
      const headerAuth = socket.handshake.headers.authorization;
      const rawToken =
        typeof authToken === 'string' && authToken.trim()
          ? authToken.trim()
          : typeof headerAuth === 'string' && headerAuth.startsWith('Bearer ')
            ? headerAuth.slice(7).trim()
            : '';

      if (!rawToken) {
        next(new Error('Unauthorized'));
        return;
      }

      const claims = verifyAccessToken(rawToken, env);
      socket.data.user = claims;
      next();
    } catch {
      next(new Error('Unauthorized'));
    }
  });

  io.on('connection', (socket: AuthenticatedSocket) => {
    const claims = socket.data.user;
    if (!claims) {
      socket.disconnect(true);
      return;
    }

    socket.join(`user:${claims.sub}`);
    if (claims.customerId) {
      socket.join(`tenant:${claims.customerId}`);
    }
    if (claims.dashboardTier === DASHBOARD_TIERS.SUPER_ADMIN) {
      socket.join('platform:super_admin');
    }
    if (
      claims.dashboardTier === DASHBOARD_TIERS.SUPER_ADMIN ||
      claims.dashboardTier === DASHBOARD_TIERS.CUSTOMER_ADMIN
    ) {
      socket.join('leads:shared_admins');
    }

    logger.debug(
      { userId: claims.sub, customerId: claims.customerId, tier: claims.dashboardTier },
      'Socket.IO client connected'
    );
  });

  ioInstance = io;
  return io;
}

export async function closeSocketServer(): Promise<void> {
  if (ioInstance) {
    const current = ioInstance;
    ioInstance = null;
    await new Promise<void>((resolve) => {
      current.close(() => resolve());
    });
  }
}

export const realtimeEmitter = {
  emitToTenant(customerId: string, event: string, payload: unknown): void {
    if (!ioInstance || !customerId) return;
    ioInstance.to(`tenant:${customerId}`).to('platform:super_admin').emit(event, payload);
  },

  emitToUser(userId: string, event: string, payload: unknown): void {
    if (!ioInstance || !userId) return;
    ioInstance.to(`user:${userId}`).emit(event, payload);
  },

  emitToSuperAdmins(event: string, payload: unknown): void {
    if (!ioInstance) return;
    ioInstance.to('platform:super_admin').emit(event, payload);
  },

  emitToSharedLeadAdmins(event: string, payload: unknown): void {
    if (!ioInstance) return;
    ioInstance.to('leads:shared_admins').emit(event, payload);
  },
};
