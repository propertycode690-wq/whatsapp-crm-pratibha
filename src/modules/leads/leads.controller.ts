import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import {
  assignLeadDtoSchema,
  bulkImportLeadsDtoSchema,
  createLeadDtoSchema,
  createLeadNoteDtoSchema,
  leadIdParamsSchema,
  listLeadsQuerySchema,
  mergeLeadDtoSchema,
  updateLeadDtoSchema,
} from './leads.dto';
import type { LeadActorContext, LeadsService } from './leads.service';

function getLeadActor(req: Request): LeadActorContext {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required');
  }
  return {
    userId: req.user.userId,
    role: req.user.role,
    dashboardTier: req.user.dashboardTier,
    tenantCustomerId: req.tenantCustomerId ?? req.user.customerId ?? null,
    ipAddress: req.ip,
    userAgent: req.get('user-agent') ?? undefined,
  };
}

export class LeadsController {
  constructor(private readonly leadsService: LeadsService) {}

  list = async (req: Request, res: Response): Promise<void> => {
    const actor = getLeadActor(req);
    const query = listLeadsQuerySchema.parse(req.query);
    const result = await this.leadsService.list(query, actor);
    sendSuccess(res, result.items, 200, result.meta);
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const actor = getLeadActor(req);
    const dto = createLeadDtoSchema.parse(req.body);
    const created = await this.leadsService.create(dto, actor);
    sendSuccess(res, created, 201);
  };

  bulkImport = async (req: Request, res: Response): Promise<void> => {
    const actor = getLeadActor(req);
    const dto = bulkImportLeadsDtoSchema.parse(req.body);
    const summary = await this.leadsService.bulkImport(dto, actor);
    sendSuccess(res, summary, 201);
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const actor = getLeadActor(req);
    const { id } = leadIdParamsSchema.parse(req.params);
    const dto = updateLeadDtoSchema.parse(req.body);
    const updated = await this.leadsService.update(id, dto, actor);
    sendSuccess(res, updated);
  };

  claim = async (req: Request, res: Response): Promise<void> => {
    const actor = getLeadActor(req);
    const { id } = leadIdParamsSchema.parse(req.params);
    const updated = await this.leadsService.claim(id, actor);
    sendSuccess(res, updated);
  };

  assign = async (req: Request, res: Response): Promise<void> => {
    const actor = getLeadActor(req);
    const { id } = leadIdParamsSchema.parse(req.params);
    const dto = assignLeadDtoSchema.parse(req.body);
    const updated = await this.leadsService.assign(id, dto, actor);
    sendSuccess(res, updated);
  };

  addNote = async (req: Request, res: Response): Promise<void> => {
    const actor = getLeadActor(req);
    const { id } = leadIdParamsSchema.parse(req.params);
    const dto = createLeadNoteDtoSchema.parse(req.body);
    const note = await this.leadsService.addNote(id, dto, actor);
    sendSuccess(res, note, 201);
  };

  merge = async (req: Request, res: Response): Promise<void> => {
    const actor = getLeadActor(req);
    const { id } = leadIdParamsSchema.parse(req.params);
    const dto = mergeLeadDtoSchema.parse(req.body);
    const merged = await this.leadsService.merge(id, dto, actor);
    sendSuccess(res, merged);
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    const actor = getLeadActor(req);
    const { id } = leadIdParamsSchema.parse(req.params);
    await this.leadsService.softDelete(id, actor);
    sendSuccess(res, { deleted: true });
  };

  exportCsv = async (req: Request, res: Response): Promise<void> => {
    const actor = getLeadActor(req);
    const query = listLeadsQuerySchema.parse(req.query);
    const csv = await this.leadsService.exportCsv(query, actor);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="leads-export.csv"');
    res.status(200).send(csv);
  };
}
