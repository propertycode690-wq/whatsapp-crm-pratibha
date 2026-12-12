import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import {
  createUserDtoSchema,
  listUsersQuerySchema,
  updateUserDtoSchema,
  updateUserStatusDtoSchema,
  userIdParamsSchema,
} from './users.dto';
import type { UserActorContext, UsersService } from './users.service';

function getUserActor(req: Request): UserActorContext {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required');
  }
  return {
    userId: req.user.userId,
    role: req.user.role,
    tenantCustomerId: req.tenantCustomerId ?? null,
    ipAddress: req.ip,
    userAgent: req.get('user-agent') ?? undefined,
  };
}

export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  list = async (req: Request, res: Response): Promise<void> => {
    const actor = getUserActor(req);
    const query = listUsersQuerySchema.parse(req.query);
    const result = await this.usersService.list(query, actor);
    sendSuccess(res, result.items, 200, result.meta);
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const actor = getUserActor(req);
    const dto = createUserDtoSchema.parse(req.body);
    const created = await this.usersService.create(dto, actor);
    sendSuccess(res, created, 201);
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const actor = getUserActor(req);
    const { id } = userIdParamsSchema.parse(req.params);
    const dto = updateUserDtoSchema.parse(req.body);
    const updated = await this.usersService.update(id, dto, actor);
    sendSuccess(res, updated);
  };

  updateStatus = async (req: Request, res: Response): Promise<void> => {
    const actor = getUserActor(req);
    const { id } = userIdParamsSchema.parse(req.params);
    const dto = updateUserStatusDtoSchema.parse(req.body);
    const updated = await this.usersService.updateStatus(id, dto, actor);
    sendSuccess(res, updated);
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    const actor = getUserActor(req);
    const { id } = userIdParamsSchema.parse(req.params);
    await this.usersService.softDelete(id, actor);
    sendSuccess(res, { deleted: true });
  };
}
