import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import {
  createTemplateDtoSchema,
  listTemplatesQuerySchema,
  syncTemplatesDtoSchema,
  templateIdParamsSchema,
  updateTemplateDtoSchema,
} from './templates.dto';
import type { TemplateActorContext, TemplatesService } from './templates.service';

function getTemplateActor(req: Request): TemplateActorContext {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required');
  }
  return {
    userId: req.user.userId,
    role: req.user.role,
    tenantCustomerId: req.tenantCustomerId ?? null,
  };
}

export class TemplatesController {
  constructor(private readonly templatesService: TemplatesService) {}

  list = async (req: Request, res: Response): Promise<void> => {
    const actor = getTemplateActor(req);
    const query = listTemplatesQuerySchema.parse(req.query);
    const result = await this.templatesService.list(query, actor);
    sendSuccess(res, result.items, 200, result.meta);
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const actor = getTemplateActor(req);
    const dto = createTemplateDtoSchema.parse(req.body);
    const created = await this.templatesService.create(dto, actor);
    sendSuccess(res, created, 201);
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const actor = getTemplateActor(req);
    const { id } = templateIdParamsSchema.parse(req.params);
    const dto = updateTemplateDtoSchema.parse(req.body);
    const updated = await this.templatesService.update(id, dto, actor);
    sendSuccess(res, updated);
  };

  submit = async (req: Request, res: Response): Promise<void> => {
    const actor = getTemplateActor(req);
    const { id } = templateIdParamsSchema.parse(req.params);
    const submitted = await this.templatesService.submit(id, actor);
    sendSuccess(res, submitted);
  };

  syncFromMeta = async (req: Request, res: Response): Promise<void> => {
    const actor = getTemplateActor(req);
    const parsedBody = syncTemplatesDtoSchema.parse(req.body);
    const parsedQuery = syncTemplatesDtoSchema.parse(req.query);
    const requestedCustomerId = parsedBody?.customerId ?? parsedQuery?.customerId;
    const result = await this.templatesService.syncFromMeta(actor, requestedCustomerId);
    sendSuccess(res, result);
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    const actor = getTemplateActor(req);
    const { id } = templateIdParamsSchema.parse(req.params);
    await this.templatesService.softDelete(id, actor);
    sendSuccess(res, { deleted: true });
  };
}
