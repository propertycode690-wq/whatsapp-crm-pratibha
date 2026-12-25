import {
  Prisma,
  type PrismaClient,
  type TemplateCategory,
  type TemplateStatus,
  type WhatsAppTemplate,
} from '@prisma/client';
import { ACTIVE_ROLES, type ActiveRole } from '../../common/constants/roles';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../common/errors/AppError';
import {
  MetaGraphClient,
  MetaGraphError,
  type MetaTemplateSummary,
} from '../../common/services/metaGraphClient';
import { decryptSecret } from '../../common/utils/crypto';
import { buildPaginationMeta } from '../../common/utils/pagination';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import {
  assertRemoteTemplateEditable,
  buildMetaTemplateComponents,
  extractBodySamples,
  hasTemplateContentChanged,
  normalizeTemplateLanguage,
  type TemplateContent,
} from './templateMeta';
import type {
  CreateTemplateDto,
  ListTemplatesQuery,
  UpdateTemplateDto,
} from './templates.dto';

export interface TemplateActorContext {
  userId: string;
  role: ActiveRole;
  tenantCustomerId: string | null;
}

type MetaCategory = 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';

function toMetaBadRequest(err: unknown): unknown {
  if (!(err instanceof MetaGraphError)) return err;
  return new BadRequestError(`Meta: ${err.userMessage || err.message}`);
}

export function mapMetaTemplateStatus(metaStatus: string | undefined): TemplateStatus {
  const s = (metaStatus || '').toUpperCase().trim();
  if (s === 'APPROVED' || s === 'ACTIVE') return 'Approved';
  if (s === 'REJECTED' || s === 'DISABLED' || s === 'PENDING_DELETION') return 'Rejected';
  return 'Pending';
}

export async function upsertMetaTemplatesForCustomer(
  prisma: PrismaClient,
  customerId: string,
  remoteTemplates: MetaTemplateSummary[]
): Promise<{ createdTemplates: number; updatedTemplates: number }> {
  let createdTemplates = 0;
  let updatedTemplates = 0;

  for (const remote of remoteTemplates) {
    const status = mapMetaTemplateStatus(remote.status);
    const category = mapMetaTemplateCategory(remote.category);
    const components = Array.isArray(remote.components) ? remote.components : [];
    const headerComp = components.find((c) => c.type?.toUpperCase() === 'HEADER');
    const bodyComp = components.find((c) => c.type?.toUpperCase() === 'BODY');
    const footerComp = components.find((c) => c.type?.toUpperCase() === 'FOOTER');
    const buttonsComp = components.find((c) => c.type?.toUpperCase() === 'BUTTONS');

    const bodyText = bodyComp?.text || `Template: ${remote.name}`;
    const headerJson = headerComp
      ? ({ format: headerComp.format || 'TEXT', text: headerComp.text || '' } as Prisma.InputJsonValue)
      : undefined;
    const buttonsJson = Array.isArray(buttonsComp?.buttons)
      ? (buttonsComp.buttons as Prisma.InputJsonValue)
      : undefined;
    const rejectionReason =
      remote.rejected_reason && remote.rejected_reason.toUpperCase() !== 'NONE'
        ? remote.rejected_reason
        : null;

    let existing = await prisma.whatsAppTemplate.findFirst({
      where: {
        customerId,
        name: remote.name,
        language: remote.language,
      },
      select: { id: true, deletedAt: true },
    });

    if (!existing && remote.id) {
      existing = await prisma.whatsAppTemplate.findFirst({
        where: {
          customerId,
          metaTemplateId: remote.id,
        },
        select: { id: true, deletedAt: true },
      });
    }

    // Meta keeps listing a template for a while after deletion; do not bring it back
    const remoteStatus = (remote.status || '').toUpperCase();
    const isRemoteDeleted = remoteStatus === 'PENDING_DELETION' || remoteStatus === 'DELETED';
    if (isRemoteDeleted && (!existing || existing.deletedAt)) continue;

    const samples = extractBodySamples(remote);

    if (existing) {
      await prisma.whatsAppTemplate.update({
        where: { id: existing.id },
        data: {
          metaTemplateId: remote.id,
          category,
          status,
          ...(headerJson !== undefined ? { header: headerJson } : {}),
          body: bodyText,
          footer: footerComp?.text ?? null,
          ...(buttonsJson !== undefined ? { buttons: buttonsJson } : {}),
          ...(samples ? { variables: samples } : {}),
          rejectionReason,
          deletedAt: null,
        },
      });
      updatedTemplates += 1;
    } else {
      await prisma.whatsAppTemplate.create({
        data: {
          customerId,
          metaTemplateId: remote.id,
          name: remote.name,
          title: formatTemplateTitle(remote.name),
          category,
          language: remote.language,
          status,
          ...(headerJson !== undefined ? { header: headerJson } : {}),
          body: bodyText,
          footer: footerComp?.text ?? null,
          ...(buttonsJson !== undefined ? { buttons: buttonsJson } : {}),
          ...(samples ? { variables: samples } : {}),
          rejectionReason,
        },
      });
      createdTemplates += 1;
    }
  }

  return { createdTemplates, updatedTemplates };
}

