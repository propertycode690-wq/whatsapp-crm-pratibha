import type { Prisma, PrismaClient } from '@prisma/client';
import { ACTIVE_ROLES, DASHBOARD_TIERS, type ActiveRole, type DashboardTier } from '../../common/constants/roles';
import { BadRequestError, ConflictError, NotFoundError } from '../../common/errors/AppError';
import { buildCsv } from '../../common/utils/csv';
import { buildPaginationMeta } from '../../common/utils/pagination';
import { getPrismaClient } from '../../config/database';
import { normalizePhoneE164 } from '../ingest/ingest.service';
import type {
  AddGroupMembersDto,
  BulkImportContactsDto,
  CreateContactDto,
  CreateContactGroupDto,
  ListContactGroupsQuery,
  ListContactsQuery,
  UpdateContactDto,
  UpdateContactGroupDto,
} from './contacts.dto';

export interface ContactActorContext {
  userId: string;
  role: ActiveRole;
  dashboardTier: DashboardTier;
  tenantCustomerId: string | null;
}

export const EXTERNAL_DEFAULT_SOURCE = 'External Software API';

export class ContactsService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  private resolveCustomerId(dtoCustomerId: string | undefined, actor: ContactActorContext): string {
    const customerId =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? (dtoCustomerId ?? actor.tenantCustomerId)
        : actor.tenantCustomerId;

