import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import { paginationQuerySchema } from '../../common/utils/pagination';
import {
  conversationIdParamsSchema,
  createConversationDtoSchema,
  listConversationsQuerySchema,
  messageIdParamsSchema,
  sendMessageDtoSchema,
  updateConversationDtoSchema,
  uploadMediaDtoSchema,
} from './conversations.dto';
import type {
  ConversationActorContext,
  ConversationsService,
} from './conversations.service';

function getConversationActor(req: Request): ConversationActorContext {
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

export class ConversationsController {
  constructor(private readonly conversationsService: ConversationsService) {}

  list = async (req: Request, res: Response): Promise<void> => {
    const actor = getConversationActor(req);
    const query = listConversationsQuerySchema.parse(req.query);
    const result = await this.conversationsService.list(query, actor);
    sendSuccess(res, result.items, 200, result.meta);
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const actor = getConversationActor(req);
    const dto = createConversationDtoSchema.parse(req.body);
    const result = await this.conversationsService.create(dto, actor);
    sendSuccess(res, result.conversation, result.created ? 201 : 200);
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const actor = getConversationActor(req);
    const { id } = conversationIdParamsSchema.parse(req.params);
    const dto = updateConversationDtoSchema.parse(req.body);
    const updated = await this.conversationsService.update(id, dto, actor);
    sendSuccess(res, updated);
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    const actor = getConversationActor(req);
    const { id } = conversationIdParamsSchema.parse(req.params);
    const deleted = await this.conversationsService.softDelete(id, actor);
    sendSuccess(res, deleted);
  };

  listMessages = async (req: Request, res: Response): Promise<void> => {
    const actor = getConversationActor(req);
    const { id } = conversationIdParamsSchema.parse(req.params);
    const query = paginationQuerySchema.parse(req.query);
    const result = await this.conversationsService.listMessages(id, query, actor);
    sendSuccess(res, result.items, 200, result.meta);
  };

  sendMessage = async (req: Request, res: Response): Promise<void> => {
    const actor = getConversationActor(req);
    const { id } = conversationIdParamsSchema.parse(req.params);
    const dto = sendMessageDtoSchema.parse(req.body);
    const created = await this.conversationsService.sendMessage(id, dto, actor);
    sendSuccess(res, created, 201);
  };

  retryMessage = async (req: Request, res: Response): Promise<void> => {
    const actor = getConversationActor(req);
    const { id } = messageIdParamsSchema.parse(req.params);
    const retried = await this.conversationsService.retryMessage(id, actor);
    sendSuccess(res, retried);
  };

  getMedia = async (req: Request, res: Response): Promise<void> => {
    const actor = getConversationActor(req);
    const mediaId = String(req.params.mediaId || '').trim();
    if (!mediaId || mediaId.length > 128) {
      res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'Invalid mediaId' } });
      return;
    }
    const { buffer, contentType } = await this.conversationsService.downloadWhatsAppMedia(mediaId, actor);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.status(200).send(buffer);
  };

  uploadMedia = async (req: Request, res: Response): Promise<void> => {
    const actor = getConversationActor(req);
    const dto = uploadMediaDtoSchema.parse(req.body);
    const uploaded = await this.conversationsService.uploadWhatsAppMedia(dto, actor);
    sendSuccess(res, uploaded, 201);
  };
}
