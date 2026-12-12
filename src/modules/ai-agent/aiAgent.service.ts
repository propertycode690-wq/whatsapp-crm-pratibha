import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { ACTIVE_ROLES, type ActiveRole } from '../../common/constants/roles';
import { BadRequestError, NotFoundError } from '../../common/errors/AppError';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import type { WhatsAppDispatchService } from '../whatsapp/whatsappDispatch.service';
import type { InboundMessageHookPayload } from '../webhooks/webhooks.service';
import type { AiChatMessage, AiProviderId } from './providers/aiProvider.interface';
import { AiProviderRegistry } from './providers/aiProvider.registry';

export const upsertAiAgentDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    agentEnabled: z.boolean().optional(),
    automationEnabled: z.boolean().optional(),
    selectedProvider: z.enum(['chatgpt', 'gemini', 'claude']).optional(),
    autoFallbackEnabled: z.boolean().optional(),
    fallbackProvider: z.enum(['chatgpt', 'gemini', 'claude']).nullable().optional(),
    monthlySpendCapUsd: z.coerce.number().min(0).max(10000).optional(),
    providerApiKey: z.string().trim().min(8).max(512).optional(),
    systemInstructions: z.string().trim().max(4000).nullable().optional(),
    settings: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .strict();

export const createKnowledgeDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    type: z.enum(['faq', 'document', 'product', 'policy']).default('faq'),
    title: z.string().trim().min(2).max(191),
    content: z.string().trim().min(2).max(10000),
  })
  .strict();

export const knowledgeIdParamsSchema = z.object({
  id: z.string().uuid('Valid knowledge item ID is required'),
});

export const testAiPromptDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    message: z.string().trim().min(1).max(2000),
  })
  .strict();

export interface AiActorContext {
  userId: string;
  role: ActiveRole;
  tenantCustomerId: string | null;
}

