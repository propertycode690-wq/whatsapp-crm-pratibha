import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import {
  automationIdParamsSchema,
  createAutomationDtoSchema,
  executeWorkflowDtoSchema,
  listAutomationsQuerySchema,
  testAutomationDtoSchema,
  updateAutomationDtoSchema,
} from './automations.dto';
import type { AutomationActorContext, AutomationsService } from './automations.service';

function getAutomationActor(req: Request): AutomationActorContext {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required');
  }
  return {
    userId: req.user.userId,
    role: req.user.role,
    tenantCustomerId: req.tenantCustomerId ?? null,
  };
}

export class AutomationsController {
  constructor(private readonly automationsService: AutomationsService) {}

  list = async (req: Request, res: Response): Promise<void> => {
    const actor = getAutomationActor(req);
    const query = listAutomationsQuerySchema.parse(req.query);
    const result = await this.automationsService.list(query, actor);
    sendSuccess(res, result.items, 200, result.meta);
  };

  listExecutions = async (req: Request, res: Response): Promise<void> => {
    const actor = getAutomationActor(req);
    const items = await this.automationsService.listExecutions(actor);
    sendSuccess(res, items);
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const actor = getAutomationActor(req);
    const dto = createAutomationDtoSchema.parse(req.body);
    const created = await this.automationsService.create(dto, actor);
    sendSuccess(res, created, 201);
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const actor = getAutomationActor(req);
    const { id } = automationIdParamsSchema.parse(req.params);
    const dto = updateAutomationDtoSchema.parse(req.body);
    const updated = await this.automationsService.update(id, dto, actor);
    sendSuccess(res, updated);
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    const actor = getAutomationActor(req);
    const { id } = automationIdParamsSchema.parse(req.params);
    await this.automationsService.softDelete(id, actor);
    sendSuccess(res, { deleted: true });
  };

  testRun = async (req: Request, res: Response): Promise<void> => {
    const actor = getAutomationActor(req);
    const { id } = automationIdParamsSchema.parse(req.params);
    const dto = testAutomationDtoSchema.parse(req.body);
    const execution = await this.automationsService.testRun(id, dto, actor);
    sendSuccess(res, execution, 201);
  };

  execute = async (req: Request, res: Response): Promise<void> => {
    const actor = getAutomationActor(req);
    const { id } = automationIdParamsSchema.parse(req.params);
    const dto = executeWorkflowDtoSchema.parse(req.body);
    const execution = await this.automationsService.executeWorkflow(id, dto, actor);
    sendSuccess(res, execution, 201);
  };
}
