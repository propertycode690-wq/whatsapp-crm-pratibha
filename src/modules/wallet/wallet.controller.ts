import type { Request, Response } from 'express';
import { ForbiddenError, UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import {
  listWalletTxQuerySchema,
  razorpayVerifyDtoSchema,
  rechargeIntentDtoSchema,
  updateWalletAutomationDtoSchema,
  walletStatementQuerySchema,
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

  getStatement = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenantId(req);
    const query = walletStatementQuerySchema.parse(req.query);
    const result = await this.walletService.getStatement(customerId, query);
    if (query.format === 'csv') {
      const safeCode = (result.customer.workspaceCode || customerId).replace(/[^a-zA-Z0-9_-]/g, '');
      const fromPart = query.dateFrom || 'all';
      const toPart = query.dateTo || 'latest';
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="wallet-statement-${safeCode}-${fromPart}-to-${toPart}.csv"`
      );
      res.status(200).send(result.csv);
      return;
    }
    sendSuccess(res, result);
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
              order_id?: string;
              amount?: number;
              currency?: string;
              status?: string;
              error_description?: string;
              notes?: { customerId?: string };
            };
          };
          order?: {
            entity?: {
              id?: string;
              notes?: { customerId?: string };
            };
          };
        };
      };
      const entity = rzpBody?.payload?.payment?.entity;
      const resolvedCustomerId =
        entity?.notes?.customerId || rzpBody?.payload?.order?.entity?.notes?.customerId;
      const resolvedOrderId = entity?.order_id || rzpBody?.payload?.order?.entity?.id;
      if (entity?.id && resolvedCustomerId && typeof entity.amount === 'number') {
        const eventName = rzpBody.event || 'payment.captured';
        if (eventName !== 'payment.captured' && eventName !== 'order.paid' && eventName !== 'payment.failed') {
          sendSuccess(res, { received: true, ignored: true, event: eventName });
          return;
        }
        const isFailed = eventName === 'payment.failed' || entity.status === 'failed';
        const result = await this.walletService.processWebhook({
          customerId: resolvedCustomerId,
          gatewayReference: entity.id,
          ...(resolvedOrderId ? { orderId: resolvedOrderId } : {}),
          amount: Number((entity.amount / 100).toFixed(4)),
          ...(entity.currency ? { currency: entity.currency.toUpperCase() } : {}),
          paymentMethod: 'Razorpay',
          status: isFailed ? 'Failed' : 'Success',
          note: isFailed && entity.error_description
            ? `Razorpay payment.failed: ${entity.error_description}`.slice(0, 255)
            : `Razorpay webhook (${eventName})`,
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
