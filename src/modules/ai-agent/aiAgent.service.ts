// Import internal module directly to bypass pdf-parse/index.js debug self-test when module.parent is null
// eslint-disable-next-line @typescript-eslint/no-var-requires
const pdfParse = require('pdf-parse/lib/pdf-parse') as (
  dataBuffer: Buffer
) => Promise<{ text?: string; numpages?: number }>;
import crypto from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { ACTIVE_ROLES, type ActiveRole } from '../../common/constants/roles';
import { BadRequestError, ConflictError, NotFoundError } from '../../common/errors/AppError';
import {
  fetchPublicPage,
  PageFetchError,
  UnsafeUrlError,
  type FetchPublicPageOptions,
} from '../../common/utils/safePublicFetch';
import {
  chunkText,
  extractReadableText,
  hashContent,
  normalizeSourceUrl,
  WEBSITE_MIN_TEXT_CHARS,
} from './websiteContent';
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
import {
  aggregateUsage,
  MAX_EVAL_CASES,
  MAX_EVAL_CASES_PER_RUN,
  MIN_REPRESENTATIVE_CASES,
  monthBoundsUtc,
  resolveDisclosure,
  scoreEvalCase,
  summarizeEvaluation,
  TARGET_ACCURACY,
  type EvalCase,
  type EvalCaseResult,
  type runEvaluationDtoSchema,
  type saveEvalCasesDtoSchema,
  type usageQuerySchema,
} from './aiEvaluation';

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
    // Partial settings object only: null/arrays/oversized payloads and the server-managed
    // "evaluation" key are rejected instead of being silently dropped or overwriting stored data.
    settings: z
      .record(z.string(), z.unknown())
      .refine((v) => !Object.prototype.hasOwnProperty.call(v, 'evaluation'), {
        message: 'settings.evaluation is server-managed and cannot be set here',
      })
      .refine((v) => JSON.stringify(v).length <= 20_000, { message: 'settings payload is too large (max 20 KB)' })
      .optional(),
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

export const ingestWebsiteKnowledgeDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    url: z.string().trim().min(8).max(2048),
    title: z.string().trim().min(2).max(191).optional(),
    type: knowledgeTypeEnum.default('document'),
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
            settings: this.publicSettings(config.settings),
            disclosure: resolveDisclosure(config.settings),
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
            disclosure: resolveDisclosure(null),
          },
      knowledgeItems,
      stats: {
        aiRepliesLogged,
      },
    };
  }

  /** Settings returned to clients: server-managed evaluation data is served by its own endpoint. */
  private publicSettings(settings: unknown): Record<string, unknown> | null {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
    const { evaluation: _evaluation, ...rest } = settings as Record<string, unknown>;
    return rest;
  }

  private async readSettings(customerId: string): Promise<Record<string, unknown>> {
    const prisma = this.getPrisma();
    const row = await prisma.aiAgentConfig.findUnique({ where: { customerId }, select: { settings: true } });
    const s = row?.settings;
    return s && typeof s === 'object' && !Array.isArray(s) ? { ...(s as Record<string, unknown>) } : {};
  }

  /**
   * Compare-and-swap update of AiAgentConfig.settings. The settings document is re-read and re-merged on
   * every attempt and written only if the row's updatedAt is unchanged, so concurrent writers (a settings
   * save racing an evaluation run) can never silently overwrite each other's keys. Retries a few times,
   * then raises a 409 so the client can retry. Falls back to a plain upsert if the client has no updateMany.
   */
  private async mutateSettings<T extends object>(
    customerId: string,
    merge: (current: Record<string, unknown>) => Record<string, unknown>,
    extra: { update?: Record<string, unknown>; create?: Record<string, unknown>; select?: T } = {}
  ) {
    const prisma = this.getPrisma();
    const select = (extra.select ?? { id: true, settings: true, updatedAt: true }) as never;
    const model = prisma.aiAgentConfig as unknown as {
      updateMany?: unknown;
      create?: unknown;
    };
    if (typeof model.updateMany !== 'function') {
      const merged = merge(await this.readSettings(customerId)) as Prisma.InputJsonValue;
      return prisma.aiAgentConfig.upsert({
        where: { customerId },
        update: { ...(extra.update ?? {}), settings: merged } as never,
        create: { customerId, ...(extra.create ?? {}), settings: merged } as never,
        select,
      });
    }

    for (let attempt = 0; attempt < 6; attempt += 1) {
      const row = await prisma.aiAgentConfig.findUnique({
        where: { customerId },
        select: { settings: true, updatedAt: true },
      });
      const current =
        row?.settings && typeof row.settings === 'object' && !Array.isArray(row.settings)
          ? { ...(row.settings as Record<string, unknown>) }
          : {};
      const merged = merge(current) as Prisma.InputJsonValue;

      if (!row) {
        try {
          if (typeof model.create === 'function') {
            return await prisma.aiAgentConfig.create({
              data: { customerId, ...(extra.create ?? {}), settings: merged } as never,
              select,
            });
          }
          return await prisma.aiAgentConfig.upsert({
            where: { customerId },
            update: { ...(extra.update ?? {}), settings: merged } as never,
            create: { customerId, ...(extra.create ?? {}), settings: merged } as never,
            select,
          });
        } catch (err) {
          if ((err as { code?: string }).code === 'P2002') continue; // lost the create race: re-read
          throw err;
        }
      }

      const res = await prisma.aiAgentConfig.updateMany({
        where: { customerId, updatedAt: row.updatedAt },
        data: { ...(extra.update ?? {}), settings: merged } as never,
      });
      if (res.count === 1) {
        return prisma.aiAgentConfig.findUniqueOrThrow({ where: { customerId }, select });
      }
      await new Promise((r) => setTimeout(r, 5 * (attempt + 1)));
    }
    throw new ConflictError('AI agent settings were modified concurrently. Please retry.');
  }

  /** Merge a server-managed patch into settings without touching the other keys. */
  private async patchSettings(
    customerId: string,
    patch: (current: Record<string, unknown>) => Record<string, unknown>
  ): Promise<void> {
    await this.mutateSettings(customerId, (current) => ({ ...current, ...patch(current) }));
  }

  async upsertConfig(dto: z.infer<typeof upsertAiAgentDtoSchema>, actor: AiActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);

    // settings are merged key-by-key (clients send partial settings) and server-managed
    // evaluation data can never be overwritten or dropped through this endpoint.
    const baseUpdate = {
      ...(dto.agentEnabled !== undefined ? { agentEnabled: dto.agentEnabled } : {}),
      ...(dto.automationEnabled !== undefined ? { automationEnabled: dto.automationEnabled } : {}),
      ...(dto.selectedProvider !== undefined ? { selectedProvider: dto.selectedProvider } : {}),
      ...(dto.autoFallbackEnabled !== undefined ? { autoFallbackEnabled: dto.autoFallbackEnabled } : {}),
      ...(dto.fallbackProvider !== undefined ? { fallbackProvider: dto.fallbackProvider } : {}),
      ...(dto.monthlySpendCapUsd !== undefined
        ? { monthlySpendCapUsd: dto.monthlySpendCapUsd.toFixed(4) }
        : {}),
      ...(dto.systemInstructions !== undefined ? { systemInstructions: dto.systemInstructions } : {}),
    };

    if (dto.settings !== undefined) {
      const incoming = dto.settings as Record<string, unknown>;
      const updatedCas = await this.mutateSettings(
        customerId,
        (current) => ({
          ...current,
          ...incoming,
          ...(current.evaluation !== undefined ? { evaluation: current.evaluation } : {}),
        }),
        {
          update: baseUpdate,
          create: {
            agentEnabled: dto.agentEnabled ?? false,
            automationEnabled: dto.automationEnabled ?? false,
            selectedProvider: dto.selectedProvider ?? 'chatgpt',
            autoFallbackEnabled: dto.autoFallbackEnabled ?? true,
            fallbackProvider: dto.fallbackProvider ?? null,
            monthlySpendCapUsd: (dto.monthlySpendCapUsd ?? 50).toFixed(4),
            systemInstructions: dto.systemInstructions ?? null,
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
        }
      );
      const u = updatedCas as unknown as {
        settings: unknown;
        monthlySpendCapUsd: unknown;
      } & Record<string, unknown>;
      return {
        ...u,
        settings: this.publicSettings(u.settings),
        disclosure: resolveDisclosure(u.settings),
        monthlySpendCapUsd: Number(u.monthlySpendCapUsd),
      };
    }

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
      settings: this.publicSettings(updated.settings),
      disclosure: resolveDisclosure(updated.settings),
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

  /** Overridable in tests; production uses the SSRF-safe public fetcher. */
  websitePageFetcher: (url: string, options?: FetchPublicPageOptions) => ReturnType<typeof fetchPublicPage> =
    fetchPublicPage;

  /**
   * AI-2: ingest one public, server-rendered HTML page into the tenant knowledge base.
   * Long pages are split into several AiKnowledgeItem rows (same storage/retrieval as FAQ and PDF items).
   * Re-ingesting an unchanged page is a no-op; a changed page replaces its earlier items (soft delete).
   */
  async ingestWebsiteKnowledge(
    dto: z.infer<typeof ingestWebsiteKnowledgeDtoSchema>,
    actor: AiActorContext
  ) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);

    let page: Awaited<ReturnType<typeof fetchPublicPage>>;
    try {
      page = await this.websitePageFetcher(dto.url);
    } catch (err) {
      if (err instanceof UnsafeUrlError || err instanceof PageFetchError) {
        throw new BadRequestError(err.message);
      }
      throw new BadRequestError('The website could not be read');
    }

    const extracted = extractReadableText(page.html);
    if (extracted.text.length < WEBSITE_MIN_TEXT_CHARS) {
      throw new BadRequestError(
        'No readable text was found on this page. JavaScript-rendered or login-protected websites are not supported.'
      );
    }

    const sourceUrl = normalizeSourceUrl(page.finalUrl).slice(0, 2048);
    const requestedUrl = normalizeSourceUrl(dto.url);
    const contentHash = hashContent(extracted.text);
    const { chunks, truncated } = chunkText(extracted.text);
    const pageTitle = (dto.title || extracted.title || new URL(sourceUrl).hostname).slice(0, 150);

    const existing = await prisma.aiKnowledgeItem.findMany({
      where: {
        customerId,
        deletedAt: null,
        sourceUrl: { in: Array.from(new Set([sourceUrl, requestedUrl])) },
      },
      orderBy: { createdAt: 'asc' },
    });

    const existingHash = existing
      .map((e) => (e.sourceMeta as { contentHash?: string } | null)?.contentHash)
      .find(Boolean);
    if (existing.length > 0 && existingHash === contentHash) {
      return {
        duplicate: true as const,
        refreshed: false as const,
        sourceUrl,
        title: pageTitle,
        chunkCount: existing.length,
        truncated,
        items: existing,
      };
    }

    const fetchedAt = new Date().toISOString();
    const created = [] as Awaited<ReturnType<typeof prisma.aiKnowledgeItem.create>>[];
    for (let i = 0; i < chunks.length; i += 1) {
      const suffix = chunks.length > 1 ? ` (part ${i + 1}/${chunks.length})` : '';
      created.push(
        await prisma.aiKnowledgeItem.create({
          data: {
            customerId,
            type: dto.type,
            title: `${pageTitle}${suffix}`.slice(0, 191),
            content: chunks[i]!,
            sourceUrl,
            sourceMeta: {
              kind: 'website',
              requestedUrl,
              finalUrl: page.finalUrl,
              fetchedAt,
              httpStatus: page.status,
              contentType: page.contentType,
              redirects: page.redirects,
              contentHash,
              chunkIndex: i,
              chunkCount: chunks.length,
              charCount: extracted.text.length,
              truncated: truncated || page.truncated,
            } as Prisma.InputJsonValue,
          },
        })
      );
    }

    // New items are stored first; only then are the superseded ones retired (soft delete, never destructive).
    for (const old of existing) {
      await prisma.aiKnowledgeItem.update({ where: { id: old.id }, data: { deletedAt: new Date() } });
    }

    return {
      duplicate: false as const,
      refreshed: existing.length > 0,
      sourceUrl,
      title: pageTitle,
      chunkCount: created.length,
      truncated: truncated || page.truncated,
      items: created,
    };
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

  // -------------------------------------------------------------------------
  // AI-5: evaluation dataset, scored runs and usage/cost reporting
  // -------------------------------------------------------------------------
  async getEvaluation(actor: AiActorContext, dtoCustomerId?: string) {
    const customerId = this.resolveCustomerId(dtoCustomerId, actor);
    const settings = await this.readSettings(customerId);
    const evaluation = (settings.evaluation ?? {}) as { cases?: unknown; lastRun?: unknown };
    return {
      cases: Array.isArray(evaluation.cases) ? evaluation.cases : [],
      lastRun: evaluation.lastRun ?? null,
      limits: {
        maxCases: MAX_EVAL_CASES,
        maxCasesPerRun: MAX_EVAL_CASES_PER_RUN,
        minRepresentativeCases: MIN_REPRESENTATIVE_CASES,
        targetAccuracy: TARGET_ACCURACY,
      },
    };
  }

  async saveEvaluationCases(dto: z.infer<typeof saveEvalCasesDtoSchema>, actor: AiActorContext) {
    const customerId = this.resolveCustomerId(dto.customerId, actor);
    const used = new Set<string>();
    const cases = dto.cases.map((c) => {
      let id = c.id ?? crypto.randomUUID();
      while (used.has(id)) id = crypto.randomUUID();
      used.add(id);
      return { ...c, id };
    });
    await this.patchSettings(customerId, (current) => ({
      evaluation: { ...((current.evaluation ?? {}) as Record<string, unknown>), cases },
    }));
    return { cases };
  }

  async runEvaluation(dto: z.infer<typeof runEvaluationDtoSchema>, actor: AiActorContext) {
    const customerId = this.resolveCustomerId(dto.customerId, actor);
    const settings = await this.readSettings(customerId);
    const previous = (settings.evaluation ?? {}) as { cases?: Array<EvalCase & { id?: string }> };
    const cases = dto.cases ?? (Array.isArray(previous.cases) ? previous.cases : []);
    if (cases.length === 0) {
      throw new BadRequestError('No evaluation test cases configured. Add questions with expected answers first.');
    }
    if (cases.length > MAX_EVAL_CASES_PER_RUN) {
      throw new BadRequestError(`A single evaluation run is limited to ${MAX_EVAL_CASES_PER_RUN} cases to control AI spend`);
    }

    const results: EvalCaseResult[] = [];
    let halted: string | null = null;
    for (let i = 0; i < cases.length; i += 1) {
      const testCase = cases[i]!;
      const base = { id: testCase.id ?? `case-${i + 1}`, question: testCase.question };
      const empty = { reply: null, checks: [], promptTokens: 0, completionTokens: 0, costUsd: 0, score: 0 };
      if (halted) {
        results.push({ ...base, ...empty, status: 'skipped', error: halted });
        continue;
      }
      try {
        const res = await this.generateReplyForCustomer({
          customerId,
          userMessage: testCase.question,
          ignoreEnabledFlag: true,
        });
        if (!res.generated) {
          if (res.reason === 'AI_API_KEY_NOT_CONFIGURED') {
            throw new BadRequestError('OpenAI API key is not configured in .env or workspace settings');
          }
          halted = 'AI monthly spend cap reached';
          results.push({ ...base, ...empty, status: 'skipped', error: halted });
          continue;
        }
        const scored = scoreEvalCase(testCase, res.reply, res.handoverNeeded);
        results.push({
          ...base,
          status: scored.passed ? 'passed' : 'failed',
          score: scored.score,
          reply: res.reply.slice(0, 600),
          checks: scored.checks,
          promptTokens: res.promptTokens,
          completionTokens: res.completionTokens,
          costUsd: res.estimatedCostUsd,
        });
      } catch (err) {
        if (err instanceof BadRequestError && /API key is not configured/.test(err.message)) throw err;
        results.push({
          ...base,
          ...empty,
          status: 'error',
          error: err instanceof Error ? err.message.slice(0, 200) : 'Evaluation call failed',
        });
      }
    }

    const summary = summarizeEvaluation(results);
    const run = { runId: crypto.randomUUID(), ranAt: new Date().toISOString(), summary, results };

    // Re-read inside the CAS loop so a concurrent case save / settings save is preserved.
    await this.patchSettings(customerId, (current) => ({
      evaluation: { ...((current.evaluation ?? {}) as Record<string, unknown>), lastRun: run },
    }));

    const prisma = this.getPrisma();
    if (typeof (prisma as unknown as { aiActivityLog?: unknown }).aiActivityLog === 'object') {
      // Cost of every case is already logged as a PromptTest; this audit row carries no cost to avoid double counting.
      await prisma.aiActivityLog
        .create({
          data: {
            customerId,
            conversationId: null,
            provider: 'chatgpt',
            activityType: 'EvaluationRun',
            details: `Evaluation: ${summary.passed}/${summary.completed} passed | accuracy ${summary.accuracy === null ? 'n/a' : (summary.accuracy * 100).toFixed(1) + '%'} | target ${summary.targetStatus}`,
            status: summary.errored > 0 || summary.skipped > 0 ? 'Partial' : 'Success',
            tokenCostUsd: '0.0000',
          },
        })
        .catch(() => {});
    }
    return run;
  }

  async getUsageReport(query: z.infer<typeof usageQuerySchema>, actor: AiActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(query.customerId, actor);
    const { start, end, label } = monthBoundsUtc(query.month);
    const [config, rows] = await Promise.all([
      prisma.aiAgentConfig.findUnique({ where: { customerId }, select: { monthlySpendCapUsd: true } }),
      prisma.aiActivityLog.findMany({
        where: { customerId, createdAt: { gte: start, lt: end } },
        select: { activityType: true, provider: true, details: true, status: true, tokenCostUsd: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
        take: 20000,
      }),
    ]);

    const usage = aggregateUsage(rows);
    const capUsd = Number(config?.monthlySpendCapUsd ?? 50);
    const capEnforced = capUsd > 0;
    const isCurrentMonth = label === monthBoundsUtc().label;
    return {
      month: label,
      provider: 'openai',
      currency: 'USD',
      cap: {
        capUsd,
        enforced: capEnforced,
        spentUsd: usage.costUsd,
        remainingUsd: capEnforced ? Number(Math.max(0, capUsd - usage.costUsd).toFixed(4)) : null,
        percentUsed: capEnforced ? Number(Math.min(100, (usage.costUsd / capUsd) * 100).toFixed(1)) : null,
        reached: isCurrentMonth && capEnforced && usage.costUsd >= capUsd,
        note: capEnforced
          ? 'AI replies pause for the rest of the UTC month once spend reaches the cap.'
          : 'A cap of 0 means no spend limit is enforced.',
      },
      totals: {
        requests: usage.requests,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        costUsd: usage.costUsd,
        averageCostPerRequestUsd: usage.averageCostPerRequestUsd,
      },
      byActivity: usage.byActivity,
      byModel: usage.byModel,
      byDay: usage.byDay,
      basis:
        'Token counts are the usage reported by OpenAI for each call. Cost is estimated per call at gpt-4o-mini list rates and rounded to 4 decimals; it is not an invoice.',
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

    return { ...res, disclosure: resolveDisclosure((await this.readSettings(customerId).catch(() => ({})))) };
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
