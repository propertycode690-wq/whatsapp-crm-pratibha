// Import internal module directly to bypass pdf-parse/index.js debug self-test when module.parent is null
// eslint-disable-next-line @typescript-eslint/no-var-requires
const pdfParse = require('pdf-parse/lib/pdf-parse') as (
  dataBuffer: Buffer
) => Promise<{ text?: string; numpages?: number }>;
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { ACTIVE_ROLES, type ActiveRole } from '../../common/constants/roles';
import { BadRequestError, NotFoundError } from '../../common/errors/AppError';
import { TelegramBotClient } from '../../common/services/telegramBotClient';
import { decryptSecret } from '../../common/utils/crypto';
import { isWhatsAppUserId } from '../../common/utils/whatsappRecipient';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { realtimeEmitter } from '../../realtime/socket';
import { upsertSharedLeadSafe } from '../leads/sharedLead.utils';
import type { WhatsAppDispatchService } from '../whatsapp/whatsappDispatch.service';
import type { InboundMessageHookPayload } from '../webhooks/webhooks.service';
import { HandoverService } from '../handover/handover.service';

export function isExplicitHumanHandoverRequest(userMessage: string): boolean {
  const text = userMessage.trim();
  if (!text) return false;
  return (
    /\b(speak|talk|connect|transfer|hand\s*over|handover|escalate|chat|put\s+me\s+through)\s+(me\s+)?(to|with)\s+(a\s+|an\s+|the\s+|your\s+)?(human|agent|representative|manager|person|someone|support|team\s+member)\b/i.test(
      text
    ) ||
    /\b(need|want|prefer|ask(?:ing)?\s+for)\s+(a\s+|an\s+|to\s+(?:speak|talk)\s+(?:to|with)\s+(?:a\s+|an\s+)?)?(human(?:\s+agent|\s+support|\s+assistance)?|real\s+person|live\s+agent|human\s+representative)\b/i.test(
      text
    ) ||
    /\b(call\s+me(\s+back)?|real\s+person|live\s+agent|human\s+agent|human\s+support|human\s+assistance)\b/i.test(
      text
    )
  );
}

/**
 * Detects generic AI fallback replies when a customer's message is gibberish or
 * unrecognized, even if the model omitted the [UNRESOLVED] tag.
 */
export function isUnrecognizedOrFallbackReply(reply: string): boolean {
  const text = reply.trim();
  if (!text) return false;
  return (
    /\bhaving trouble understanding\b/i.test(text) ||
    /\b(couldn't|could not|can't|cannot|didn't|did not|unable to)\s+(understand|comprehend|make sense of|process)\s+(your|that|this)\s+(message|request|query|input)\b/i.test(
      text
    ) ||
    /\b(didn't|did not|couldn't|could not)\s+quite\s+(catch|understand|get)\s+(that|what you)\b/i.test(
      text
    ) ||
    /\b(message|input)\s+(is|appears|seems)\s+(unclear|garbled|unrecognized|not clear)\b/i.test(
      text
    )
  );
}

export interface InboundTelegramMessageHookPayload {
  customerId: string;
  channelAccountId: string;
  conversationId: string;
  chatId: string;
  bodyText: string;
  aiPaused: boolean;
  optedOut: boolean;
}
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

export const knowledgeTypeEnum = z.enum(['faq', 'document', 'product', 'service', 'pricing', 'policy']);

export const createKnowledgeDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    type: knowledgeTypeEnum.default('faq'),
    title: z.string().trim().min(2).max(191),
    content: z.string().trim().min(2).max(10000),
  })
  .strict();

export const updateKnowledgeDtoSchema = z
  .object({
    type: knowledgeTypeEnum.optional(),
    title: z.string().trim().min(2).max(191).optional(),
    content: z.string().trim().min(2).max(10000).optional(),
  })
  .strict()
  .refine((v) => v.type !== undefined || v.title !== undefined || v.content !== undefined, {
    message: 'At least one field (type, title, or content) is required',
  });

export const uploadPdfKnowledgeDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    title: z.string().trim().min(2).max(191),
    type: knowledgeTypeEnum.default('document'),
    pdfBase64: z.string().trim().min(16).max(8_000_000),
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

export const MAX_PDF_UPLOAD_BYTES = 5 * 1024 * 1024;

