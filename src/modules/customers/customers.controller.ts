import type { Request, Response } from 'express';
import { ForbiddenError, UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import {
  createCustomerDtoSchema,
  customerIdParamsSchema,
  listCustomersQuerySchema,
  renewSubscriptionDtoSchema,
  updateCustomerDtoSchema,
  updateCustomerResellingDtoSchema,
  updateCustomerStatusDtoSchema,
} from './customers.dto';
import type { CustomersService } from './customers.service';

function getActor(req: Request) {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required');
  }
  return {
    userId: req.user.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent') ?? undefined,
  };
}

export class CustomersController {
  constructor(private readonly customersService: CustomersService) {}

  list = async (req: Request, res: Response): Promise<void> => {
    const query = listCustomersQuerySchema.parse(req.query);
    const result = await this.customersService.list(query);
    sendSuccess(res, result.items, 200, result.meta);
  };

  getCurrent = async (req: Request, res: Response): Promise<void> => {
    if (!req.tenantCustomerId) {
      throw new ForbiddenError('Tenant workspace context is required');
    }
    const customer = await this.customersService.getById(req.tenantCustomerId);
    sendSuccess(res, customer);
  };

  getById = async (req: Request, res: Response): Promise<void> => {
    const { id } = customerIdParamsSchema.parse(req.params);
    const customer = await this.customersService.getById(id);
    sendSuccess(res, customer);
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const actor = getActor(req);
    const dto = createCustomerDtoSchema.parse(req.body);
    const customer = await this.customersService.create(dto, actor);
    sendSuccess(res, customer, 201);
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const actor = getActor(req);
    const { id } = customerIdParamsSchema.parse(req.params);
    const dto = updateCustomerDtoSchema.parse(req.body);
    const customer = await this.customersService.update(id, dto, actor);
    sendSuccess(res, customer);
  };

  renewSubscription = async (req: Request, res: Response): Promise<void> => {
    const actor = getActor(req);
    const { id } = customerIdParamsSchema.parse(req.params);
    const dto = renewSubscriptionDtoSchema.parse(req.body);
    sendSuccess(res, await this.customersService.renewSubscription(id, dto, actor));
  };

  subscriptionHistory = async (req: Request, res: Response): Promise<void> => {
    const { id } = customerIdParamsSchema.parse(req.params);
    sendSuccess(res, await this.customersService.subscriptionHistory(id));
  };

  updateStatus = async (req: Request, res: Response): Promise<void> => {
    const actor = getActor(req);
    const { id } = customerIdParamsSchema.parse(req.params);
    const dto = updateCustomerStatusDtoSchema.parse(req.body);
    const customer = await this.customersService.updateStatus(id, dto, actor);
    sendSuccess(res, customer);
  };

  updateReselling = async (req: Request, res: Response): Promise<void> => {
    const actor = getActor(req);
    const { id } = customerIdParamsSchema.parse(req.params);
    const dto = updateCustomerResellingDtoSchema.parse(req.body);
    const customer = await this.customersService.updateReselling(id, dto, actor);
    sendSuccess(res, customer);
  };
}
