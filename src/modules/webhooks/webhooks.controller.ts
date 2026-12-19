import type { Request, Response } from 'express';
import { sendSuccess } from '../../common/responses/apiResponse';
import type { WebhooksService } from './webhooks.service';

export class WebhooksController {
  constructor(private readonly webhooksService: WebhooksService) {}

  verifyMeta = (req: Request, res: Response): void => {
    const mode = typeof req.query['hub.mode'] === 'string' ? req.query['hub.mode'] : undefined;
    const token =
      typeof req.query['hub.verify_token'] === 'string' ? req.query['hub.verify_token'] : undefined;
    const challenge =
      typeof req.query['hub.challenge'] === 'string' ? req.query['hub.challenge'] : undefined;

    const result = this.webhooksService.verifyChallenge(mode, token, challenge);
    res.status(200).type('text/plain').send(result);
  };

  receiveMeta = async (req: Request, res: Response): Promise<void> => {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    const signature = req.get('x-hub-signature-256');
    this.webhooksService.verifySignature(rawBody, signature);

    const result = await this.webhooksService.ingestMetaWebhook(rawBody, req.body ?? {});
    sendSuccess(res, result);
  };

  receiveTelegram = async (req: Request, res: Response): Promise<void> => {
    const channelAccountId = String(req.params.channelAccountId ?? '');
    const secretToken = req.get('x-telegram-bot-api-secret-token');
    this.webhooksService.verifyTelegramSecret(channelAccountId, secretToken);

    const result = await this.webhooksService.ingestTelegramWebhook(
      channelAccountId,
      req.body ?? {}
    );
    sendSuccess(res, result);
  };
}
