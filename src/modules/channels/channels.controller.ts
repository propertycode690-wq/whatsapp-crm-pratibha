import type { Request, Response } from 'express';
import { ForbiddenError, UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import {
  connectTelegramDtoSchema,
  connectWhatsAppDtoSchema,
  disconnectTelegramDtoSchema,
  disconnectWhatsAppDtoSchema,
  embeddedSignupWhatsAppDtoSchema,
  connectExistingWhatsAppDtoSchema,
  requestNumberCodeDtoSchema,
  verifyNumberCodeDtoSchema,
  activateNumberDtoSchema,
} from './channels.dto';
import type { ChannelsService } from './channels.service';

function requireTenant(req: Request): string {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required');
  }
  if (!req.tenantCustomerId) {
    throw new ForbiddenError('Tenant workspace context is required');
  }
  return req.tenantCustomerId;
}

export class ChannelsController {
  constructor(private readonly channelsService: ChannelsService) {}

  list = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenant(req);
    const channels = await this.channelsService.list(customerId);
    sendSuccess(res, channels);
  };

  getWhatsAppStatus = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenant(req);
    const status = await this.channelsService.getWhatsAppStatus(customerId);
    sendSuccess(res, status);
  };

  createEmbeddedSignupSession = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenant(req);
    const session = this.channelsService.createEmbeddedSignupSession(customerId, req.user!.userId);
    sendSuccess(res, session);
  };

  connectWhatsApp = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenant(req);
    const dto = connectWhatsAppDtoSchema.parse(req.body);
    const channel = await this.channelsService.connectWhatsApp(customerId, dto, {
      userId: req.user!.userId,
      ipAddress: req.ip,
      userAgent: req.get('user-agent') ?? undefined,
    });
    sendSuccess(res, channel);
  };

  embeddedSignupWhatsApp = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenant(req);
    const dto = embeddedSignupWhatsAppDtoSchema.parse(req.body);
    const channel = await this.channelsService.embeddedSignupWhatsApp(customerId, dto, {
      userId: req.user!.userId,
      ipAddress: req.ip,
      userAgent: req.get('user-agent') ?? undefined,
    });
    sendSuccess(res, channel, 201);
  };

  connectExistingWhatsApp = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenant(req);
    const dto = connectExistingWhatsAppDtoSchema.parse(req.body);
    const result = await this.channelsService.connectExistingWhatsApp(customerId, dto, {
      userId: req.user!.userId,
      ipAddress: req.ip,
      userAgent: req.get('user-agent') ?? undefined,
    });
    sendSuccess(res, result);
  };

  getWhatsAppNumberStatus = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(res, await this.channelsService.getWhatsAppNumberStatus(requireTenant(req)));
  };

  requestWhatsAppNumberCode = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenant(req);
    const { method } = requestNumberCodeDtoSchema.parse(req.body ?? {});
    sendSuccess(res, await this.channelsService.requestWhatsAppNumberCode(customerId, method));
  };

  verifyWhatsAppNumberCode = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenant(req);
    const { code } = verifyNumberCodeDtoSchema.parse(req.body);
    sendSuccess(res, await this.channelsService.verifyWhatsAppNumberCode(customerId, code));
  };

  activateWhatsAppNumber = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenant(req);
    const { pin } = activateNumberDtoSchema.parse(req.body);
    const status = await this.channelsService.activateWhatsAppNumber(customerId, pin, {
      userId: req.user!.userId,
      ipAddress: req.ip,
      userAgent: req.get('user-agent') ?? undefined,
    });
    sendSuccess(res, status);
  };

  disconnectWhatsApp = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenant(req);
    const dto = disconnectWhatsAppDtoSchema.parse(req.body ?? {});
    const channel = await this.channelsService.disconnectWhatsApp(customerId, dto, {
      userId: req.user!.userId,
      ipAddress: req.ip,
      userAgent: req.get('user-agent') ?? undefined,
    });
    sendSuccess(res, channel);
  };

  connectTelegram = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenant(req);
    const dto = connectTelegramDtoSchema.parse(req.body);
    const channel = await this.channelsService.connectTelegram(customerId, dto, {
      userId: req.user!.userId,
      ipAddress: req.ip,
      userAgent: req.get('user-agent') ?? undefined,
    });
    sendSuccess(res, channel);
  };

  disconnectTelegram = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenant(req);
    const dto = disconnectTelegramDtoSchema.parse(req.body ?? {});
    const channel = await this.channelsService.disconnectTelegram(customerId, dto, {
      userId: req.user!.userId,
      ipAddress: req.ip,
      userAgent: req.get('user-agent') ?? undefined,
    });
    sendSuccess(res, channel);
  };

  listTelegramSubscribers = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenant(req);
    const subscribers = await this.channelsService.listTelegramSubscribers(customerId);
    sendSuccess(res, subscribers);
  };
}
