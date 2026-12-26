import type { Prisma, PrismaClient } from '@prisma/client';
import { ACTIVE_ROLES, DASHBOARD_TIERS, type ActiveRole, type DashboardTier } from '../../common/constants/roles';
import { BadRequestError, NotFoundError, QuotaExceededError } from '../../common/errors/AppError';
import { buildPaginationMeta, type paginationQuerySchema } from '../../common/utils/pagination';
import { MetaGraphClient } from '../../common/services/metaGraphClient';
import { decryptSecret } from '../../common/utils/crypto';
import { isWhatsAppUserId } from '../../common/utils/whatsappRecipient';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { enqueueMessageJob } from '../../queues';
import { realtimeEmitter } from '../../realtime/socket';
import { normalizeLeadPhoneE164 } from '../leads/sharedLead.utils';
import { QuotaService, quotaExhaustedMessage } from '../quota/quota.service';
import type { z } from 'zod';
import type {
  CreateConversationDto,
  ListConversationsQuery,
  SendMessageDto,
  UpdateConversationDto,
  UploadMediaDto,
} from './conversations.dto';

export interface ConversationActorContext {
  userId: string;
  role: ActiveRole;
  dashboardTier: DashboardTier;
  tenantCustomerId: string | null;
}

export class ConversationsService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly metaClient: MetaGraphClient = new MetaGraphClient(env),
    private readonly quotaService: QuotaService = new QuotaService(getPrisma)
  ) {}

  async downloadWhatsAppMedia(mediaId: string, actor: ConversationActorContext) {
    if (!actor.tenantCustomerId) {
      throw new BadRequestError('Tenant workspace context is required to fetch media');
    }
    const prisma = this.getPrisma();
    const account = await prisma.channelAccount.findFirst({
      where: {
        customerId: actor.tenantCustomerId,
        channelType: 'WhatsApp',
        status: 'connected',
      },
      orderBy: { updatedAt: 'desc' },
      select: { accessTokenEncrypted: true },
    });

    if (!account?.accessTokenEncrypted) {
      throw new NotFoundError('Connected WhatsApp account not found for media download');
    }

    const accessToken = decryptSecret(account.accessTokenEncrypted, this.env);
    const info = await this.metaClient.getWhatsAppMediaInfo({ mediaId, accessToken });
    return this.metaClient.downloadWhatsAppMedia({ mediaUrl: info.url, accessToken });
  }

  async uploadWhatsAppMedia(dto: UploadMediaDto, actor: ConversationActorContext) {
    if (!actor.tenantCustomerId) {
      throw new BadRequestError('Tenant workspace context is required to upload media');
    }
    const cleanBase64 = dto.dataBase64.replace(/^data:[^;]+;base64,/i, '');
    const fileBuffer = Buffer.from(cleanBase64, 'base64');
    if (!fileBuffer.length || fileBuffer.length > 16 * 1024 * 1024) {
      throw new BadRequestError('Media file must be between 1 byte and 16 MB');
    }

    const prisma = this.getPrisma();
    const account = await prisma.channelAccount.findFirst({
      where: {
        customerId: actor.tenantCustomerId,
        channelType: 'WhatsApp',
        status: 'connected',
      },
      orderBy: { updatedAt: 'desc' },
      select: { phoneNumberId: true, accessTokenEncrypted: true },
    });

    if (!account?.phoneNumberId || !account.accessTokenEncrypted) {
      throw new NotFoundError('Connected WhatsApp account not found for media upload');
    }

    const accessToken = decryptSecret(account.accessTokenEncrypted, this.env);
    const uploaded = await this.metaClient.uploadWhatsAppMedia({
      phoneNumberId: account.phoneNumberId,
      accessToken,
      fileBuffer,
      mimeType: dto.mimeType,
      fileName: dto.fileName,
    });

    return {
      mediaId: uploaded.mediaId,
      mediaUrl: `/api/v1/conversations/media/${encodeURIComponent(uploaded.mediaId)}`,
      mimeType: dto.mimeType,
      fileName: dto.fileName,
    };
  }

  private buildScopedWhere(
    query: Partial<ListConversationsQuery>,
    actor: ConversationActorContext
  ): Prisma.ConversationWhereInput {
    const where: Prisma.ConversationWhereInput = {
      deletedAt: null,
      ...(actor.tenantCustomerId ? { customerId: actor.tenantCustomerId } : {}),
      ...(query.channel ? { channel: query.channel } : {}),
      ...(query.assignedTo ? { assignedTo: query.assignedTo } : {}),
      ...(query.handoverStatus ? { handoverStatus: query.handoverStatus } : {}),
      ...(query.search
        ? {
            OR: [
              { externalContactId: { contains: query.search, mode: 'insensitive' } },
              { lastMessagePreview: { contains: query.search, mode: 'insensitive' } },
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

  private async findScopedConversation(id: string, actor: ConversationActorContext) {
    const prisma = this.getPrisma();
    const conv = await prisma.conversation.findFirst({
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
    });
    if (!conv) {
      throw new NotFoundError('Conversation not found');
    }
    return conv;
  }

  async softDelete(id: string, actor: ConversationActorContext) {
    const prisma = this.getPrisma();
    const existing = await this.findScopedConversation(id, actor);
    const deletedAt = new Date();

    const updated = await prisma.conversation.update({
      where: { id: existing.id },
      data: {
        deletedAt,
        unreadCount: 0,
      },
      select: {
        id: true,
        customerId: true,
        deletedAt: true,
      },
    });

    await prisma.auditLog
      .create({
        data: {
          customerId: existing.customerId,
          actorUserId: actor.userId,
          action: 'CONVERSATION_SOFT_DELETE',
          resourceType: 'Conversation',
          resourceId: existing.id,
          afterState: {
            deletedAt: deletedAt.toISOString(),
            channel: existing.channel,
            externalContactId: existing.externalContactId,
          },
        },
      })
      .catch(() => {});

    return updated;
  }

  async list(query: ListConversationsQuery, actor: ConversationActorContext) {
    const prisma = this.getPrisma();
    const where = this.buildScopedWhere(query, actor);
    const skip = (query.page - 1) * query.limit;

    const [rawItems, total] = await Promise.all([
      prisma.conversation.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: [{ lastMessageAt: 'desc' }, { updatedAt: 'desc' }],
        include: {
          lead: { select: { id: true, name: true, phone: true, stage: true } },
          assignedUser: { select: { id: true, name: true, email: true } },
          messages: {
            where: { senderType: 'Agent', isInternalNote: false },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { createdAt: true },
          },
        },
      }),
      prisma.conversation.count({ where }),
    ]);

    const hiddenNumberNames = await this.getHiddenNumberNames(rawItems);

    const items = rawItems.map((conv) => {
      const { messages: agentMessages, ...rest } = conv as typeof conv & {
        messages?: Array<{ createdAt: Date }>;
      };
      return {
        ...rest,
        ...hiddenNumberNames.get(conv.id),
        lastAgentReplyAt: agentMessages?.[0]?.createdAt ?? null,
      };
    });

    return {
      items,
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  /** Names of people who hide their phone number; they have no Contact, so read the last message. */
  private async getHiddenNumberNames(
    conversations: Array<{ id: string; externalContactId: string }>
  ): Promise<Map<string, { contactName: string | null; contactUsername: string | null }>> {
    const ids = conversations.filter((c) => isWhatsAppUserId(c.externalContactId)).map((c) => c.id);
    if (ids.length === 0) return new Map();

    const messages = await this.getPrisma().message.findMany({
      where: { conversationId: { in: ids }, senderType: 'Customer' },
      orderBy: { createdAt: 'desc' },
      distinct: ['conversationId'],
      select: { conversationId: true, metadata: true },
    });
    return new Map(
      messages.map((m) => {
        const meta = (m.metadata ?? {}) as { contactName?: string; contactUsername?: string };
        return [
          m.conversationId,
          { contactName: meta.contactName ?? null, contactUsername: meta.contactUsername ?? null },
        ];
      })
    );
  }

  private async ensureTenantContactForConversation(
    prisma: PrismaClient,
    params: {
      customerId: string;
      channel: 'WhatsApp' | 'Telegram';
      externalContactId: string;
      leadId?: string | null;
      assignedTo: string | null;
      allowNullLeadCustomerId?: boolean;
    }
  ) {
    const hasContactModel =
      typeof (prisma as unknown as { contact?: { findFirst?: unknown; create?: unknown } }).contact?.findFirst ===
        'function' &&
      typeof (prisma as unknown as { contact?: { create?: unknown } }).contact?.create === 'function';
    if (!hasContactModel) return null;

    const lead =
      params.leadId &&
      typeof (prisma as unknown as { lead?: { findFirst?: unknown } }).lead?.findFirst === 'function'
        ? await prisma.lead.findFirst({
            where: {
              id: params.leadId,
              deletedAt: null,
              ...(params.allowNullLeadCustomerId
                ? { OR: [{ customerId: params.customerId }, { customerId: null }] }
                : { customerId: params.customerId }),
            },
          })
        : null;

    // A hidden number must not be saved as a phone: its digits would look like someone else's number
    const contactPhone = isWhatsAppUserId(params.externalContactId) ? '' : params.externalContactId;
    const rawPhone = String(lead?.phone || contactPhone || '').trim();
    if (!rawPhone && isWhatsAppUserId(params.externalContactId)) return null;
    const normalizedPhone = normalizeLeadPhoneE164(rawPhone);

    const existingContact = await prisma.contact.findFirst({
      where: {
        customerId: params.customerId,
        deletedAt: null,
        OR: [
          ...(rawPhone ? [{ phone: rawPhone }] : []),
          ...(normalizedPhone && normalizedPhone !== rawPhone ? [{ phone: normalizedPhone }] : []),
          ...(lead?.id ? [{ leadId: lead.id }] : []),
        ],
      },
    });

    if (existingContact) {
      if (lead?.id && !existingContact.leadId && typeof prisma.contact.update === 'function') {
        return prisma.contact.update({
          where: { id: existingContact.id },
          data: { leadId: lead.id },
        });
      }
      return existingContact;
    }

    try {
      return await prisma.contact.create({
        data: {
          customerId: params.customerId,
          leadId: lead?.id ?? params.leadId ?? null,
          assignedTo: params.assignedTo,
          name: lead?.name || rawPhone || 'Contact',
          phone: normalizedPhone || rawPhone || 'unknown',
          email: lead?.email ?? null,
          companyName: lead?.companyName ?? null,
          channel: params.channel,
          source: lead?.source || params.channel,
          // Never copy another tenant's consent records onto a newly created tenant Contact.
          consentStatus: 'Consent_Pending',
          customerSince: new Date(),
        },
      });
    } catch (err) {
      if (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002') {
        return prisma.contact.findFirst({
          where: {
            customerId: params.customerId,
            deletedAt: null,
            OR: [
              ...(rawPhone ? [{ phone: rawPhone }] : []),
              ...(normalizedPhone && normalizedPhone !== rawPhone ? [{ phone: normalizedPhone }] : []),
            ],
          },
        });
      }
      throw err;
    }
  }

  async create(dto: CreateConversationDto, actor: ConversationActorContext) {
    const prisma = this.getPrisma();
    // Super Admin must explicitly select a valid Customer workspace; never infer from lead.customerId.
    const customerId =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? (dto.customerId ?? null)
        : actor.tenantCustomerId;

    if (!customerId) {
      throw new BadRequestError('A valid Customer workspace (customerId) is required to create a conversation');
    }

    if (typeof (prisma as unknown as { customer?: { findFirst?: unknown } }).customer?.findFirst === 'function') {
      const customer = await prisma.customer.findFirst({
        where: { id: customerId, deletedAt: null },
        select: { id: true },
      });
      if (!customer) {
        throw new BadRequestError('Selected Customer workspace was not found');
      }
    }

    if (
      dto.leadId &&
      typeof (prisma as unknown as { lead?: { findFirst?: unknown } }).lead?.findFirst === 'function'
    ) {
      const scopedLead = await prisma.lead.findFirst({
        where: {
          id: dto.leadId,
          deletedAt: null,
          ...(actor.role === ACTIVE_ROLES.SUPER_ADMIN
            ? { OR: [{ customerId }, { customerId: null }] }
            : { customerId }),
        },
        select: { id: true },
      });
      if (!scopedLead) {
        throw new NotFoundError('Lead not found in this workspace');
      }
    }

    // Validate assignedTo belongs to the target tenant; never transfer cross-tenant assignments.
    let resolvedAssignedTo: string | null =
      actor.dashboardTier === DASHBOARD_TIERS.AGENT ? actor.userId : null;
    if (dto.assignedTo && actor.dashboardTier !== DASHBOARD_TIERS.AGENT) {
      if (typeof (prisma as unknown as { user?: { findFirst?: unknown } }).user?.findFirst === 'function') {
        const tenantUser = await prisma.user.findFirst({
          where: { id: dto.assignedTo, customerId, deletedAt: null },
          select: { id: true },
        });
        resolvedAssignedTo = tenantUser ? tenantUser.id : null;
      } else {
        resolvedAssignedTo = null;
      }
    }

    const contact = await this.ensureTenantContactForConversation(prisma, {
      customerId,
      channel: dto.channel,
      externalContactId: dto.externalContactId,
      leadId: dto.leadId,
      assignedTo: resolvedAssignedTo,
      allowNullLeadCustomerId: actor.role === ACTIVE_ROLES.SUPER_ADMIN,
    });

    const existing = await prisma.conversation.findFirst({
      where: {
        customerId,
        channel: dto.channel,
        OR: [
          { externalContactId: dto.externalContactId },
          ...(dto.leadId ? [{ leadId: dto.leadId }] : []),
        ],
      },
      include: {
        lead: { select: { id: true, name: true, phone: true, stage: true } },
        assignedUser: { select: { id: true, name: true, email: true } },
      },
    });

    if (existing) {
      if (existing.deletedAt) {
        // Opening a chat again after it was deleted: show it in the inbox instead of a hidden one
        const restored = await prisma.conversation.update({
          where: { id: existing.id },
          data: { deletedAt: null },
          include: {
            lead: { select: { id: true, name: true, phone: true, stage: true } },
            assignedUser: { select: { id: true, name: true, email: true } },
          },
        });
        realtimeEmitter.emitToTenant(customerId, 'conversation:updated', restored);
        return { conversation: restored, contact, created: false };
      }
      return { conversation: existing, contact, created: false };
    }

    let channelAccount = await prisma.channelAccount.findFirst({
      where: { customerId, channelType: dto.channel },
    });

    if (!channelAccount) {
      channelAccount = await prisma.channelAccount.create({
        data: {
          customerId,
          channelType: dto.channel,
          status: 'disconnected',
          businessName: dto.channel === 'Telegram' ? 'Telegram Bot' : 'WhatsApp Business',
          phoneOrUsername: 'pending',
        },
      });
    }

    let conversation;
    try {
      conversation = await prisma.conversation.create({
        data: {
          customerId,
          channelAccountId: channelAccount.id,
          leadId: dto.leadId ?? null,
          assignedTo: resolvedAssignedTo,
          channel: dto.channel,
          externalContactId: dto.externalContactId,
          tags: dto.tags ?? [],
        },
        include: {
          lead: { select: { id: true, name: true, phone: true, stage: true } },
          assignedUser: { select: { id: true, name: true, email: true } },
        },
      });
    } catch (err) {
      if (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002') {
        const concurrent = await prisma.conversation.findFirst({
          where: {
            customerId,
            channel: dto.channel,
            externalContactId: dto.externalContactId,
          },
          include: {
            lead: { select: { id: true, name: true, phone: true, stage: true } },
            assignedUser: { select: { id: true, name: true, email: true } },
          },
        });
        if (concurrent) {
          return { conversation: concurrent, contact, created: false };
        }
      }
      throw err;
    }

    realtimeEmitter.emitToTenant(customerId, 'conversation:updated', conversation);
    return { conversation, contact, created: true };
  }

  async update(id: string, dto: UpdateConversationDto, actor: ConversationActorContext) {
    const prisma = this.getPrisma();
    const existing = await this.findScopedConversation(id, actor);

    if (dto.assignedTo) {
      const targetUser = await prisma.user.findFirst({
        where: { id: dto.assignedTo, customerId: existing.customerId, deletedAt: null },
        select: { id: true },
      });
      if (!targetUser) {
        throw new BadRequestError('Assigned user does not belong to this workspace');
      }
    }

    const updated = await prisma.conversation.update({
      where: { id },
      data: {
        ...(dto.assignedTo !== undefined ? { assignedTo: dto.assignedTo } : {}),
        // Keep handover state consistent with manual edits (resume AI / assign).
        ...(dto.aiPaused === false
          ? { handoverStatus: 'None' as const, handoverReason: null, handoverNote: null, handoverRequestedAt: null, aiFailureCount: 0 }
          : {}),
        ...(dto.assignedTo && dto.aiPaused !== false && existing.handoverStatus === 'Pending'
          ? { handoverStatus: 'Assigned' as const }
          : {}),
        ...(dto.tags !== undefined ? { tags: dto.tags as Prisma.InputJsonValue } : {}),
        ...(dto.optedOut !== undefined ? { optedOut: dto.optedOut } : {}),
        ...(dto.aiPaused !== undefined ? { aiPaused: dto.aiPaused } : {}),
        ...(dto.unreadCount !== undefined ? { unreadCount: dto.unreadCount } : {}),
      },
    });

    if (dto.notes !== undefined && dto.notes !== null && dto.notes.trim()) {
      await prisma.message
        .create({
          data: {
            customerId: existing.customerId,
            conversationId: existing.id,
            senderUserId: actor.userId,
            senderType: 'Agent',
            messageType: 'note',
            body: dto.notes.trim(),
            status: 'sent',
            isInternalNote: true,
          },
        })
        .catch(() => {});
    }

    return {
      ...updated,
      ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
    };
  }

  async listMessages(
    conversationId: string,
    query: z.infer<typeof paginationQuerySchema>,
    actor: ConversationActorContext
  ) {
    const prisma = this.getPrisma();
    const conv = await this.findScopedConversation(conversationId, actor);
    const where: Prisma.MessageWhereInput = {
      customerId: conv.customerId,
      conversationId: conv.id,
    };
    const skip = (query.page - 1) * query.limit;

    const [items, total] = await Promise.all([
      prisma.message.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: [{ providerTimestamp: 'asc' }, { createdAt: 'asc' }],
        include: {
          senderUser: { select: { id: true, name: true, email: true } },
        },
      }),
      prisma.message.count({ where }),
    ]);

    return {
      items,
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async sendMessage(
    conversationId: string,
    dto: SendMessageDto,
    actor: ConversationActorContext
  ) {
    const prisma = this.getPrisma();
    const conv = await this.findScopedConversation(conversationId, actor);

    if (conv.optedOut && !dto.isInternalNote) {
      throw new BadRequestError('Cannot send outbound message to an opted-out contact');
    }

    const now = new Date();
    const isNote = dto.isInternalNote || dto.messageType === 'note';

    const createdMsg = await prisma.$transaction(async (tx) => {
      const msg = await tx.message.create({
        data: {
          customerId: conv.customerId,
          conversationId: conv.id,
          senderUserId: actor.userId,
          senderType: 'Agent',
          origin: 'CRM_API',
          messageType: isNote ? 'note' : dto.messageType,
          body: dto.body,
          mediaUrl: dto.mediaUrl ?? null,
          mediaMimeType: dto.mediaMimeType ?? null,
          providerTimestamp: now,
          status: isNote ? 'sent' : 'queued',
          isInternalNote: isNote,
        },
      });

      if (!isNote) {
        await tx.conversation.update({
          where: { id: conv.id },
          data: {
            lastMessagePreview: dto.body.slice(0, 255),
            lastMessageAt: now,
            unreadCount: 0,
            aiPaused: true,
          },
        });
      }

      return msg;
    });

    if (!isNote && conv.channel === 'WhatsApp') {
      // Admit against the monthly WhatsApp quota before anything is queued.
      const admission = await this.quotaService.reserve(conv.customerId, createdMsg.id);
      if (!admission.ok) {
        const reason = quotaExhaustedMessage(admission.usage);
        const failed = await prisma.message.update({
          where: { id: createdMsg.id },
          data: { status: 'failed', errorReason: reason },
        });
        realtimeEmitter.emitToTenant(conv.customerId, 'conversation:message', failed);
        throw new QuotaExceededError(reason);
      }
    }

    realtimeEmitter.emitToTenant(conv.customerId, 'conversation:message', createdMsg);
    if (!isNote) {
      enqueueMessageJob({
        customerId: conv.customerId,
        conversationId: conv.id,
        messageId: createdMsg.id,
        channel: conv.channel,
      }).catch(() => {});
    }

    return createdMsg;
  }

  async retryMessage(messageId: string, actor: ConversationActorContext) {
    const prisma = this.getPrisma();
    const msg = await prisma.message.findFirst({
      where: {
        id: messageId,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
    });

    if (!msg) {
      throw new NotFoundError('Message not found');
    }

    if (msg.status !== 'failed') {
      throw new BadRequestError('Only failed messages can be retried');
    }

    // Retry on the real channel of the message (Telegram must not go through WhatsApp or its quota).
    const retryConv = await prisma.conversation.findFirst({
      where: { id: msg.conversationId, customerId: msg.customerId },
      select: { channel: true },
    });
    const retryChannel = retryConv?.channel ?? 'WhatsApp';

    if (retryChannel === 'WhatsApp') {
      // A retry re-uses the message id, so an existing reservation is never charged twice.
      await this.quotaService.assertReserved(msg.customerId, msg.id);
    }

    const retried = await prisma.message.update({
      where: { id: msg.id },
      data: {
        status: 'queued',
        errorReason: null,
      },
    });
    realtimeEmitter.emitToTenant(msg.customerId, 'conversation:message', retried);
    enqueueMessageJob({
      customerId: msg.customerId,
      conversationId: msg.conversationId,
      messageId: retried.id,
      channel: retryChannel,
    }).catch(() => {});
    return retried;
  }
}
