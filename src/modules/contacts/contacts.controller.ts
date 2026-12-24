import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import {
  addGroupMembersDtoSchema,
  bulkImportContactsDtoSchema,
  contactIdParamsSchema,
  createContactDtoSchema,
  createContactGroupDtoSchema,
  groupIdParamsSchema,
  groupMemberParamsSchema,
  listContactGroupsQuerySchema,
  listContactsQuerySchema,
  updateContactDtoSchema,
  updateContactGroupDtoSchema,
} from './contacts.dto';
import type { ContactActorContext, ContactsService } from './contacts.service';

function getContactActor(req: Request): ContactActorContext {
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

export class ContactsController {
  constructor(private readonly contactsService: ContactsService) {}

  list = async (req: Request, res: Response): Promise<void> => {
    const actor = getContactActor(req);
    const query = listContactsQuerySchema.parse(req.query);
    const result = await this.contactsService.list(query, actor);
    sendSuccess(res, result.items, 200, result.meta);
  };

  getById = async (req: Request, res: Response): Promise<void> => {
    const actor = getContactActor(req);
    const { id } = contactIdParamsSchema.parse(req.params);
    const contact = await this.contactsService.getById(id, actor);
    sendSuccess(res, contact);
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const actor = getContactActor(req);
    const dto = createContactDtoSchema.parse(req.body);
    const created = await this.contactsService.create(dto, actor);
    sendSuccess(res, created, 201);
  };

  bulkImport = async (req: Request, res: Response): Promise<void> => {
    const actor = getContactActor(req);
    const dto = bulkImportContactsDtoSchema.parse(req.body);
    const result = await this.contactsService.bulkImport(dto, actor);
    sendSuccess(res, result, 201);
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const actor = getContactActor(req);
    const { id } = contactIdParamsSchema.parse(req.params);
    const dto = updateContactDtoSchema.parse(req.body);
    const updated = await this.contactsService.update(id, dto, actor);
    sendSuccess(res, updated);
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    const actor = getContactActor(req);
    const { id } = contactIdParamsSchema.parse(req.params);
    await this.contactsService.remove(id, actor);
    sendSuccess(res, { deleted: true });
  };

  exportCsv = async (req: Request, res: Response): Promise<void> => {
    const actor = getContactActor(req);
    const query = listContactsQuerySchema.parse(req.query);
    const csv = await this.contactsService.exportCsv(query, actor);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="contacts-export.csv"');
    res.status(200).send(csv);
  };

  listGroups = async (req: Request, res: Response): Promise<void> => {
    const actor = getContactActor(req);
    const query = listContactGroupsQuerySchema.parse(req.query);
    const result = await this.contactsService.listGroups(query, actor);
    sendSuccess(res, result.items, 200, result.meta);
  };

  getGroupById = async (req: Request, res: Response): Promise<void> => {
    const actor = getContactActor(req);
    const { groupId } = groupIdParamsSchema.parse(req.params);
    const group = await this.contactsService.getGroupById(groupId, actor);
    sendSuccess(res, group);
  };

  createGroup = async (req: Request, res: Response): Promise<void> => {
    const actor = getContactActor(req);
    const dto = createContactGroupDtoSchema.parse(req.body);
    const created = await this.contactsService.createGroup(dto, actor);
    sendSuccess(res, created, 201);
  };

  updateGroup = async (req: Request, res: Response): Promise<void> => {
    const actor = getContactActor(req);
    const { groupId } = groupIdParamsSchema.parse(req.params);
    const dto = updateContactGroupDtoSchema.parse(req.body);
    const updated = await this.contactsService.updateGroup(groupId, dto, actor);
    sendSuccess(res, updated);
  };

  deleteGroup = async (req: Request, res: Response): Promise<void> => {
    const actor = getContactActor(req);
    const { groupId } = groupIdParamsSchema.parse(req.params);
    await this.contactsService.deleteGroup(groupId, actor);
    sendSuccess(res, { deleted: true });
  };

  addGroupMembers = async (req: Request, res: Response): Promise<void> => {
    const actor = getContactActor(req);
    const { groupId } = groupIdParamsSchema.parse(req.params);
    const dto = addGroupMembersDtoSchema.parse(req.body);
    const result = await this.contactsService.addGroupMembers(groupId, dto, actor);
    sendSuccess(res, result);
  };

  removeGroupMember = async (req: Request, res: Response): Promise<void> => {
    const actor = getContactActor(req);
    const { groupId, contactId } = groupMemberParamsSchema.parse(req.params);
    const result = await this.contactsService.removeGroupMember(groupId, contactId, actor);
    sendSuccess(res, result);
  };
}