export class AiAgentService {
  private readonly providerRegistry: AiProviderRegistry;

  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    providerRegistry?: AiProviderRegistry,
    private readonly whatsappDispatch?: WhatsAppDispatchService
  ) {
    this.providerRegistry = providerRegistry ?? new AiProviderRegistry(this.env.OPENAI_MODEL);
  }

  private resolveCustomerId(dtoCustomerId: string | undefined, actor: AiActorContext): string {
    const customerId =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? (dtoCustomerId ?? actor.tenantCustomerId)
        : actor.tenantCustomerId;
    if (!customerId) throw new BadRequestError('customerId is required');
    return customerId;
  }

  async getWorkspaceAi(actor: AiActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(undefined, actor);

    const [config, knowledgeItems] = await Promise.all([
      prisma.aiAgentConfig.findUnique({
        where: { customerId },
        select: {
          id: true,
          customerId: true,
          agentEnabled: true,
          automationEnabled: true,
          selectedProvider: true,
          autoFallbackEnabled: true,
          fallbackProvider: true,
          monthlySpendCapUsd: true,
          systemInstructions: true,
          settings: true,
          updatedAt: true,
        },
      }),
      prisma.aiKnowledgeItem.findMany({
        where: { customerId, deletedAt: null },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return {
      config: config
        ? { ...config, monthlySpendCapUsd: Number(config.monthlySpendCapUsd) }
        : {
            customerId,
            agentEnabled: false,
            automationEnabled: false,
            selectedProvider: 'chatgpt',
            autoFallbackEnabled: true,
            fallbackProvider: null,
            monthlySpendCapUsd: 50,
            systemInstructions: null,
            settings: null,
          },
      knowledgeItems,
    };
  }

  async upsertConfig(dto: z.infer<typeof upsertAiAgentDtoSchema>, actor: AiActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);

    const updated = await prisma.aiAgentConfig.upsert({
      where: { customerId },
      update: {
        ...(dto.agentEnabled !== undefined ? { agentEnabled: dto.agentEnabled } : {}),
        ...(dto.automationEnabled !== undefined ? { automationEnabled: dto.automationEnabled } : {}),
        ...(dto.selectedProvider !== undefined ? { selectedProvider: dto.selectedProvider } : {}),
        ...(dto.autoFallbackEnabled !== undefined
          ? { autoFallbackEnabled: dto.autoFallbackEnabled }
          : {}),
        ...(dto.fallbackProvider !== undefined ? { fallbackProvider: dto.fallbackProvider } : {}),
        ...(dto.monthlySpendCapUsd !== undefined
          ? { monthlySpendCapUsd: dto.monthlySpendCapUsd.toFixed(4) }
          : {}),
        ...(dto.systemInstructions !== undefined
          ? { systemInstructions: dto.systemInstructions }
          : {}),
        ...(dto.settings !== undefined ? { settings: dto.settings as Prisma.InputJsonValue } : {}),
      },
      create: {
        customerId,
        agentEnabled: dto.agentEnabled ?? false,
        automationEnabled: dto.automationEnabled ?? false,
        selectedProvider: dto.selectedProvider ?? 'chatgpt',
        autoFallbackEnabled: dto.autoFallbackEnabled ?? true,
        fallbackProvider: dto.fallbackProvider ?? null,
        monthlySpendCapUsd: (dto.monthlySpendCapUsd ?? 50).toFixed(4),
        systemInstructions: dto.systemInstructions ?? null,
        ...(dto.settings !== undefined ? { settings: dto.settings as Prisma.InputJsonValue } : {}),
      },
      select: {
        id: true,
        customerId: true,
        agentEnabled: true,
        automationEnabled: true,
        selectedProvider: true,
        autoFallbackEnabled: true,
        fallbackProvider: true,
        monthlySpendCapUsd: true,
        systemInstructions: true,
        settings: true,
        updatedAt: true,
      },
    });

    return {
      ...updated,
      monthlySpendCapUsd: Number(updated.monthlySpendCapUsd),
    };
  }

  async addKnowledge(dto: z.infer<typeof createKnowledgeDtoSchema>, actor: AiActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);

    return prisma.aiKnowledgeItem.create({
      data: {
        customerId,
        type: dto.type,
        title: dto.title,
        content: dto.content,
      },
    });
  }

  async deleteKnowledge(id: string, actor: AiActorContext) {
    const prisma = this.getPrisma();
    const existing = await prisma.aiKnowledgeItem.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
      select: { id: true },
    });
    if (!existing) throw new NotFoundError('Knowledge item not found');

    await prisma.aiKnowledgeItem.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  async listLogs(actor: AiActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(undefined, actor);

    const logs = await prisma.aiActivityLog.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return logs.map((l) => ({
      ...l,
      tokenCostUsd: l.tokenCostUsd !== null ? Number(l.tokenCostUsd) : 0,
    }));
  }

  private resolveGlobalProviderApiKey(providerId: AiProviderId): string | null {
    if (providerId === 'chatgpt') {
      return this.env.OPENAI_API_KEY ?? null;
    }
    return null;
  }

  async generateReplyForCustomer(params: {
    customerId: string;
    conversationId?: string;
    userMessage: string;
    ignoreEnabledFlag?: boolean;
  }) {
    const prisma = this.getPrisma();
    const [config, knowledgeItems, customer] = await Promise.all([
      prisma.aiAgentConfig.findUnique({ where: { customerId: params.customerId } }),
      prisma.aiKnowledgeItem.findMany({
        where: { customerId: params.customerId, deletedAt: null },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
      prisma.customer.findFirst({
        where: { id: params.customerId, deletedAt: null },
        select: { companyName: true, industry: true },
      }),
    ]);

    if (!params.ignoreEnabledFlag && !config?.agentEnabled) {
      return { generated: false as const, reason: 'AI_AGENT_DISABLED' };
    }

    const primaryProvider = ((config?.selectedProvider as AiProviderId | undefined) || 'chatgpt');
    const apiKey = this.resolveGlobalProviderApiKey(primaryProvider);

    if (!apiKey) {
      if (typeof (prisma as unknown as { aiActivityLog?: unknown }).aiActivityLog === 'object') {
        await prisma.aiActivityLog
          .create({
            data: {
              customerId: params.customerId,
              conversationId: params.conversationId ?? null,
              provider: primaryProvider,
              activityType: 'AutoReplySkipped',
              details: `Missing API key for provider ${primaryProvider}`,
              status: 'Failed',
              tokenCostUsd: '0.0000',
            },
          })
          .catch(() => {});
      }
      return { generated: false as const, reason: 'AI_API_KEY_NOT_CONFIGURED' };
    }

    // Check monthly AI spend cap
    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);
    let spentThisMonth = 0;
    if (typeof (prisma as unknown as { aiActivityLog?: unknown }).aiActivityLog === 'object') {
      const logs = await prisma.aiActivityLog.findMany({
        where: { customerId: params.customerId, createdAt: { gte: monthStart } },
        select: { tokenCostUsd: true },
      });
      spentThisMonth = logs.reduce((acc, item) => acc + Number(item.tokenCostUsd ?? 0), 0);
    }

    const monthlyCap = Number(config?.monthlySpendCapUsd ?? 50);
    if (monthlyCap > 0 && spentThisMonth >= monthlyCap) {
      return { generated: false as const, reason: 'AI_SPEND_CAP_REACHED' };
    }

    const kbBlock =
      knowledgeItems.length > 0
        ? knowledgeItems
            .map((k) => `[${k.type.toUpperCase()}] ${k.title}: ${k.content}`)
            .join('\n')
        : 'No custom knowledge base items configured yet.';

    const businessName = customer?.companyName || 'Our Business';
    const systemPrompt = [
      `You are the WhatsApp AI Customer Support & Sales Assistant for ${businessName}.`,
      config?.systemInstructions ||
        'Reply concisely, politely, and accurately in the customer’s language. Do not invent prices or policies not in the knowledge base.',
      `\nBusiness Knowledge Base:\n${kbBlock}`,
    ].join('\n\n');

    const messages: AiChatMessage[] = [{ role: 'system', content: systemPrompt }];

    if (params.conversationId) {
      const recent = await prisma.message.findMany({
        where: {
          customerId: params.customerId,
          conversationId: params.conversationId,
          isInternalNote: false,
        },
        orderBy: { createdAt: 'desc' },
        take: 8,
      });
      for (const msg of recent.reverse()) {
        messages.push({
          role: msg.senderType === 'Customer' ? 'user' : 'assistant',
          content: msg.body,
        });
      }
    }

    const lastMsg = messages[messages.length - 1];
    if (!lastMsg || lastMsg.role !== 'user' || lastMsg.content !== params.userMessage) {
      messages.push({ role: 'user', content: params.userMessage });
    }

    const settingsObj =
      config?.settings && typeof config.settings === 'object'
        ? (config.settings as { model?: string; temperature?: number })
        : {};

    const provider = this.providerRegistry.getProvider(primaryProvider);
    const completion = await provider.generateCompletion({
      messages,
      apiKey,
      model: settingsObj.model,
      temperature: settingsObj.temperature,
    });

    if (typeof (prisma as unknown as { aiActivityLog?: unknown }).aiActivityLog === 'object') {
      await prisma.aiActivityLog
        .create({
          data: {
            customerId: params.customerId,
            conversationId: params.conversationId ?? null,
            provider: completion.provider,
            activityType: params.conversationId ? 'AutoReply' : 'PromptTest',
            details: `Model: ${completion.model} | Tokens: ${completion.promptTokens}+${completion.completionTokens}`,
            status: 'Success',
            tokenCostUsd: completion.estimatedCostUsd.toFixed(4),
          },
        })
        .catch(() => {});
    }

    return {
      generated: true as const,
      reply: completion.reply,
      provider: completion.provider,
      model: completion.model,
      estimatedCostUsd: completion.estimatedCostUsd,
    };
  }

  async testPrompt(dto: z.infer<typeof testAiPromptDtoSchema>, actor: AiActorContext) {
    const customerId = this.resolveCustomerId(dto.customerId, actor);
    const res = await this.generateReplyForCustomer({
      customerId,
      userMessage: dto.message,
      ignoreEnabledFlag: true,
    });

    if (!res.generated) {
      throw new BadRequestError(
        res.reason === 'AI_API_KEY_NOT_CONFIGURED'
          ? 'OpenAI API key is not configured in .env or workspace settings'
          : 'AI monthly spend cap reached'
      );
    }

    return res;
  }

  async handleInboundWhatsAppMessage(payload: InboundMessageHookPayload): Promise<void> {
    if (payload.aiPaused || payload.optedOut) return;

    const generated = await this.generateReplyForCustomer({
      customerId: payload.customerId,
      conversationId: payload.conversationId,
      userMessage: payload.bodyText,
    });

    if (!generated.generated || !this.whatsappDispatch) return;

    await this.whatsappDispatch.sendDirectMessage({
      customerId: payload.customerId,
      phone: payload.fromPhone,
      type: 'text',
      body: generated.reply,
      pricingCategory: 'Service',
      note: `AI Auto-Reply (${generated.provider})`,
    });
  }
}
