import type { Request, Response } from 'express';
import { ForbiddenError, UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import {
  listWalletTxQuerySchema,
  razorpayVerifyDtoSchema,
  rechargeIntentDtoSchema,
  updateWalletAutomationDtoSchema,
  walletWebhookDtoSchema,
} from './wallet.dto';
import type { WalletService } from './wallet.service';

function requireTenantId(req: Request): string {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required');
  }
  if (!req.tenantCustomerId) {
    throw new ForbiddenError('Tenant workspace context is required');
  }
  return req.tenantCustomerId;
}

export class WalletController {
  constructor(private readonly walletService: WalletService) {}

  getWallet = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenantId(req);
    const summary = await this.walletService.getWalletSummary(customerId);
    sendSuccess(res, summary);
  };

  listTransactions = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenantId(req);
    const query = listWalletTxQuerySchema.parse(req.query);
    const result = await this.walletService.listTransactions(customerId, query);
    sendSuccess(res, result.items, 200, result.meta);
  };

  updateAutomationSettings = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenantId(req);
    const dto = updateWalletAutomationDtoSchema.parse(req.body);
    const summary = await this.walletService.updateAutomationSettings(customerId, dto, {
      userId: req.user!.userId,
      ipAddress: req.ip,
      userAgent: req.get('user-agent') ?? undefined,
    });
    sendSuccess(res, summary);
  };

  createRechargeIntent = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenantId(req);
    const dto = rechargeIntentDtoSchema.parse(req.body);
    const intent = await this.walletService.createRechargeIntent(customerId, dto);
    sendSuccess(res, intent, 201);
  };

  verifyRazorpay = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenantId(req);
    const dto = razorpayVerifyDtoSchema.parse(req.body);
    const result = await this.walletService.verifyRazorpayPayment(customerId, dto);
    sendSuccess(res, result);
  };

  handleWebhook = async (req: Request, res: Response): Promise<void> => {
    const rawBodyBuf = (req as Request & { rawBody?: Buffer }).rawBody;
    const rawBody = rawBodyBuf ? rawBodyBuf.toString('utf8') : JSON.stringify(req.body ?? {});

    const razorpaySig = req.get('x-razorpay-signature');
    const genericSig = req.get('x-webhook-signature');

    if (razorpaySig) {
      this.walletService.verifyWebhookSignature(rawBody, razorpaySig, 'razorpay');
      const rzpBody = req.body as {
        event?: string;
        payload?: {
          payment?: {
            entity?: {
              id?: string;
              amount?: number;
              status?: string;
              notes?: { customerId?: string };
            };
          };
        };
      };
      const entity = rzpBody?.payload?.payment?.entity;
      if (entity?.id && entity?.notes?.customerId && typeof entity.amount === 'number') {
        const result = await this.walletService.processWebhook({
          customerId: entity.notes.customerId,
          gatewayReference: entity.id,
          amount: Number((entity.amount / 100).toFixed(4)),
          paymentMethod: 'Razorpay',
          status: rzpBody.event === 'payment.failed' ? 'Failed' : 'Success',
          note: `Razorpay webhook (${rzpBody.event || 'payment.captured'})`,
        });
        sendSuccess(res, result);
        return;
      }
    } else {
      this.walletService.verifyWebhookSignature(rawBody, genericSig, 'generic');
    }

    const dto = walletWebhookDtoSchema.parse(req.body);
    const result = await this.walletService.processWebhook(dto);
    sendSuccess(res, result);
  };
}
