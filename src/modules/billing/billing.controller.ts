import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import { adjustBillingDtoSchema, updatePricingDtoSchema } from './billing.dto';
import type { BillingActorContext, BillingService } from './billing.service';

function getBillingActor(req: Request): BillingActorContext {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required');
  }
  return {
    userId: req.user.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent') ?? undefined,
  };
}

export class BillingController {
  constructor(private readonly billingService: BillingService) {}

  overview = async (_req: Request, res: Response): Promise<void> => {
    const data = await this.billingService.getOverview();
    sendSuccess(res, data);
  };

  adjust = async (req: Request, res: Response): Promise<void> => {
    const actor = getBillingActor(req);
    const dto = adjustBillingDtoSchema.parse(req.body);
    const tx = await this.billingService.adjustBalance(dto, actor);
    sendSuccess(res, tx, 201);
  };

  updatePricing = async (req: Request, res: Response): Promise<void> => {
    const actor = getBillingActor(req);
    const dto = updatePricingDtoSchema.parse(req.body);
    const updated = await this.billingService.updatePricing(dto, actor);
    sendSuccess(res, updated);
  };
}