const DEFAULT_SYSTEM_INSTRUCTIONS =
  'Reply politely, concisely, and helpfully in the customer’s language using the Business Knowledge Base for business-specific details.';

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
    private readonly whatsappDispatch?: WhatsAppDispatchService,
    private readonly telegramClient: TelegramBotClient = new TelegramBotClient()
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

    const [config, knowledgeItems, aiRepliesLogged] = await Promise.all([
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
      typeof (prisma as unknown as { aiActivityLog?: { count?: unknown } }).aiActivityLog?.count ===
      'function'
        ? prisma.aiActivityLog.count({
            where: { customerId, activityType: 'AutoReply', status: 'Success' },
          })
        : Promise.resolve(0),
    ]);

    return {
      config: config
        ? {
            ...config,
            monthlySpendCapUsd: Number(config.monthlySpendCapUsd),
            systemInstructions: config.systemInstructions || DEFAULT_SYSTEM_INSTRUCTIONS,
          }
        : {
            customerId,
            agentEnabled: false,
            automationEnabled: false,
            selectedProvider: 'chatgpt',
            autoFallbackEnabled: true,
            fallbackProvider: null,
            monthlySpendCapUsd: 50,
            systemInstructions: DEFAULT_SYSTEM_INSTRUCTIONS,
            settings: null,
          },
      knowledgeItems,
      stats: {
        aiRepliesLogged,
      },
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

  async updateKnowledge(
    id: string,
    dto: z.infer<typeof updateKnowledgeDtoSchema>,
    actor: AiActorContext
  ) {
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

    return prisma.aiKnowledgeItem.update({
      where: { id: existing.id },
      data: {
        ...(dto.type !== undefined ? { type: dto.type } : {}),
        ...(dto.title !== undefined ? { title: dto.title } : {}),
        ...(dto.content !== undefined ? { content: dto.content } : {}),
      },
    });
  }

  private async extractTextFromPdfBuffer(buffer: Buffer): Promise<string> {
    if (!buffer || buffer.length === 0) {
      throw new BadRequestError('Uploaded PDF file is empty');
    }
    if (buffer.length > MAX_PDF_UPLOAD_BYTES) {
      throw new BadRequestError('PDF file exceeds maximum 5 MB size');
    }
    const header = buffer.subarray(0, 5).toString('latin1');
    if (!header.startsWith('%PDF-')) {
      throw new BadRequestError('Uploaded file is not a valid PDF document');
    }

    const raw = buffer.toString('latin1');
    if (/\/Encrypt\b/.test(raw)) {
      throw new BadRequestError(
        'Encrypted or password-protected PDFs are not supported. Please upload an unencrypted text-based PDF.'
      );
    }

    let parsedText = '';
    try {
      const parsed = await pdfParse(buffer);
      parsedText = typeof parsed?.text === 'string' ? parsed.text : '';
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/password|encrypt/i.test(msg)) {
        throw new BadRequestError(
          'Encrypted or password-protected PDFs are not supported. Please upload an unencrypted text-based PDF.'
        );
      }
      throw new BadRequestError(
        'Could not parse this PDF document. Please ensure it is a valid, uncorrupted PDF.'
      );
    }

    const cleaned = parsedText
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (cleaned.length < 5) {
      throw new BadRequestError(
        'Could not extract searchable text from this PDF (scanned/image-only PDFs are not supported). Please paste the text or upload a text-based PDF.'
      );
    }

    return cleaned.slice(0, 10000);
  }

  async uploadPdfKnowledgeBuffer(
    params: {
      title: string;
      type?: z.infer<typeof knowledgeTypeEnum>;
      fileBuffer: Buffer;
      mimeType?: string;
      fileName?: string;
      customerId?: string;
    },
    actor: AiActorContext
  ) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(params.customerId, actor);

    const mime = String(params.mimeType || '').toLowerCase();
    const fileName = String(params.fileName || '').toLowerCase();
    const validMime =
      !mime ||
      mime === 'application/pdf' ||
      mime === 'application/x-pdf' ||
      (mime === 'application/octet-stream' && fileName.endsWith('.pdf'));
    if (!validMime) {
      throw new BadRequestError('Only PDF (.pdf) files are allowed');
    }

    const extractedContent = await this.extractTextFromPdfBuffer(params.fileBuffer);
    const cleanTitle = String(params.title || params.fileName || 'Uploaded PDF')
      .replace(/\.pdf$/i, '')
      .trim()
      .slice(0, 191);

    return prisma.aiKnowledgeItem.create({
      data: {
        customerId,
        type: params.type ?? 'document',
        title: cleanTitle || 'Uploaded PDF',
        content: extractedContent,
      },
    });
  }

  async uploadPdfKnowledge(dto: z.infer<typeof uploadPdfKnowledgeDtoSchema>, actor: AiActorContext) {
    const base64Clean = dto.pdfBase64.replace(/^data:application\/pdf;base64,/i, '').trim();
    const buffer = Buffer.from(base64Clean, 'base64');
    return this.uploadPdfKnowledgeBuffer(
      {
        title: dto.title,
        type: dto.type,
        fileBuffer: buffer,
        mimeType: 'application/pdf',
        customerId: dto.customerId,
      },
      actor
    );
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
    const [config, allKnowledgeItems, customer] = await Promise.all([
      prisma.aiAgentConfig.findUnique({ where: { customerId: params.customerId } }),
      prisma.aiKnowledgeItem.findMany({
        where: { customerId: params.customerId, deletedAt: null },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.customer.findFirst({
        where: { id: params.customerId, deletedAt: null },
        select: { companyName: true, industry: true },
      }),
    ]);

    const queryLower = params.userMessage.toLowerCase();
    const queryTokens = queryLower
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2);
    const categoryBoosts: Record<string, boolean> = {
      pricing: /\b(price|pricing|cost|fee|fees|rate|rates|charge|charges|plan|plans|rs|inr|usd|\$)\b/.test(queryLower),
      product: /\b(product|products|item|items|buy|purchase|feature|features|spec|specs)\b/.test(queryLower),
      service: /\b(service|services|support|consult|consultation|checkup|treatment|package)\b/.test(queryLower),
      policy: /\b(policy|policies|refund|cancel|cancellation|return|warranty|terms|privacy)\b/.test(queryLower),
      faq: /\b(faq|hour|hours|timing|timings|open|close|location|address|where|when|how)\b/.test(queryLower),
    };
    const knowledgeItems = [...allKnowledgeItems]
      .map((item) => {
        const typeKey = String(item.type || '').toLowerCase();
        const hay = `${typeKey} ${item.title} ${item.content}`.toLowerCase();
        let score = queryTokens.reduce((acc, tok) => (hay.includes(tok) ? acc + 1 : acc), 0);
        if (categoryBoosts[typeKey]) score += 2;
        return { item, score };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 25)
      .map((x) => x.item);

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

    const settingsObj =
      config?.settings && typeof config.settings === 'object'
        ? (config.settings as { model?: string; temperature?: number; tone?: string })
        : {};
    const replyTone = settingsObj.tone || 'Professional & Helpful';

    const businessName = customer?.companyName || 'Our Business';
    const systemPrompt = [
      `You are the WhatsApp AI Sales & Customer Support Assistant for ${businessName}.`,
      `Reply Tone: ${replyTone}.`,
      config?.systemInstructions || DEFAULT_SYSTEM_INSTRUCTIONS,
      [
        'Response & Grounding Rules:',
        '- For business-specific questions (products, services, pricing, working hours, policies, FAQs), answer directly and accurately using ONLY the Business Knowledge Base below.',
        '- NEVER invent or guess business-specific prices, discounts, policies, working hours, availability, or product/service details that are not in the Business Knowledge Base.',
        '- If a business-specific detail is missing from the Business Knowledge Base, honestly say you do not have that exact business detail yet and politely offer to connect them with a human team member if they would like (do NOT trigger handover automatically for missing info).',
        '- For general conversational or general factual questions (e.g., greetings or general knowledge like "Where is India?"), answer politely, concisely, and accurately without triggering human handover.',
        '- ONLY when the customer explicitly asks to speak with a human, agent, manager, or requests a callback/human assistance, confirm that a human team member will assist them and append [HANDOVER_NEEDED] at the very end.',
        '- ALSO append [HANDOVER_NEEDED] (and tell the customer a human will follow up) when the situation clearly needs a person: an angry or distressed customer, a formal complaint, a legal threat, a refund or payment dispute, or a safety/medical emergency.',
        '- If you cannot answer the customer\'s question from the Business Knowledge Base OR cannot understand an unrecognized/gibberish message, append [UNRESOLVED] at the very end. Do not append it for greetings or questions you answered.',
        '- If the customer shows genuine interest in buying, pricing, demo, or availing a business product/service, append [LEAD_QUALIFIED: <brief 1-line requirement>] at the very end.',
      ].join('\n'),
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

    const provider = this.providerRegistry.getProvider(primaryProvider);
    const completion = await provider.generateCompletion({
      messages,
      apiKey,
      model: settingsObj.model,
      temperature: settingsObj.temperature,
    });

    const rawReply = completion.reply;
    const explicitHumanRequest = isExplicitHumanHandoverRequest(params.userMessage);
    const handoverNeeded = /\[HANDOVER_NEEDED\]/i.test(rawReply) || explicitHumanRequest;
    const leadMatch = /\[LEAD_QUALIFIED:\s*([^\]]+)\]/i.exec(rawReply);
    const qualifiedRequirement = leadMatch?.[1]?.trim() || null;

    const cleanReply = rawReply
      .replace(/\[HANDOVER_NEEDED\]/gi, '')
      .replace(/\[UNRESOLVED\]/gi, '')
      .replace(/\[LEAD_QUALIFIED:[^\]]*\]/gi, '')
      .trim();

    const unresolved =
      /\[UNRESOLVED\]/i.test(rawReply) || isUnrecognizedOrFallbackReply(cleanReply);

    if (
      !params.conversationId &&
      typeof (prisma as unknown as { aiActivityLog?: unknown }).aiActivityLog === 'object'
    ) {
      await prisma.aiActivityLog
        .create({
          data: {
            customerId: params.customerId,
            conversationId: null,
            provider: completion.provider,
            activityType: 'PromptTest',
            details: `Model: ${completion.model} | Tokens: ${completion.promptTokens}+${completion.completionTokens}`,
            status: 'Success',
            tokenCostUsd: completion.estimatedCostUsd.toFixed(4),
          },
        })
        .catch(() => {});
    }

    return {
      generated: true as const,
      reply: cleanReply || rawReply,
      provider: completion.provider,
      model: completion.model,
      promptTokens: completion.promptTokens,
      completionTokens: completion.completionTokens,
      estimatedCostUsd: completion.estimatedCostUsd,
      handoverNeeded,
      explicitHumanRequest,
      unresolved,
      qualifiedRequirement,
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

  /** Generates an AI reply while tracking repeated failures and honouring a concurrent human takeover. */
  private async generateWithHandoverTracking(
    customerId: string,
    conversationId: string | undefined,
    userMessage: string
  ) {
    let generated;
    try {
      generated = await this.generateReplyForCustomer({ customerId, conversationId, userMessage });
    } catch (err) {
      await this.trackAiFailure(customerId, conversationId);
      throw err;
    }

    if (!generated.generated) {
      if (
        generated.reason === 'AI_API_KEY_NOT_CONFIGURED' ||
        generated.reason === 'AI_SPEND_CAP_REACHED'
      ) {
        await this.trackAiFailure(customerId, conversationId);
      }
      return null;
    }

    // A human may have taken over (or handover started) while the AI was generating: never send then.
    if (conversationId) {
      const prisma = this.getPrisma();
      if (typeof prisma.conversation?.findFirst === 'function') {
        const fresh = await prisma.conversation
          .findFirst({
            where: { id: conversationId, customerId },
            select: { aiPaused: true },
          })
          .catch(() => null);
        if (fresh?.aiPaused) return null;
      }
    }
    return generated;
  }

  private async trackAiFailure(customerId: string, conversationId: string | undefined): Promise<void> {
    if (!conversationId) return;
    try {
      await new HandoverService(this.getPrisma).recordAiProblem(customerId, conversationId, 'failure');
    } catch {
      // handover tracking must never break message processing
    }
  }

  /** Starts a human handover (or tracks an unresolved answer) after a successful AI generation. */
  private async applyHandoverOrTrack(
    customerId: string,
    conversationId: string | undefined,
    generated: { handoverNeeded: boolean; explicitHumanRequest: boolean; unresolved: boolean }
  ): Promise<void> {
    if (!conversationId) return;
    const handover = new HandoverService(this.getPrisma);
    try {
      if (generated.handoverNeeded) {
        await handover.requestHandover({
          customerId,
          conversationId,
          reason: generated.explicitHumanRequest ? 'customer_request' : 'ai_detected',
        });
      } else if (generated.unresolved) {
        await handover.recordAiProblem(customerId, conversationId, 'unresolved');
      } else {
        await handover.resetAiProblems(customerId, conversationId);
      }
    } catch {
      if (generated.handoverNeeded) await this.legacyPauseAi(customerId, conversationId);
    }
  }

  /** Fallback: at minimum stop AI replies, scoped by conversationId + customerId. */
  private async legacyPauseAi(customerId: string, conversationId: string): Promise<void> {
    const prisma = this.getPrisma();
    if (typeof prisma.conversation?.updateMany === 'function') {
      await prisma.conversation
        .updateMany({ where: { id: conversationId, customerId }, data: { aiPaused: true } })
        .catch(() => {});
    } else if (typeof prisma.conversation?.update === 'function') {
      await prisma.conversation
        .update({ where: { id: conversationId }, data: { aiPaused: true } })
        .catch(() => {});
    }
  }

  async handleInboundWhatsAppMessage(payload: InboundMessageHookPayload): Promise<void> {
    if (payload.aiPaused || payload.optedOut) return;

    const generated = await this.generateWithHandoverTracking(
      payload.customerId,
      payload.conversationId,
      payload.bodyText
    );
    if (!generated) return;

    const prisma = this.getPrisma();

    await this.applyHandoverOrTrack(payload.customerId, payload.conversationId, generated);

    // Create/update Lead only when customer shows genuine product/service interest. A lead needs a
    // phone number, which is unknown for people who hide it.
    if (
      generated.qualifiedRequirement &&
      !isWhatsAppUserId(payload.fromPhone) &&
      typeof prisma.lead?.findFirst === 'function'
    ) {
      const contact =
        typeof prisma.contact?.findFirst === 'function'
          ? await prisma.contact
              .findFirst({
                where: { customerId: payload.customerId, phone: payload.fromPhone, deletedAt: null },
                select: { name: true, email: true },
              })
              .catch(() => null)
          : null;

      await upsertSharedLeadSafe(
        prisma,
        {
          customerId: payload.customerId,
          name: contact?.name || payload.fromPhone,
          phone: payload.fromPhone,
          email: contact?.email ?? null,
          source: 'WhatsApp AI Agent',
          attribution: {
            inquiryMessage: `AI Qualified Requirement: ${generated.qualifiedRequirement}`,
          },
        },
        'merge_preserve'
      ).catch(() => {});
    }

    if (!this.whatsappDispatch) return;

    const hasLogTable =
      typeof (prisma as unknown as { aiActivityLog?: { create?: unknown } }).aiActivityLog
        ?.create === 'function';

    try {
      await this.whatsappDispatch.sendDirectMessage({
        customerId: payload.customerId,
        phone: payload.fromPhone,
        type: 'text',
        body: generated.reply,
        pricingCategory: 'Service',
        note: `AI Auto-Reply (${generated.provider})`,
      });

      if (hasLogTable) {
        await prisma.aiActivityLog
          .create({
            data: {
              customerId: payload.customerId,
              conversationId: payload.conversationId ?? null,
              provider: generated.provider,
              activityType: 'AutoReply',
              details: `Model: ${generated.model} | Tokens: ${generated.promptTokens}+${generated.completionTokens}`,
              status: 'Success',
              tokenCostUsd: generated.estimatedCostUsd.toFixed(4),
            },
          })
          .catch(() => {});
      }
    } catch (err) {
      if (hasLogTable) {
        await prisma.aiActivityLog
          .create({
            data: {
              customerId: payload.customerId,
              conversationId: payload.conversationId ?? null,
              provider: generated.provider,
              activityType: 'AutoReply',
              details: `Delivery failed (${generated.model}): ${err instanceof Error ? err.message : 'Unknown error'}`,
              status: 'Failed',
              tokenCostUsd: generated.estimatedCostUsd.toFixed(4),
            },
          })
          .catch(() => {});
      }
      await this.trackAiFailure(payload.customerId, payload.conversationId);
      throw err;
    }
  }

  async handleInboundTelegramMessage(payload: InboundTelegramMessageHookPayload): Promise<void> {
    if (payload.aiPaused || payload.optedOut) return;

    const generated = await this.generateWithHandoverTracking(
      payload.customerId,
      payload.conversationId,
      payload.bodyText
    );
    if (!generated) return;

    const prisma = this.getPrisma();

    await this.applyHandoverOrTrack(payload.customerId, payload.conversationId, generated);

    if (generated.qualifiedRequirement && typeof prisma.lead?.findFirst === 'function') {
      const contact =
        typeof prisma.contact?.findFirst === 'function'
          ? await prisma.contact
              .findFirst({
                where: {
                  customerId: payload.customerId,
                  channel: 'Telegram',
                  phone: { in: [`tg:${payload.chatId}`, payload.chatId] },
                  deletedAt: null,
                },
                select: { name: true, email: true },
              })
              .catch(() => null)
          : null;

      await upsertSharedLeadSafe(
        prisma,
        {
          customerId: payload.customerId,
          name: contact?.name || `Telegram User (${payload.chatId})`,
          phone: payload.chatId,
          email: contact?.email ?? null,
          source: 'Telegram AI Agent',
          attribution: {
            inquiryMessage: `AI Qualified Requirement: ${generated.qualifiedRequirement}`,
          },
        },
        'merge_preserve'
      ).catch(() => {});
    }

    const account =
      typeof (prisma as unknown as { channelAccount?: { findFirst?: unknown } }).channelAccount
        ?.findFirst === 'function'
        ? await prisma.channelAccount.findFirst({
            where: {
              id: payload.channelAccountId,
              customerId: payload.customerId,
              channelType: 'Telegram',
              status: 'connected',
            },
            select: { botTokenEncrypted: true },
          })
        : null;

    if (!account?.botTokenEncrypted) return;

    const botToken = decryptSecret(account.botTokenEncrypted, this.env);
    const hasLogTable =
      typeof (prisma as unknown as { aiActivityLog?: { create?: unknown } }).aiActivityLog
        ?.create === 'function';

    try {
      const sent = await this.telegramClient.sendMessage(botToken, payload.chatId, generated.reply);

      if (
        typeof (prisma as unknown as { message?: { create?: unknown } }).message?.create ===
        'function'
      ) {
        const now = new Date();
        const createdAiMsg = await prisma.message
          .create({
            data: {
              customerId: payload.customerId,
              conversationId: payload.conversationId,
              senderType: 'AI',
              origin: 'CRM_API',
              externalMessageId: `tg-out:${payload.channelAccountId}:${sent.messageId}`,
              messageType: 'text',
              body: generated.reply,
              providerTimestamp: now,
              status: 'sent',
            },
          })
          .catch(() => null);
        const updatedConv = await prisma.conversation
          .update({
            where: { id: payload.conversationId },
            data: {
              lastMessagePreview: generated.reply.slice(0, 255),
              lastMessageAt: now,
            },
          })
          .catch(() => null);
        if (createdAiMsg) {
          realtimeEmitter.emitToTenant(payload.customerId, 'conversation:message', createdAiMsg);
        }
        if (updatedConv) {
          realtimeEmitter.emitToTenant(payload.customerId, 'conversation:updated', updatedConv);
        }
      }

      if (hasLogTable) {
        await prisma.aiActivityLog
          .create({
            data: {
              customerId: payload.customerId,
              conversationId: payload.conversationId ?? null,
              provider: generated.provider,
              activityType: 'AutoReply',
              details: `Telegram (${generated.model}) | Tokens: ${generated.promptTokens}+${generated.completionTokens}`,
              status: 'Success',
              tokenCostUsd: generated.estimatedCostUsd.toFixed(4),
            },
          })
          .catch(() => {});
      }
    } catch (err) {
      if (hasLogTable) {
        await prisma.aiActivityLog
          .create({
            data: {
              customerId: payload.customerId,
              conversationId: payload.conversationId ?? null,
              provider: generated.provider,
              activityType: 'AutoReply',
              details: `Telegram delivery failed (${generated.model}): ${err instanceof Error ? err.message : 'Unknown error'}`,
              status: 'Failed',
              tokenCostUsd: generated.estimatedCostUsd.toFixed(4),
            },
          })
          .catch(() => {});
      }
      await this.trackAiFailure(payload.customerId, payload.conversationId);
      throw err;
    }
  }
}
