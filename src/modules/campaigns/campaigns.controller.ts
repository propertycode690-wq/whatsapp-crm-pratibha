import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import {
  campaignIdParamsSchema,
  createCampaignDtoSchema,
  estimateCampaignCostDtoSchema,
  importAudienceCsvDtoSchema,
  listCampaignsQuerySchema,
  listFailedRecipientsQuerySchema,
  testSendCampaignDtoSchema,
  updateCampaignDtoSchema,
} from './campaigns.dto';
import type { CampaignActorContext, CampaignsService } from './campaigns.service';

function getCampaignActor(req: Request): CampaignActorContext {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required');
  }
  return {
    userId: req.user.userId,
    role: req.user.role,
    tenantCustomerId: req.tenantCustomerId ?? null,
  };
}

export class CampaignsController {
  constructor(private readonly campaignsService: CampaignsService) {}

  list = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const query = listCampaignsQuerySchema.parse(req.query);
    const result = await this.campaignsService.list(query, actor);
    sendSuccess(res, result.items, 200, result.meta);
  };

  getById = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const { id } = campaignIdParamsSchema.parse(req.params);
    const campaign = await this.campaignsService.getById(id, actor);
    sendSuccess(res, campaign);
  };

  listFailedRecipients = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const query = listFailedRecipientsQuerySchema.parse(req.query);
    const result = await this.campaignsService.listFailedRecipients(query, actor);
    sendSuccess(res, result.items, 200, result.meta);
  };

  listCampaignFailedRecipients = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const { id } = campaignIdParamsSchema.parse(req.params);
    const query = listFailedRecipientsQuerySchema.parse(req.query);
    const result = await this.campaignsService.listFailedRecipients(
      { ...query, campaignId: id },
      actor
    );
    sendSuccess(res, result.items, 200, result.meta);
  };

  estimate = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const dto = estimateCampaignCostDtoSchema.parse(req.body);
    const estimate = await this.campaignsService.estimateCost(dto, actor);
    sendSuccess(res, estimate);
  };

  testSend = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const dto = testSendCampaignDtoSchema.parse(req.body);
    const result = await this.campaignsService.testSend(dto, actor);
    sendSuccess(res, result);
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const dto = createCampaignDtoSchema.parse(req.body);
    const created = await this.campaignsService.create(dto, actor);
    sendSuccess(res, created, 201);
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const { id } = campaignIdParamsSchema.parse(req.params);
    const dto = updateCampaignDtoSchema.parse(req.body);
    const updated = await this.campaignsService.update(id, dto, actor);
    sendSuccess(res, updated);
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const { id } = campaignIdParamsSchema.parse(req.params);
    await this.campaignsService.remove(id, actor);
    sendSuccess(res, { deleted: true });
  };

  send = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const { id } = campaignIdParamsSchema.parse(req.params);
    const updated = await this.campaignsService.transition(id, 'send', actor);
    sendSuccess(res, updated);
  };

  pause = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const { id } = campaignIdParamsSchema.parse(req.params);
    const updated = await this.campaignsService.transition(id, 'pause', actor);
    sendSuccess(res, updated);
  };

  resume = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const { id } = campaignIdParamsSchema.parse(req.params);
    const updated = await this.campaignsService.transition(id, 'resume', actor);
    sendSuccess(res, updated);
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const { id } = campaignIdParamsSchema.parse(req.params);
    const updated = await this.campaignsService.transition(id, 'cancel', actor);
    sendSuccess(res, updated);
  };

  retryFailed = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const { id } = campaignIdParamsSchema.parse(req.params);
    const recipientId =
      typeof req.body?.recipientId === 'string' ? req.body.recipientId : undefined;
    const result = await this.campaignsService.retryFailedRecipients(id, recipientId, actor);
    sendSuccess(res, result);
  };

  listAudiences = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const groups = await this.campaignsService.listAudiences(actor);
    sendSuccess(res, groups);
  };

  importAudienceCsv = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const dto = importAudienceCsvDtoSchema.parse(req.body);
    const result = await this.campaignsService.importAudienceCsv(dto, actor);
    sendSuccess(res, result, 201);
  };

  deleteAudience = async (req: Request, res: Response): Promise<void> => {
    const actor = getCampaignActor(req);
    const { id } = campaignIdParamsSchema.parse(req.params);
    await this.campaignsService.deleteAudience(id, actor);
    sendSuccess(res, { deleted: true });
  };
}