function mapMetaTemplateCategory(metaCat: string | undefined): TemplateCategory {
  const c = (metaCat || '').toUpperCase();
  if (c === 'UTILITY') return 'Utility';
  if (c === 'AUTHENTICATION') return 'Authentication';
  return 'Marketing';
}

function formatTemplateTitle(name: string): string {
  return name
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export class TemplatesService {
  private readonly metaClient: MetaGraphClient;

  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    metaClient?: MetaGraphClient
  ) {
    this.metaClient = metaClient ?? new MetaGraphClient(this.env);
  }

  private resolveCustomerId(dtoCustomerId: string | undefined, actor: TemplateActorContext): string {
    if (
      dtoCustomerId &&
      actor.role !== ACTIVE_ROLES.SUPER_ADMIN &&
      dtoCustomerId !== actor.tenantCustomerId
    ) {
      throw new ForbiddenError('Cannot access templates for another workspace');
    }
    const customerId =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? (dtoCustomerId ?? actor.tenantCustomerId)
        : actor.tenantCustomerId;
    if (!customerId) {
      throw new BadRequestError('customerId is required');
    }
    return customerId;
  }

  async list(query: ListTemplatesQuery, actor: TemplateActorContext) {
    const prisma = this.getPrisma();
    if (
      query.customerId &&
      actor.role !== ACTIVE_ROLES.SUPER_ADMIN &&
      query.customerId !== actor.tenantCustomerId
    ) {
      throw new ForbiddenError('Cannot access templates for another workspace');
    }
    const scopedCustomerId =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? (query.customerId ?? actor.tenantCustomerId ?? undefined)
        : actor.tenantCustomerId;
    if (actor.role !== ACTIVE_ROLES.SUPER_ADMIN && !scopedCustomerId) {
      throw new BadRequestError('customerId is required');
    }

    const where: Prisma.WhatsAppTemplateWhereInput = {
      deletedAt: null,
      ...(scopedCustomerId ? { customerId: scopedCustomerId } : {}),
      ...(query.category ? { category: query.category } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { title: { contains: query.search, mode: 'insensitive' } },
              { body: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [items, total] = await Promise.all([
      prisma.whatsAppTemplate.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.whatsAppTemplate.count({ where }),
    ]);

    return {
      items,
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async create(dto: CreateTemplateDto, actor: TemplateActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);

    const existing = await prisma.whatsAppTemplate.findFirst({
      where: { customerId, name: dto.name, language: dto.language },
      select: { id: true, deletedAt: true },
    });
    if (existing?.deletedAt) {
      throw new ConflictError(
        'A deleted template already used this name and language. Please choose a new name.'
      );
    }
    if (existing) {
      throw new ConflictError('A template with this name and language already exists');
    }

    return prisma.whatsAppTemplate.create({
      data: {
        customerId,
        name: dto.name,
        title: dto.title,
        category: dto.category,
        language: dto.language,
        status: 'Draft',
        header: dto.header ? (dto.header as Prisma.InputJsonValue) : undefined,
        body: dto.body,
        footer: dto.footer ?? null,
        variables: dto.variables ? (dto.variables as Prisma.InputJsonValue) : undefined,
        buttons: dto.buttons ? (dto.buttons as Prisma.InputJsonValue) : undefined,
      },
    });
  }

  private async findScopedTemplate(id: string, actor: TemplateActorContext) {
    const prisma = this.getPrisma();
    const tpl = await prisma.whatsAppTemplate.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
    });
    if (!tpl) {
      throw new NotFoundError('WhatsApp template not found');
    }
    return tpl;
  }

  /** Connected WhatsApp credentials for a workspace, or null when WhatsApp is not connected. */
  private async resolveMetaCredentials(
    customerId: string
  ): Promise<{ wabaId: string; accessToken: string } | null> {
    const channel = await this.getPrisma().channelAccount.findFirst({
      where: { customerId, channelType: 'WhatsApp', status: 'connected' },
    });
    if (!channel?.wabaId || !channel.accessTokenEncrypted) return null;
    try {
      const accessToken = decryptSecret(channel.accessTokenEncrypted, this.env);
      return accessToken ? { wabaId: channel.wabaId, accessToken } : null;
    } catch {
      return null;
    }
  }

  private async requireMetaCredentials(customerId: string) {
    const creds = await this.resolveMetaCredentials(customerId);
    if (!creds) {
      throw new BadRequestError(
        'WhatsApp is not connected for this workspace. Connect it from Integrations first.'
      );
    }
    return creds;
  }

  /** Sends new content for a template that already exists on Meta and returns its new status. */
  private async pushEditToMeta(
    customerId: string,
    metaTemplateId: string,
    content: TemplateContent
  ): Promise<TemplateStatus> {
    const components = buildMetaTemplateComponents(content);
    const { accessToken } = await this.requireMetaCredentials(customerId);
    try {
      const remote = await this.metaClient.getWhatsAppTemplate({
        templateId: metaTemplateId,
        accessToken,
      });
      assertRemoteTemplateEditable(remote, content.category);

      const category = content.category.toUpperCase() as MetaCategory;
      await this.metaClient.editWhatsAppTemplate({
        templateId: metaTemplateId,
        accessToken,
        ...(remote.category?.toUpperCase() !== category ? { category } : {}),
        components,
      });
    } catch (err) {
      throw toMetaBadRequest(err);
    }

    // The edit is live on Meta now, so a failed status read must not fail the request
    const after = await this.metaClient
      .getWhatsAppTemplate({ templateId: metaTemplateId, accessToken })
      .catch(() => null);
    return after ? mapMetaTemplateStatus(after.status) : 'Pending';
  }

  async update(id: string, dto: UpdateTemplateDto, actor: TemplateActorContext) {
    const prisma = this.getPrisma();
    const tpl = await this.findScopedTemplate(id, actor);

    let nextStatus: TemplateStatus | undefined;
    if (tpl.metaTemplateId) {
      const next: TemplateContent = {
        category: dto.category ?? tpl.category,
        header: dto.header !== undefined ? dto.header : tpl.header,
        body: dto.body ?? tpl.body,
        footer: dto.footer !== undefined ? dto.footer : tpl.footer,
        variables: dto.variables ?? tpl.variables,
        buttons: dto.buttons ?? tpl.buttons,
      };
      if (hasTemplateContentChanged(tpl, next)) {
        nextStatus = await this.pushEditToMeta(tpl.customerId, tpl.metaTemplateId, next);
      }
    }

    return prisma.whatsAppTemplate.update({
      where: { id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title } : {}),
        ...(dto.category !== undefined ? { category: dto.category } : {}),
        ...(dto.header !== undefined
          ? { header: dto.header === null ? Prisma.DbNull : (dto.header as Prisma.InputJsonValue) }
          : {}),
        ...(dto.body !== undefined ? { body: dto.body } : {}),
        ...(dto.footer !== undefined ? { footer: dto.footer } : {}),
        ...(dto.variables !== undefined
          ? { variables: dto.variables as Prisma.InputJsonValue }
          : {}),
        ...(dto.buttons !== undefined ? { buttons: dto.buttons as Prisma.InputJsonValue } : {}),
        ...(nextStatus ? { status: nextStatus, rejectionReason: null } : {}),
      },
    });
  }

  async submit(id: string, actor: TemplateActorContext) {
    const prisma = this.getPrisma();
    const tpl = await this.findScopedTemplate(id, actor);
    if (tpl.status === 'Approved') {
      throw new BadRequestError('Template is already approved');
    }

    if (tpl.metaTemplateId) {
      if (tpl.status === 'Pending') {
        throw new BadRequestError('Template is already under review by Meta');
      }
      const status = await this.pushEditToMeta(tpl.customerId, tpl.metaTemplateId, tpl);
      return prisma.whatsAppTemplate.update({
        where: { id },
        data: { status, rejectionReason: null },
      });
    }

    return this.createOnMeta(tpl);
  }

  private async createOnMeta(tpl: WhatsAppTemplate) {
    if (tpl.category === 'Authentication') {
      throw new BadRequestError(
        'Meta uses fixed text for authentication (OTP) templates. Create them in WhatsApp Manager, then sync.'
      );
    }
    const components = buildMetaTemplateComponents(tpl);
    const creds = await this.requireMetaCredentials(tpl.customerId);
    const language = normalizeTemplateLanguage(tpl.language);

    let metaRes: { externalTemplateId: string; status: string };
    try {
      metaRes = await this.metaClient.submitWhatsAppTemplate({
        ...creds,
        name: tpl.name,
        category: tpl.category.toUpperCase() as MetaCategory,
        language,
        components,
      });
    } catch (err) {
      throw toMetaBadRequest(err);
    }

    return this.getPrisma().whatsAppTemplate.update({
      where: { id: tpl.id },
      data: {
        status: mapMetaTemplateStatus(metaRes.status),
        metaTemplateId: metaRes.externalTemplateId,
        language,
        rejectionReason: null,
      },
    });
  }

  async syncFromMeta(actor: TemplateActorContext, requestedCustomerId?: string) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(requestedCustomerId, actor);

    const channel = await prisma.channelAccount.findFirst({
      where: { customerId, channelType: 'WhatsApp', status: 'connected' },
    });

    if (!channel?.wabaId || !channel.accessTokenEncrypted) {
      throw new BadRequestError(
        'WhatsApp Cloud API (WABA ID & Access Token) is not connected for this workspace'
      );
    }

    let accessToken: string | null = null;
    try {
      accessToken = decryptSecret(channel.accessTokenEncrypted, this.env);
    } catch {
      accessToken = null;
    }

    if (!accessToken) {
      throw new BadRequestError('Failed to decrypt workspace WhatsApp Cloud API access token');
    }

    const remoteTemplates = await this.metaClient.listWhatsAppTemplates({
      wabaId: channel.wabaId,
      accessToken,
    });

    const { createdTemplates, updatedTemplates } = await upsertMetaTemplatesForCustomer(
      prisma,
      customerId,
      remoteTemplates
    );

    return {
      syncedFromMeta: remoteTemplates.length,
      createdTemplates,
      updatedTemplates,
    };
  }

  async softDelete(id: string, actor: TemplateActorContext) {
    const prisma = this.getPrisma();
    const tpl = await this.findScopedTemplate(id, actor);

    // Without a connection only the local copy can go; this keeps old templates removable
    const creds = tpl.metaTemplateId ? await this.resolveMetaCredentials(tpl.customerId) : null;
    if (tpl.metaTemplateId && creds) {
      try {
        await this.metaClient.deleteWhatsAppTemplate({
          ...creds,
          templateId: tpl.metaTemplateId,
          name: tpl.name,
        });
      } catch (err) {
        if (!(await this.isGoneFromMeta(err, tpl.metaTemplateId, creds.accessToken))) {
          throw toMetaBadRequest(err);
        }
      }
    }

    await prisma.whatsAppTemplate.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  /** Error 100 also covers "not found": treat it as gone only if reading the template fails the same way. */
  private async isGoneFromMeta(
    err: unknown,
    templateId: string,
    accessToken: string
  ): Promise<boolean> {
    if (!(err instanceof MetaGraphError) || err.metaCode !== 100) return false;
    try {
      await this.metaClient.getWhatsAppTemplate({ templateId, accessToken });
      return false;
    } catch (readErr) {
      return readErr instanceof MetaGraphError && readErr.metaCode === 100;
    }
  }
}