    if (!customerId) {
      throw new BadRequestError('customerId is required');
    }
    return customerId;
  }

  /**
   * Contacts received through the External Software API are identified by an external record id,
   * the default push source, or a source matching the workspace's own licensed/connected software name.
   * Lookups are scoped to the actor's tenant.
   */
  private async buildExternalOriginClause(
    customerId: string | null
  ): Promise<Prisma.ContactWhereInput> {
    const clauses: Prisma.ContactWhereInput[] = [
      { externalId: { not: null } },
      { source: { equals: EXTERNAL_DEFAULT_SOURCE, mode: 'insensitive' } },
    ];
    if (customerId) {
      const prisma = this.getPrisma();
      const [license, integrations] = await Promise.all([
        prisma.integrationLicense.findUnique({
          where: { customerId },
          select: { softwareName: true },
        }),
        prisma.externalIntegration.findMany({
          where: { customerId, deletedAt: null },
          select: { softwareName: true },
        }),
      ]);
      const names = new Set<string>();
      for (const n of [license?.softwareName, ...integrations.map((i) => i.softwareName)]) {
        if (n && n.trim() && n.trim().toLowerCase() !== 'external software') names.add(n.trim());
      }
      for (const name of names) {
        clauses.push({ source: { equals: name, mode: 'insensitive' } });
      }
    }
    return { OR: clauses };
  }

  private async buildListWhere(
    query: Partial<ListContactsQuery>,
    actor: ContactActorContext
  ): Promise<Prisma.ContactWhereInput> {
    const where = this.buildScopedWhere(query, actor);
    if (query.origin === 'external') {
      const clause = await this.buildExternalOriginClause(actor.tenantCustomerId);
      const existing = where.AND ? (Array.isArray(where.AND) ? where.AND : [where.AND]) : [];
      where.AND = [...existing, clause];
    }
    return where;
  }

  private buildScopedWhere(
    query: Partial<ListContactsQuery>,
    actor: ContactActorContext
  ): Prisma.ContactWhereInput {
    const where: Prisma.ContactWhereInput = {
      deletedAt: null,
      ...(actor.tenantCustomerId ? { customerId: actor.tenantCustomerId } : {}),
      ...(query.label ? { label: query.label } : {}),
      ...(query.channel ? { channel: query.channel } : {}),
      ...(query.source ? { source: { equals: query.source, mode: 'insensitive' as const } } : {}),
      ...(query.consentStatus ? { consentStatus: query.consentStatus } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { phone: { contains: query.search, mode: 'insensitive' } },
              { email: { contains: query.search, mode: 'insensitive' } },
              { companyName: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    if (actor.dashboardTier === DASHBOARD_TIERS.AGENT) {
      where.AND = [
        {
          OR: [{ assignedTo: actor.userId }, { assignedTo: null }],
        },
      ];
    }

    return where;
  }

  async list(query: ListContactsQuery, actor: ContactActorContext) {
    const prisma = this.getPrisma();
    const where = await this.buildListWhere(query, actor);
    const skip = (query.page - 1) * query.limit;

    const [items, total] = await Promise.all([
      prisma.contact.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.contact.count({ where }),
    ]);

    return {
      items,
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async getById(id: string, actor: ContactActorContext) {
    const prisma = this.getPrisma();
    const contact = await prisma.contact.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
        ...(actor.dashboardTier === DASHBOARD_TIERS.AGENT
          ? { OR: [{ assignedTo: actor.userId }, { assignedTo: null }] }
          : {}),
      },
      include: {
        orders: { orderBy: { orderDate: 'desc' } },
      },
    });

    if (!contact) {
      throw new NotFoundError('Contact not found');
    }
    return contact;
  }

  private normalizeAndValidatePhone(raw: string): string {
    const normalizedPhone = normalizePhoneE164(raw);
    const digits = normalizedPhone.startsWith('+') ? normalizedPhone.slice(1) : normalizedPhone;
    if (!normalizedPhone || digits.length < 7 || digits.length > 15) {
      throw new BadRequestError('Valid E.164 phone number is required');
    }
    return normalizedPhone;
  }

  async create(dto: CreateContactDto, actor: ContactActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);
    const normalizedPhone = this.normalizeAndValidatePhone(dto.phone);

    const existing = await prisma.contact.findFirst({
      where: { customerId, phone: normalizedPhone, deletedAt: null },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictError('A contact with this phone number already exists in this workspace');
    }

    if (dto.leadId) {
      const lead = await prisma.lead.findFirst({
        where: { id: dto.leadId, customerId, deletedAt: null },
        select: { id: true },
      });
      if (!lead) {
        throw new BadRequestError('Referenced lead not found in this workspace');
      }
    }

    return prisma.contact.create({
      data: {
        customerId,
        leadId: dto.leadId ?? null,
        assignedTo:
          actor.dashboardTier === DASHBOARD_TIERS.AGENT ? actor.userId : (dto.assignedTo ?? null),
        name: dto.name,
        phone: normalizedPhone,
        email: dto.email ?? null,
        companyName: dto.companyName ?? null,
        channel: dto.channel,
        source: dto.source ?? null,
        label: dto.label ?? null,
        consentStatus: dto.consentStatus,
        ...(dto.dateOfBirth !== undefined ? { dateOfBirth: dto.dateOfBirth } : {}),
        customerSince: new Date(),
      },
    });
  }

  async update(id: string, dto: UpdateContactDto, actor: ContactActorContext) {
    const prisma = this.getPrisma();
    const existing = await this.getById(id, actor);
    const normalizedPhone =
      dto.phone !== undefined ? this.normalizeAndValidatePhone(dto.phone) : undefined;

    const runInTx = async (tx: typeof prisma) => {
      const updated = await tx.contact.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(normalizedPhone !== undefined ? { phone: normalizedPhone } : {}),
          ...(dto.email !== undefined ? { email: dto.email } : {}),
          ...(dto.companyName !== undefined ? { companyName: dto.companyName } : {}),
          ...(dto.channel !== undefined ? { channel: dto.channel } : {}),
          ...(dto.label !== undefined ? { label: dto.label } : {}),
          ...(dto.consentStatus !== undefined ? { consentStatus: dto.consentStatus } : {}),
          ...(dto.dateOfBirth !== undefined ? { dateOfBirth: dto.dateOfBirth } : {}),
        },
      });

      if (dto.consentStatus !== undefined && existing.leadId) {
        const linkedLead = await tx.lead.findFirst({
          where: {
            id: existing.leadId,
            customerId: existing.customerId,
            deletedAt: null,
          },
          select: { id: true, consentStatus: true },
        });
        if (linkedLead && (linkedLead.consentStatus !== 'Opted_Out' || dto.consentStatus === 'Opted_Out')) {
          await tx.lead.update({
            where: { id: linkedLead.id },
            data: {
              consentStatus: dto.consentStatus,
              ...(dto.consentStatus === 'Opted_In' ? { consentDate: new Date() } : {}),
            },
          });
        }
      }

      return updated;
    };

    if (typeof prisma.$transaction === 'function') {
      return prisma.$transaction((tx) => runInTx(tx as unknown as typeof prisma));
    }
    return runInTx(prisma);
  }

  async bulkImport(dto: BulkImportContactsDto, actor: ContactActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);

    let imported = 0;
    let updated = 0;
    let skipped = 0;

    for (const row of dto.contacts) {
      const normalizedPhone = normalizePhoneE164(row.phone);
      if (!normalizedPhone) {
        skipped += 1;
        continue;
      }

      const existing = await prisma.contact.findFirst({
        where: { customerId, phone: normalizedPhone, deletedAt: null },
        select: { id: true },
      });

      if (existing) {
        await prisma.contact.update({
          where: { id: existing.id },
          data: {
            name: row.name,
            ...(row.email !== undefined ? { email: row.email } : {}),
            ...(row.companyName !== undefined ? { companyName: row.companyName } : {}),
            ...(row.label !== undefined ? { label: row.label } : {}),
            ...(row.dateOfBirth !== undefined ? { dateOfBirth: row.dateOfBirth } : {}),
          },
        });
        updated += 1;
      } else {
        await prisma.contact.create({
          data: {
            customerId,
            assignedTo: actor.dashboardTier === DASHBOARD_TIERS.AGENT ? actor.userId : null,
            name: row.name,
            phone: normalizedPhone,
            email: row.email ?? null,
            companyName: row.companyName ?? null,
            channel: row.channel || 'WhatsApp',
            source: 'CSV Import',
            label: row.label ?? null,
            consentStatus: 'Consent_Pending',
            ...(row.dateOfBirth !== undefined ? { dateOfBirth: row.dateOfBirth } : {}),
            customerSince: new Date(),
          },
        });
        imported += 1;
      }
    }

    return { imported, updated, skipped, total: dto.contacts.length };
  }

  async exportCsv(query: Partial<ListContactsQuery>, actor: ContactActorContext): Promise<string> {
    const prisma = this.getPrisma();
    const where = this.buildScopedWhere(query, actor);
    const contacts = await prisma.contact.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 5000,
    });

    return buildCsv(
      ['ID', 'Name', 'Phone', 'Email', 'Company', 'Channel', 'Label', 'ConsentStatus', 'CreatedAt'],
      contacts.map((c) => [
        c.id,
        c.name,
        c.phone,
        c.email,
        c.companyName,
        c.channel,
        c.label,
        c.consentStatus,
        c.createdAt instanceof Date ? c.createdAt.toISOString() : c.createdAt,
      ])
    );
  }

  async remove(id: string, actor: ContactActorContext) {
    const prisma = this.getPrisma();
    const existing = await prisma.contact.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
      select: { id: true },
    });

    if (!existing) {
      throw new NotFoundError('Contact not found');
    }

    await prisma.contact.update({
      where: { id: existing.id },
      data: { deletedAt: new Date() },
    });
  }

  private async findScopedGroup(groupId: string, actor: ContactActorContext) {
    const prisma = this.getPrisma();
    const group = await prisma.contactGroup.findFirst({
      where: {
        id: groupId,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
    });
    if (!group) {
      throw new NotFoundError('Contact group not found');
    }
    return group;
  }

  async listGroups(query: ListContactGroupsQuery, actor: ContactActorContext) {
    const prisma = this.getPrisma();
    const effectiveCustomerId =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? query.customerId
        : actor.tenantCustomerId ?? undefined;

    if (actor.role !== ACTIVE_ROLES.SUPER_ADMIN && !effectiveCustomerId) {
      return {
        items: [],
        meta: buildPaginationMeta(0, query.page, query.limit),
      };
    }

    const search = query.search?.trim();
    const where: Prisma.ContactGroupWhereInput = {
      ...(effectiveCustomerId ? { customerId: effectiveCustomerId } : {}),
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { description: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [rows, total] = await Promise.all([
      prisma.contactGroup.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { createdAt: 'desc' },
        include: {
          _count: { select: { members: true } },
        },
      }),
      prisma.contactGroup.count({ where }),
    ]);

    const items = rows.map((g) => ({
      id: g.id,
      customerId: g.customerId,
      name: g.name,
      description: g.description,
      memberCount: g._count?.members ?? 0,
      createdAt: g.createdAt,
      updatedAt: g.updatedAt,
    }));

    return {
      items,
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async getGroupById(groupId: string, actor: ContactActorContext) {
    const prisma = this.getPrisma();
    const group = await prisma.contactGroup.findFirst({
      where: {
        id: groupId,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
      include: {
        members: {
          where: {
            contact: { deletedAt: null },
          },
          orderBy: { createdAt: 'desc' },
          include: {
            contact: {
              select: {
                id: true,
                name: true,
                phone: true,
                email: true,
                channel: true,
                label: true,
                consentStatus: true,
              },
            },
          },
        },
      },
    });

    if (!group) {
      throw new NotFoundError('Contact group not found');
    }

    return {
      id: group.id,
      customerId: group.customerId,
      name: group.name,
      description: group.description,
      memberCount: group.members.length,
      members: group.members.map((m) => ({
        membershipId: m.id,
        contactId: m.contactId,
        addedAt: m.createdAt,
        ...m.contact,
      })),
      createdAt: group.createdAt,
      updatedAt: group.updatedAt,
    };
  }

  async createGroup(dto: CreateContactGroupDto, actor: ContactActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);
    const trimmedName = dto.name.trim();

    const existing = await prisma.contactGroup.findFirst({
      where: { customerId, name: trimmedName },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictError(`A contact group named "${trimmedName}" already exists`);
    }

    const created = await prisma.contactGroup.create({
      data: {
        customerId,
        name: trimmedName,
        description: dto.description ?? null,
      },
    });

    return {
      ...created,
      memberCount: 0,
    };
  }

  async updateGroup(groupId: string, dto: UpdateContactGroupDto, actor: ContactActorContext) {
    const prisma = this.getPrisma();
    const existing = await this.findScopedGroup(groupId, actor);
    const nextName = dto.name !== undefined ? dto.name.trim() : undefined;

    if (nextName && nextName !== existing.name) {
      const dup = await prisma.contactGroup.findFirst({
        where: {
          customerId: existing.customerId,
          name: nextName,
          id: { not: existing.id },
        },
        select: { id: true },
      });
      if (dup) {
        throw new ConflictError(`A contact group named "${nextName}" already exists`);
      }
    }

    const updated = await prisma.contactGroup.update({
      where: { id: existing.id },
      data: {
        ...(nextName !== undefined ? { name: nextName } : {}),
        ...(dto.description !== undefined ? { description: dto.description } : {}),
      },
      include: {
        _count: { select: { members: true } },
      },
    });

    return {
      id: updated.id,
      customerId: updated.customerId,
      name: updated.name,
      description: updated.description,
      memberCount: updated._count?.members ?? 0,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    };
  }

  async deleteGroup(groupId: string, actor: ContactActorContext) {
    const prisma = this.getPrisma();
    const existing = await this.findScopedGroup(groupId, actor);
    await prisma.contactGroup.delete({
      where: { id: existing.id },
    });
  }

  async addGroupMembers(groupId: string, dto: AddGroupMembersDto, actor: ContactActorContext) {
    const prisma = this.getPrisma();
    const group = await this.findScopedGroup(groupId, actor);
    const uniqueContactIds = Array.from(new Set(dto.contactIds));

    const validContacts = await prisma.contact.findMany({
      where: {
        id: { in: uniqueContactIds },
        customerId: group.customerId,
        deletedAt: null,
      },
      select: { id: true },
    });

    if (validContacts.length !== uniqueContactIds.length) {
      throw new BadRequestError(
        'One or more selected contacts were not found or belong to another workspace'
      );
    }

    const result = await prisma.contactGroupMember.createMany({
      data: uniqueContactIds.map((contactId) => ({
        customerId: group.customerId,
        groupId: group.id,
        contactId,
      })),
      skipDuplicates: true,
    });

    const memberCount = await prisma.contactGroupMember.count({
      where: { groupId: group.id, contact: { deletedAt: null } },
    });

    return {
      groupId: group.id,
      addedCount: result.count,
      memberCount,
    };
  }

  async removeGroupMember(groupId: string, contactId: string, actor: ContactActorContext) {
    const prisma = this.getPrisma();
    const group = await this.findScopedGroup(groupId, actor);

    await prisma.contactGroupMember.deleteMany({
      where: {
        groupId: group.id,
        contactId,
        customerId: group.customerId,
      },
    });

    const memberCount = await prisma.contactGroupMember.count({
      where: { groupId: group.id, contact: { deletedAt: null } },
    });

    return {
      removed: true,
      groupId: group.id,
      contactId,
      memberCount,
    };
  }
}
