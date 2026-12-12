import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import {
  listNotificationsQuerySchema,
  notificationIdParamsSchema,
} from './notifications.dto';
import type {
  NotificationActorContext,
  NotificationsService,
} from './notifications.service';

function getNotificationActor(req: Request): NotificationActorContext {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required');
  }
  return {
    userId: req.user.userId,
    role: req.user.role,
    dashboardTier: req.user.dashboardTier,
    tenantCustomerId: req.tenantCustomerId ?? null,
  };
}

export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  list = async (req: Request, res: Response): Promise<void> => {
    const actor = getNotificationActor(req);
    const query = listNotificationsQuerySchema.parse(req.query);
    const result = await this.notificationsService.list(query, actor);
    sendSuccess(
      res,
      {
        items: result.items,
        unreadCount: result.unreadCount,
      },
      200,
      result.meta
    );
  };

  markAsRead = async (req: Request, res: Response): Promise<void> => {
    const actor = getNotificationActor(req);
    const { id } = notificationIdParamsSchema.parse(req.params);
    const updated = await this.notificationsService.markAsRead(id, actor);
    sendSuccess(res, updated);
  };

  markAllAsRead = async (req: Request, res: Response): Promise<void> => {
    const actor = getNotificationActor(req);
    const result = await this.notificationsService.markAllAsRead(actor);
    sendSuccess(res, result);
  };
}
