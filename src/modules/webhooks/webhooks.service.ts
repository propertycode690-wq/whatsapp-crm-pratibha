import crypto from 'node:crypto';
import type { Prisma, PrismaClient, TemplateCategory, TemplateStatus } from '@prisma/client';
import { z } from 'zod';
import { BadRequestError, ForbiddenError, NotFoundError, UnauthorizedError } from '../../common/errors/AppError';
import { MetaGraphClient } from '../../common/services/metaGraphClient';
import { decryptSecret } from '../../common/utils/crypto';
import { sanitizeProviderErrorReason } from '../../common/utils/errorSanitizer';
import { isWhatsAppUserId } from '../../common/utils/whatsappRecipient';
import { deriveTelegramWebhookSecret } from '../../common/utils/telegramWebhook';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { enqueueMetaWebhookEventJob } from '../../queues';
import { realtimeEmitter } from '../../realtime/socket';
import { upsertSharedLeadSafe } from '../leads/sharedLead.utils';
import { upsertMetaTemplatesForCustomer } from '../templates/templates.service';

export interface InboundMessageHookPayload {
  customerId: string;
  conversationId: string;
  fromPhone: string;
  bodyText: string;
  messageType: string;
  aiPaused: boolean;
  optedOut: boolean;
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

export interface MetaLeadGenHookPayload {
  pageId?: string;
  adId?: string;
  formId?: string;
  leadgenId: string;
}

export interface InstagramCommentHookPayload {
  igAccountId: string;
  commentId: string;
  mediaId?: string;
  commenterUsername?: string;
  commenterId?: string;
  text: string;
  /** Comment creation time (webhook entry.time), used for the 7-day private-reply window. */
  commentCreatedAt?: Date;
}

export interface InstagramMessageHookPayload {
  igAccountId: string;
  senderId: string;
  messageId: string;
  text?: string;
  unsupported?: boolean;
  timestamp?: Date;
}

interface MetaWhatsAppRawMessage {
  id?: string;
  /** Missing when the user has a username and hides their phone number. */
  from?: string;
  /** Business-scoped user ID. */
  from_user_id?: string;
  to?: string;
  timestamp?: string | number;
  type?: string;
  text?: { body?: string };
  image?: { id?: string; caption?: string; mime_type?: string };
  document?: { id?: string; caption?: string; filename?: string; mime_type?: string };
  audio?: { id?: string; mime_type?: string };
  video?: { id?: string; caption?: string; mime_type?: string };
  sticker?: { id?: string; mime_type?: string };
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
  reaction?: { message_id?: string; emoji?: string };
  interactive?: { type?: string; button_reply?: { title?: string }; list_reply?: { title?: string } };
  contacts?: Array<{ name?: { formatted_name?: string } }>;
  referral?: {
    source_url?: string;
    source_id?: string;
    source_type?: string;
    headline?: string;
    body?: string;
    ctwa_clid?: string;
  };
  history_context?: { status?: string; from_me?: boolean };
}

interface MetaWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    time?: number;
    messaging?: Array<{
      sender?: { id?: string };
      recipient?: { id?: string };
      timestamp?: number;
      message?: {
        mid?: string;
        text?: string;
        is_echo?: boolean;
        is_deleted?: boolean;
        is_unsupported?: boolean;
        attachments?: unknown[];
      };
    }>;
    changes?: Array<{
      field?: string;
      value?: {
        id?: string;
        text?: string;
        event?: string;
        current_limit?: string;
        display_phone_number?: string;
        from?: { id?: string; username?: string };
        media?: { id?: string };
        metadata?: { phone_number_id?: string; display_phone_number?: string };
        contacts?: Array<{
          wa_id?: string;
          user_id?: string;
          profile?: { name?: string; username?: string };
        }>;
        messages?: MetaWhatsAppRawMessage[];
        message_echoes?: MetaWhatsAppRawMessage[];
        state_sync?: Array<{
          type?: string;
          action?: string;
          contact?: {
            full_name?: string;
            first_name?: string;
            phone_number?: string;
          };
          metadata?: { timestamp?: string | number };
        }>;
        history?: Array<{
          metadata?: { phase?: number; chunk_order?: number; progress?: number };
          threads?: Array<{
            id?: string;
            messages?: MetaWhatsAppRawMessage[];
          }>;
        }>;
        statuses?: Array<{
          id?: string;
          status?: string;
          errors?: Array<{ title?: string; message?: string }>;
        }>;
        // message_template_status_update & template_category_update
        message_template_id?: string | number;
        message_template_name?: string;
        message_template_language?: string;
        reason?: string;
        other_info?: { title?: string; description?: string };
        previous_category?: string;
        new_category?: string;
        category?: string;
        leadgen_id?: string;
        form_id?: string;
        ad_id?: string;
        page_id?: string;
      };
    }>;
  }>;
}

const OPT_OUT_KEYWORDS = new Set(['STOP', 'UNSUBSCRIBE', 'OPTOUT', 'OPT OUT']);
const OPT_IN_KEYWORDS = new Set(['START', 'UNSTOP', 'SUBSCRIBE']);

const metaWebhookEnvelopeSchema = z
  .object({
    object: z.string().trim().min(1),
    entry: z
      .array(
        z
          .object({
            id: z.string().optional(),
            changes: z
              .array(
                z
                  .object({
                    field: z.string().optional(),
                    value: z.record(z.string(), z.unknown()).optional(),
                  })
                  .passthrough()
              )
              .optional(),
          })
          .passthrough()
      )
      .optional(),
  })
  .passthrough();

const ALLOWED_PREVIOUS_MESSAGE_STATUSES: Record<
  'sent' | 'delivered' | 'read' | 'failed',
  Array<'queued' | 'sent' | 'delivered' | 'read' | 'failed'>
> = {
  sent: ['queued'],
  delivered: ['queued', 'sent'],
  read: ['queued', 'sent', 'delivered'],
  failed: ['queued', 'sent'],
};

const ALLOWED_PREVIOUS_RECIPIENT_STATUSES: Record<
  'Sent' | 'Delivered' | 'Read' | 'Failed',
  Array<'Pending' | 'Sent' | 'Delivered' | 'Read' | 'Failed'>
> = {
  Sent: ['Pending'],
  Delivered: ['Pending', 'Sent'],
  Read: ['Pending', 'Sent', 'Delivered'],
  Failed: ['Pending', 'Sent'],
};

function isPrismaUniqueConstraintError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

function parseMetaTimestamp(ts?: string | number): Date | null {
  if (ts === undefined || ts === null || ts === '') return null;
  const num = typeof ts === 'number' ? ts : Number(ts);
  if (!Number.isFinite(num) || num <= 0) return null;
  const ms = num > 1e12 ? num : num * 1000;
  return new Date(ms);
}

type SupportedMessageType =
  | 'text'
  | 'template'
  | 'image'
  | 'document'
  | 'audio'
  | 'video'
  | 'sticker'
  | 'interactive'
  | 'location'
  | 'contacts'
  | 'reaction'
  | 'unsupported';

function extractWhatsAppMessageContent(msg: MetaWhatsAppRawMessage): {
  messageType: SupportedMessageType;
  bodyText: string;
  mediaUrl: string | null;
  mediaMimeType: string | null;
  metadata: Record<string, unknown> | null;
} {
  const rawType = (msg.type || 'text').toLowerCase();
  if (rawType === 'text') {
    return {
      messageType: 'text',
      bodyText: msg.text?.body || '[text]',
      mediaUrl: null,
      mediaMimeType: null,
      metadata: null,
    };
  }
  if (rawType === 'image') {
    const mediaId = msg.image?.id || null;
    return {
      messageType: 'image',
      bodyText: msg.image?.caption || '[image]',
      mediaUrl: mediaId ? `/api/v1/conversations/media/${encodeURIComponent(mediaId)}` : null,
      mediaMimeType: msg.image?.mime_type ?? null,
      metadata: mediaId ? { mediaId } : null,
    };
  }
  if (rawType === 'document') {
    const mediaId = msg.document?.id || null;
    return {
      messageType: 'document',
      bodyText: msg.document?.caption || msg.document?.filename || '[document]',
      mediaUrl: mediaId ? `/api/v1/conversations/media/${encodeURIComponent(mediaId)}` : null,
      mediaMimeType: msg.document?.mime_type ?? null,
      metadata: {
        ...(mediaId ? { mediaId } : {}),
        ...(msg.document?.filename ? { filename: msg.document.filename } : {}),
      },
    };
  }
  if (rawType === 'audio') {
    const mediaId = msg.audio?.id || null;
    return {
      messageType: 'audio',
      bodyText: '[audio]',
      mediaUrl: mediaId ? `/api/v1/conversations/media/${encodeURIComponent(mediaId)}` : null,
      mediaMimeType: msg.audio?.mime_type ?? null,
      metadata: mediaId ? { mediaId } : null,
    };
  }
  if (rawType === 'video') {
    const mediaId = msg.video?.id || null;
    return {
      messageType: 'video',
      bodyText: msg.video?.caption || '[video]',
      mediaUrl: mediaId ? `/api/v1/conversations/media/${encodeURIComponent(mediaId)}` : null,
      mediaMimeType: msg.video?.mime_type ?? null,
      metadata: mediaId ? { mediaId } : null,
    };
  }
  if (rawType === 'sticker') {
    const mediaId = msg.sticker?.id || null;
    return {
      messageType: 'sticker',
      bodyText: '[sticker]',
      mediaUrl: mediaId ? `/api/v1/conversations/media/${encodeURIComponent(mediaId)}` : null,
      mediaMimeType: msg.sticker?.mime_type ?? null,
      metadata: mediaId ? { mediaId } : null,
    };
  }
  if (rawType === 'location') {
    const label = msg.location?.name || msg.location?.address || '[location]';
    return {
      messageType: 'location',
      bodyText: label,
      mediaUrl: null,
      mediaMimeType: null,
      metadata: msg.location ? { ...msg.location } : null,
    };
  }
  if (rawType === 'reaction') {
    return {
      messageType: 'reaction',
      bodyText: msg.reaction?.emoji || '[reaction]',
      mediaUrl: null,
      mediaMimeType: null,
      metadata: msg.reaction ? { ...msg.reaction } : null,
    };
  }
  if (rawType === 'interactive') {
    const replyTitle =
      msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || '[interactive]';
    return {
      messageType: 'interactive',
      bodyText: replyTitle,
      mediaUrl: null,
      mediaMimeType: null,
      metadata: msg.interactive ? { ...msg.interactive } : null,
    };
  }
  if (rawType === 'contacts') {
    const contactName = msg.contacts?.[0]?.name?.formatted_name || '[contact]';
    return {
      messageType: 'contacts',
      bodyText: contactName,
      mediaUrl: null,
      mediaMimeType: null,
      metadata: msg.contacts ? { contacts: msg.contacts } : null,
    };
  }
  return {
    messageType: 'unsupported',
    bodyText: `[${rawType || 'message'}]`,
    mediaUrl: null,
    mediaMimeType: null,
    metadata: { rawType },
  };
}

export class WebhooksService {
  private onInboundMessage?: (payload: InboundMessageHookPayload) => Promise<void>;
  private onInboundTelegramMessage?: (payload: InboundTelegramMessageHookPayload) => Promise<void>;
  private onInboundReply?: (payload: { customerId: string; phone: string }) => Promise<void>;
  private onMetaLeadGen?: (payload: MetaLeadGenHookPayload) => Promise<void>;
  private onInstagramComment?: (payload: InstagramCommentHookPayload) => Promise<void>;
  private onInstagramMessage?: (payload: InstagramMessageHookPayload) => Promise<void>;

  private readonly metaClient: MetaGraphClient;

  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    metaClient?: MetaGraphClient
  ) {
    this.metaClient = metaClient ?? new MetaGraphClient(this.env);
  }

  setInboundMessageHandler(
    handler: (payload: InboundMessageHookPayload) => Promise<void>
  ): void {
    this.onInboundMessage = handler;
  }

  setInboundTelegramMessageHandler(
    handler: (payload: InboundTelegramMessageHookPayload) => Promise<void>
  ): void {
    this.onInboundTelegramMessage = handler;
  }

  setInboundReplyHandler(
    handler: (payload: { customerId: string; phone: string }) => Promise<void>
  ): void {
    this.onInboundReply = handler;
  }

  setMetaLeadGenHandler(handler: (payload: MetaLeadGenHookPayload) => Promise<void>): void {
    this.onMetaLeadGen = handler;
  }

  setInstagramMessageHandler(handler: (payload: InstagramMessageHookPayload) => Promise<void>): void {
    this.onInstagramMessage = handler;
  }

  setInstagramCommentHandler(
    handler: (payload: InstagramCommentHookPayload) => Promise<void>
  ): void {
    this.onInstagramComment = handler;
  }

  /**
   * The ID a WhatsApp conversation is stored under: the phone number whenever it is known, else the
   * business-scoped user ID. Keeps one conversation per person when Meta starts or stops sharing
   * the number, so chat history and STOP requests are not lost.
   */
  private async resolveWhatsAppContactId(
    prisma: PrismaClient,
    params: { customerId: string; phone: string | undefined; waUserId: string | null }
  ): Promise<string> {
    const { customerId, phone, waUserId } = params;
    if (!waUserId) return phone ?? '';

    const findByContactId = (externalContactId: string) =>
      prisma.conversation.findFirst({
        where: { customerId, channel: 'WhatsApp', externalContactId },
        select: { id: true },
      });

    const byUserId = await findByContactId(waUserId);
    if (phone) {
      if (byUserId && !(await findByContactId(phone))) {
        await prisma.conversation
          .update({ where: { id: byUserId.id }, data: { externalContactId: phone } })
          .catch((err: unknown) => {
            if (!isPrismaUniqueConstraintError(err)) throw err;
          });
      }
      return phone;
    }
    if (byUserId) return waUserId;

    const earlier = await prisma.message.findFirst({
      where: {
        customerId,
        senderType: 'Customer',
        metadata: { path: ['waUserId'], equals: waUserId },
        conversation: { channel: 'WhatsApp' },
      },
      orderBy: { createdAt: 'desc' },
      select: { conversation: { select: { externalContactId: true } } },
    });
    return earlier?.conversation.externalContactId ?? waUserId;
  }

  verifyChallenge(
    mode: string | undefined,
    verifyToken: string | undefined,
    challenge: string | undefined
  ): string {
    const expected = this.env.META_WEBHOOK_VERIFY_TOKEN;
    if (mode !== 'subscribe' || !expected || !verifyToken || !challenge) {
      throw new ForbiddenError('Webhook verification failed');
    }

    const expectedBuf = Buffer.from(expected, 'utf8');
    const providedBuf = Buffer.from(verifyToken, 'utf8');
    if (
      expectedBuf.length !== providedBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
      throw new ForbiddenError('Invalid webhook verify token');
    }

    return challenge;
  }

  verifySignature(
    rawBody: Buffer | string | undefined,
    signatureHeader: string | undefined
  ): void {
    const secret = this.env.META_APP_SECRET;
    if (!secret) {
      if (this.env.NODE_ENV === 'production') {
        throw new ForbiddenError('META_APP_SECRET is not configured');
      }
      return;
    }

    if (
      rawBody === undefined ||
      rawBody === null ||
      (typeof rawBody === 'string' && rawBody.length === 0) ||
      (Buffer.isBuffer(rawBody) && rawBody.length === 0)
    ) {
      throw new UnauthorizedError('Missing raw request body for webhook signature verification');
    }

    if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
      throw new UnauthorizedError('Missing or malformed X-Hub-Signature-256 header');
    }

    const providedHex = signatureHeader.slice(7).trim();
    const expectedHex = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');

    const expectedBuf = Buffer.from(expectedHex, 'utf8');
    const providedBuf = Buffer.from(providedHex, 'utf8');

    if (
      expectedBuf.length !== providedBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
      throw new UnauthorizedError('Invalid X-Hub-Signature-256 signature');
    }
  }

  validateWebhookEnvelope(payload: unknown): MetaWebhookPayload {
    const parsed = metaWebhookEnvelopeSchema.safeParse(payload);
    if (!parsed.success) {
      throw new BadRequestError('Invalid Meta webhook payload envelope');
    }
    return parsed.data as MetaWebhookPayload;
  }

  async ingestMetaWebhook(rawBody: Buffer | string | undefined, payload: unknown) {
    const validated = this.validateWebhookEnvelope(payload);
    const prisma = this.getPrisma();

    const hasEventModel =
      typeof (prisma as unknown as { metaWebhookEvent?: { create?: unknown } }).metaWebhookEvent
        ?.create === 'function';

    if (!hasEventModel) {
      return this.processMetaWebhook(validated);
    }

    const hashSource =
      rawBody !== undefined
        ? rawBody
        : Buffer.from(JSON.stringify(validated), 'utf8');
    const idempotencyKey = crypto.createHash('sha256').update(hashSource).digest('hex');

    const firstEntry = validated.entry?.[0];
    const firstChange = firstEntry?.changes?.[0];
    const phoneNumberId = firstChange?.value?.metadata?.phone_number_id ?? null;

    let customerId: string | null = null;
    if (phoneNumberId) {
      const channelAccount = await prisma.channelAccount.findFirst({
        where: { phoneNumberId, channelType: 'WhatsApp', status: 'connected' },
        orderBy: { updatedAt: 'desc' },
        select: { customerId: true },
      });
      customerId = channelAccount?.customerId ?? null;
    }

    let eventRecord: { id: string };
    try {
      eventRecord = await prisma.metaWebhookEvent.create({
        data: {
          idempotencyKey,
          objectType: validated.object || 'unknown',
          entryId: firstEntry?.id ?? null,
          phoneNumberId,
          customerId,
          payload: validated as unknown as Prisma.InputJsonValue,
          status: 'received',
        },
        select: { id: true },
      });
    } catch (err) {
      if (isPrismaUniqueConstraintError(err)) {
        const existing = await prisma.metaWebhookEvent.findUnique({
          where: { idempotencyKey },
          select: { id: true, status: true },
        });
        return {
          received: true,
          duplicate: true,
          eventId: existing?.id ?? null,
          queued: false,
        };
      }
      // Do NOT acknowledge 200 if persistence fails
      throw err;
    }

    const enqueueRes = await enqueueMetaWebhookEventJob({ eventId: eventRecord.id });

    if (enqueueRes.inlineFallback) {
      const result = await this.processPersistedWebhookEvent(eventRecord.id);
      return {
        ...result,
        duplicate: false,
        eventId: eventRecord.id,
        queued: false,
      };
    }

    await prisma.metaWebhookEvent
      .update({
        where: { id: eventRecord.id },
        data: { status: 'queued' },
      })
      .catch(() => {});

    return {
      received: true,
      duplicate: false,
      eventId: eventRecord.id,
      queued: true,
    };
  }

  async processPersistedWebhookEvent(eventId: string) {
    const prisma = this.getPrisma();
    const event = await prisma.metaWebhookEvent.findUnique({
      where: { id: eventId },
    });

    if (!event) {
      return {
        received: true,
        processedMessages: 0,
        processedStatuses: 0,
        processedLeadGen: 0,
        processedComments: 0,
      };
    }

    if (event.status === 'processed') {
      return {
        received: true,
        duplicate: true,
        processedMessages: 0,
        processedStatuses: 0,
        processedLeadGen: 0,
        processedComments: 0,
      };
    }

    await prisma.metaWebhookEvent.update({
      where: { id: event.id },
      data: {
        status: 'processing',
        attempts: { increment: 1 },
      },
    });

    try {
      const result = await this.processMetaWebhook(event.payload as MetaWebhookPayload);
      await prisma.metaWebhookEvent.update({
        where: { id: event.id },
        data: {
          status: 'processed',
          processedAt: new Date(),
          lastError: null,
        },
      });
      return result;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      await prisma.metaWebhookEvent
        .update({
          where: { id: event.id },
          data: {
            status: 'failed',
            lastError: errorMsg.slice(0, 1000),
          },
        })
        .catch(() => {});
      throw err;
    }
  }

  async processMetaWebhook(payload: MetaWebhookPayload) {
    const prisma = this.getPrisma();
    let processedMessages = 0;
    let processedEchoes = 0;
    let processedHistoryMessages = 0;
    let processedContactsSynced = 0;
    let processedStatuses = 0;
    let processedLeadGen = 0;
    let processedComments = 0;
    let processedInstagramMessages = 0;
    let processedTemplateUpdates = 0;
    // First retryable automation error: everything else in the payload is still processed,
    // then the error is re-thrown so the webhook event is marked failed and retried.
    let deferredError: unknown = null;

    for (const entry of payload.entry ?? []) {
      // Instagram DMs arrive as entry.messaging[] (not entry.changes[])
      if (payload.object === 'instagram' && Array.isArray(entry.messaging) && entry.id) {
        for (const ev of entry.messaging) {
          const msg = ev.message;
          const senderId = ev.sender?.id;
          // skip echoes of our own replies, deletions, reads/reactions (no message) and malformed events
          if (!msg || !msg.mid || !senderId || msg.is_echo || msg.is_deleted) continue;
          if (this.onInstagramMessage) {
            try {
              await this.onInstagramMessage({
                igAccountId: entry.id,
                senderId,
                messageId: msg.mid,
                text: msg.text,
                unsupported: Boolean(msg.is_unsupported) || (!msg.text && Boolean(msg.attachments?.length)),
                timestamp: typeof ev.timestamp === 'number' ? new Date(ev.timestamp) : undefined,
              });
            } catch (err) {
              deferredError = deferredError ?? err;
            }
          }
          processedInstagramMessages += 1;
        }
      }

      for (const change of entry.changes ?? []) {
        const value = change.value;
        if (!value) continue;

        if (change.field === 'leadgen' && value.leadgen_id) {
          if (this.onMetaLeadGen) {
            await this.onMetaLeadGen({
              leadgenId: value.leadgen_id,
              formId: value.form_id,
              adId: value.ad_id,
              pageId: value.page_id ?? entry.id,
            });
          }
          processedLeadGen += 1;
          continue;
        }

        if (payload.object === 'instagram' && change.field === 'comments' && value.id && value.text) {
          if (this.onInstagramComment && entry.id) {
            try {
              await this.onInstagramComment({
                igAccountId: entry.id,
                commentId: value.id,
                mediaId: value.media?.id,
                commenterUsername: value.from?.username || value.from?.id || 'instagram_user',
                commenterId: value.from?.id,
                text: value.text,
                commentCreatedAt: typeof entry.time === 'number' ? new Date(entry.time * 1000) : undefined,
              });
            } catch (err) {
              deferredError = deferredError ?? err;
            }
          }
          processedComments += 1;
          continue;
        }

        if (
          change.field === 'message_template_status_update' ||
          change.field === 'template_category_update'
        ) {
          const updated = await this.handleTemplateWebhookUpdate(
            prisma,
            entry.id ? String(entry.id).trim() : '',
            value,
            change.field
          );
          if (updated) {
            processedTemplateUpdates += 1;
          }
          continue;
        }

        // Account & quality updates (Coexistence disconnects, quality/tier updates)
        if (
          change.field === 'account_update' ||
          change.field === 'phone_number_quality_update'
        ) {
          const phoneNumberId = value.metadata?.phone_number_id;
          const account = await prisma.channelAccount.findFirst({
            where: {
              channelType: 'WhatsApp',
              ...(phoneNumberId
                ? { phoneNumberId }
                : entry.id
                ? { wabaId: entry.id }
                : {}),
            },
            orderBy: { updatedAt: 'desc' },
            select: { id: true, customerId: true },
          });

          if (account) {
            const eventName = String(value.event || '').toUpperCase();
            const isDisconnectEvent = [
              'PARTNER_REMOVED',
              'PARTNER_APP_UNINSTALLED',
              'ACCOUNT_DELETED',
              'DISABLED',
              'BANNED',
              'SMB_APP_UNLINKED',
            ].includes(eventName);

            if (isDisconnectEvent) {
              await prisma.channelAccount
                .update({
                  where: { id: account.id },
                  data: {
                    status: 'disconnected',
                    coexistenceStatus: 'disconnected',
                    lastErrorCode: eventName.slice(0, 64),
                    lastErrorMessage: `Meta account update: ${eventName}`.slice(0, 255),
                  },
                })
                .catch(() => {});

              if (
                typeof (prisma as unknown as { notification?: { create?: unknown } }).notification
                  ?.create === 'function'
              ) {
                await prisma.notification
                  .create({
                    data: {
                      customerId: account.customerId,
                      targetRole: 'CUSTOMER_ADMIN',
                      title: 'WhatsApp Account Disconnected',
                      message: `Your WhatsApp account was disconnected (${eventName}). Please reconnect if needed.`,
                      type: 'warning',
                    },
                  })
                  .catch(() => {});
              }

              realtimeEmitter.emitToTenant(account.customerId, 'channel:disconnected', {
                channelAccountId: account.id,
                reason: eventName,
              });
            } else if (change.field === 'phone_number_quality_update') {
              await prisma.channelAccount
                .update({
                  where: { id: account.id },
                  data: {
                    ...(eventName ? { qualityRating: eventName.slice(0, 32) } : {}),
                    ...(value.current_limit
                      ? { messagingLimit: String(value.current_limit).slice(0, 64) }
                      : {}),
                    lastSyncedAt: new Date(),
                  },
                })
                .catch(() => {});
            }
          }
          continue;
        }

        const phoneNumberId = value.metadata?.phone_number_id;
        const channelAccount = phoneNumberId
          ? await prisma.channelAccount.findFirst({
              where: { phoneNumberId, channelType: 'WhatsApp', status: 'connected' },
              orderBy: { updatedAt: 'desc' },
              select: { id: true, customerId: true, phoneOrUsername: true },
            })
          : null;

        // Coexistence: Business App-originated outbound message echoes (NEVER trigger AI or bill wallet)
        if (change.field === 'smb_message_echoes') {
          const echoes = Array.isArray(value.message_echoes)
            ? value.message_echoes
            : Array.isArray(value.messages)
            ? value.messages
            : [];
          if (channelAccount) {
            for (const echo of echoes) {
              const recipientPhone = String(echo.to || '').replace(/\D/g, '');
              if (!echo.id || !recipientPhone) continue;

              const existingMsg = await prisma.message.findUnique({
                where: { externalMessageId: echo.id },
                select: { id: true },
              });
              if (existingMsg) continue;

              const extracted = extractWhatsAppMessageContent(echo);
              const eventTime = parseMetaTimestamp(echo.timestamp) ?? new Date();

              const conversation = await prisma.conversation.upsert({
                where: {
                  customerId_channel_externalContactId: {
                    customerId: channelAccount.customerId,
                    channel: 'WhatsApp',
                    externalContactId: recipientPhone,
                  },
                },
                update: {
                  lastMessagePreview: extracted.bodyText.slice(0, 255),
                  lastMessageAt: eventTime,
                  deletedAt: null, // a new message brings a deleted chat back to the inbox
                },
                create: {
                  customerId: channelAccount.customerId,
                  channelAccountId: channelAccount.id,
                  channel: 'WhatsApp',
                  externalContactId: recipientPhone,
                  unreadCount: 0,
                  lastMessagePreview: extracted.bodyText.slice(0, 255),
                  lastMessageAt: eventTime,
                },
              });

              let createdEcho;
              try {
                createdEcho = await prisma.message.create({
                  data: {
                    customerId: channelAccount.customerId,
                    conversationId: conversation.id,
                    senderType: 'Agent',
                    origin: 'WHATSAPP_BUSINESS_APP',
                    externalMessageId: echo.id,
                    messageType: extracted.messageType,
                    body: extracted.bodyText,
                    mediaUrl: extracted.mediaUrl,
                    mediaMimeType: extracted.mediaMimeType,
                    metadata: extracted.metadata
                      ? (extracted.metadata as Prisma.InputJsonValue)
                      : undefined,
                    providerTimestamp: eventTime,
                    status: 'sent',
                  },
                });
              } catch (err) {
                if (isPrismaUniqueConstraintError(err)) {
                  continue;
                }
                throw err;
              }

              realtimeEmitter.emitToTenant(
                channelAccount.customerId,
                'conversation:message',
                createdEcho
              );
              realtimeEmitter.emitToTenant(
                channelAccount.customerId,
                'conversation:updated',
                conversation
              );
              processedEchoes += 1;
            }
          }
          continue;
        }

        // Coexistence: Business App contact state sync
        if (change.field === 'smb_app_state_sync') {
          if (
            channelAccount &&
            Array.isArray(value.state_sync) &&
            typeof (prisma as unknown as { contact?: { findFirst?: unknown; create?: unknown } })
              .contact?.findFirst === 'function'
          ) {
            for (const item of value.state_sync) {
              if (item.type !== 'contact' || !item.contact?.phone_number) continue;
              const digits = String(item.contact.phone_number).replace(/\D/g, '');
              if (!digits) continue;
              const normalizedPhone = `+${digits}`;
              const displayName =
                item.contact.full_name || item.contact.first_name || normalizedPhone;

              const existingContact = await prisma.contact.findFirst({
                where: {
                  customerId: channelAccount.customerId,
                  deletedAt: null,
                  OR: [{ phone: normalizedPhone }, { phone: digits }],
                },
                select: { id: true, name: true },
              });

              if (existingContact) {
                if (
                  displayName &&
                  displayName !== existingContact.name &&
                  typeof prisma.contact.update === 'function'
                ) {
                  await prisma.contact
                    .update({
                      where: { id: existingContact.id },
                      data: { name: displayName.slice(0, 191) },
                    })
                    .catch(() => {});
                }
              } else if (typeof prisma.contact.create === 'function') {
                await prisma.contact
                  .create({
                    data: {
                      customerId: channelAccount.customerId,
                      name: displayName.slice(0, 191),
                      phone: normalizedPhone.slice(0, 32),
                      channel: 'WhatsApp',
                      source: 'WhatsApp Business App Sync',
                      consentStatus: 'Consent_Pending',
                      customerSince: new Date(),
                    },
                  })
                  .catch(() => {});
              }
              processedContactsSynced += 1;
            }

            if (typeof prisma.channelAccount.update === 'function') {
              await prisma.channelAccount
                .update({
                  where: { id: channelAccount.id },
                  data: { contactsSyncStatus: 'synced', lastSyncedAt: new Date() },
                })
                .catch(() => {});
            }
          }
          continue;
        }

        // Coexistence: Historical chat synchronization
        if (change.field === 'history') {
          if (channelAccount && Array.isArray(value.history)) {
            const bizDigits = String(
              value.metadata?.display_phone_number || channelAccount.phoneOrUsername || ''
            ).replace(/\D/g, '');
            let maxProgress = 0;

            for (const chunk of value.history) {
              const progress = Number(chunk.metadata?.progress ?? 0);
              if (progress > maxProgress) maxProgress = progress;

              for (const thread of chunk.threads ?? []) {
                const threadPhone = String(thread.id || '').replace(/\D/g, '');
                if (!threadPhone) continue;

                for (const hMsg of thread.messages ?? []) {
                  if (!hMsg.id) continue;

                  const existingMsg = await prisma.message.findUnique({
                    where: { externalMessageId: hMsg.id },
                    select: { id: true },
                  });
                  if (existingMsg) continue;

                  const extracted = extractWhatsAppMessageContent(hMsg);
                  const eventTime = parseMetaTimestamp(hMsg.timestamp) ?? new Date();
                  const fromDigits = String(hMsg.from || '').replace(/\D/g, '');
                  const isFromBiz =
                    Boolean(hMsg.history_context?.from_me) ||
                    (Boolean(bizDigits) && fromDigits === bizDigits);

                  const existingConv =
                    typeof prisma.conversation.findFirst === 'function'
                      ? await prisma.conversation.findFirst({
                          where: {
                            customerId: channelAccount.customerId,
                            channel: 'WhatsApp',
                            externalContactId: threadPhone,
                          },
                          select: { id: true, lastMessageAt: true, deletedAt: true },
                        })
                      : null;

                  const shouldUpdateLastMessage =
                    !existingConv?.lastMessageAt || eventTime > existingConv.lastMessageAt;

                  const conversation = await prisma.conversation.upsert({
                    where: {
                      customerId_channel_externalContactId: {
                        customerId: channelAccount.customerId,
                        channel: 'WhatsApp',
                        externalContactId: threadPhone,
                      },
                    },
                    update: shouldUpdateLastMessage
                      ? {
                          lastMessagePreview: extracted.bodyText.slice(0, 255),
                          lastMessageAt: eventTime,
                          // Old history must not bring back a chat that was deleted after it
                          ...(existingConv?.deletedAt && eventTime > existingConv.deletedAt
                            ? { deletedAt: null }
                            : {}),
                        }
                      : {},
                    create: {
                      customerId: channelAccount.customerId,
                      channelAccountId: channelAccount.id,
                      channel: 'WhatsApp',
                      externalContactId: threadPhone,
                      unreadCount: 0,
                      lastMessagePreview: extracted.bodyText.slice(0, 255),
                      lastMessageAt: eventTime,
                    },
                  });

                  try {
                    await prisma.message.create({
                      data: {
                        customerId: channelAccount.customerId,
                        conversationId: conversation.id,
                        senderType: isFromBiz ? 'Agent' : 'Customer',
                        origin: 'HISTORY_SYNC',
                        externalMessageId: hMsg.id,
                        messageType: extracted.messageType,
                        body: extracted.bodyText,
                        mediaUrl: extracted.mediaUrl,
                        mediaMimeType: extracted.mediaMimeType,
                        metadata: extracted.metadata
                          ? (extracted.metadata as Prisma.InputJsonValue)
                          : undefined,
                        providerTimestamp: eventTime,
                        status: isFromBiz ? 'sent' : 'delivered',
                      },
                    });
                    processedHistoryMessages += 1;
                  } catch (err) {
                    if (isPrismaUniqueConstraintError(err)) {
                      continue;
                    }
                    throw err;
                  }
                }
              }
            }

            if (typeof prisma.channelAccount.update === 'function') {
              await prisma.channelAccount
                .update({
                  where: { id: channelAccount.id },
                  data: {
                    historySyncStatus: maxProgress >= 100 ? 'synced' : 'syncing',
                    lastSyncedAt: new Date(),
                  },
                })
                .catch(() => {});
            }
          }
          continue;
        }

        // Standard WhatsApp inbound messages & statuses
        if (channelAccount && Array.isArray(value.messages)) {
          for (const msg of value.messages) {
            const contacts = value.contacts ?? [];
            const sender =
              contacts.find(
                (c) =>
                  (msg.from && c.wa_id === msg.from) ||
                  (msg.from_user_id && c.user_id === msg.from_user_id)
              ) ?? contacts[0];
            const senderProfileName = sender?.profile?.name?.trim() || null;
            const rawUserId = (msg.from_user_id || sender?.user_id || '').trim();
            const waUserId = isWhatsAppUserId(rawUserId) ? rawUserId : null;
            if (!msg.id || (!msg.from && !waUserId)) continue;

            const existingMsg = await prisma.message.findUnique({
              where: { externalMessageId: msg.id },
              select: { id: true },
            });
            if (existingMsg) continue;

            const extracted = extractWhatsAppMessageContent(msg);
            const bodyText = extracted.bodyText;
            const normalizedUpper = bodyText.trim().toUpperCase();
            const isOptOut = OPT_OUT_KEYWORDS.has(normalizedUpper);
            const isOptIn = OPT_IN_KEYWORDS.has(normalizedUpper);
            const now = parseMetaTimestamp(msg.timestamp) ?? new Date();

            const contactId = await this.resolveWhatsAppContactId(prisma, {
              customerId: channelAccount.customerId,
              phone: msg.from,
              waUserId,
            });
            // Null while Meta has never shared the number: such a user must not be stored as a phone
            const fromPhone = isWhatsAppUserId(contactId) ? null : contactId;

            const conversation = await prisma.conversation.upsert({
              where: {
                customerId_channel_externalContactId: {
                  customerId: channelAccount.customerId,
                  channel: 'WhatsApp',
                  externalContactId: contactId,
                },
              },
              update: {
                unreadCount: { increment: 1 },
                lastInboundAt: now,
                lastMessagePreview: bodyText.slice(0, 255),
                lastMessageAt: now,
                deletedAt: null, // a new message brings a deleted chat back to the inbox
                ...(isOptOut ? { optedOut: true } : isOptIn ? { optedOut: false } : {}),
              },
              create: {
                customerId: channelAccount.customerId,
                channelAccountId: channelAccount.id,
                channel: 'WhatsApp',
                externalContactId: contactId,
                unreadCount: 1,
                lastInboundAt: now,
                lastMessagePreview: bodyText.slice(0, 255),
                lastMessageAt: now,
                optedOut: isOptOut,
              },
            });

            if (
              fromPhone &&
              (isOptOut || isOptIn) &&
              typeof (prisma as unknown as { contact?: unknown }).contact === 'object'
            ) {
              await prisma.contact
                .updateMany({
                  where: {
                    customerId: channelAccount.customerId,
                    phone: { contains: fromPhone.slice(-9) },
                    deletedAt: null,
                  },
                  data: { consentStatus: isOptOut ? 'Opted_Out' : 'Opted_In' },
                })
                .catch(() => {});
            } else if (
              fromPhone &&
              senderProfileName &&
              typeof (prisma as unknown as { contact?: { findFirst?: unknown; create?: unknown } })
                .contact?.findFirst === 'function'
            ) {
              const digits = fromPhone.replace(/\D/g, '');
              if (digits) {
                const existingContact = await prisma.contact
                  .findFirst({
                    where: {
                      customerId: channelAccount.customerId,
                      deletedAt: null,
                      OR: [{ phone: `+${digits}` }, { phone: digits }],
                    },
                    select: { id: true },
                  })
                  .catch(() => null);
                if (!existingContact && typeof prisma.contact.create === 'function') {
                  await prisma.contact
                    .create({
                      data: {
                        customerId: channelAccount.customerId,
                        name: senderProfileName.slice(0, 191),
                        phone: `+${digits}`.slice(0, 32),
                        channel: 'WhatsApp',
                        source: 'WhatsApp Inbound',
                        consentStatus: 'Opted_In',
                        customerSince: now,
                      },
                    })
                    .catch(() => {});
                }
              }
            }

            if (fromPhone && msg.referral && (msg.referral.ctwa_clid || msg.referral.source_id || msg.referral.source_url)) {
              const digits = fromPhone.replace(/\D/g, '');
              const normalizedPhone = digits ? `+${digits}` : fromPhone;
              const ctwaRawMeta: Record<string, unknown> = {
                channel: 'Click-to-WhatsApp',
                ...(msg.referral.ctwa_clid ? { ctwaClid: msg.referral.ctwa_clid } : {}),
                ...(msg.referral.source_id ? { externalAdId: msg.referral.source_id } : {}),
                ...(msg.referral.source_type ? { sourceType: msg.referral.source_type } : {}),
                ...(msg.referral.source_url ? { sourceUrl: msg.referral.source_url } : {}),
                ...(msg.referral.headline ? { headline: msg.referral.headline } : {}),
                ...(msg.referral.body ? { body: msg.referral.body } : {}),
                capturedAt: now.toISOString(),
              };

              if (typeof (prisma as unknown as { lead?: { findFirst?: unknown } }).lead?.findFirst === 'function') {
                const upsertedLead = await upsertSharedLeadSafe(
                  prisma,
                  {
                    customerId: channelAccount.customerId,
                    name: senderProfileName ? senderProfileName.slice(0, 191) : normalizedPhone,
                    phone: normalizedPhone,
                    source: 'Click-to-WhatsApp',
                    attribution: {
                      externalAdId: msg.referral.source_id ?? null,
                      platform: 'Click-to-WhatsApp',
                      inquiryMessage: msg.referral.headline || bodyText || null,
                      rawMeta: ctwaRawMeta,
                    },
                  },
                  'merge_preserve'
                ).catch(() => null);

                if (
                  upsertedLead?.lead?.id &&
                  !conversation.leadId &&
                  typeof prisma.conversation?.update === 'function'
                ) {
                  await prisma.conversation
                    .update({
                      where: { id: conversation.id },
                      data: { leadId: upsertedLead.lead.id },
                    })
                    .catch(() => {});
                }
              }
            }

            let createdMsg;
            try {
              createdMsg = await prisma.message.create({
                data: {
                  customerId: channelAccount.customerId,
                  conversationId: conversation.id,
                  senderType: 'Customer',
                  origin: 'CUSTOMER_INBOUND',
                  externalMessageId: msg.id,
                  messageType: extracted.messageType,
                  body: bodyText,
                  mediaUrl: extracted.mediaUrl,
                  mediaMimeType: extracted.mediaMimeType,
                  metadata:
                    extracted.metadata || waUserId
                      ? ({
                          ...(extracted.metadata ?? {}),
                          // Links the user ID to this conversation once the phone number is hidden
                          ...(waUserId ? { waUserId } : {}),
                          ...(waUserId && senderProfileName
                            ? { contactName: senderProfileName.slice(0, 191) }
                            : {}),
                          ...(waUserId && sender?.profile?.username
                            ? { contactUsername: sender.profile.username.slice(0, 64) }
                            : {}),
                        } as Prisma.InputJsonValue)
                      : undefined,
                  providerTimestamp: now,
                  status: 'delivered',
                },
              });
            } catch (err) {
              if (isPrismaUniqueConstraintError(err)) {
                continue;
              }
              throw err;
            }

            realtimeEmitter.emitToTenant(
              channelAccount.customerId,
              'conversation:message',
              createdMsg
            );
            realtimeEmitter.emitToTenant(
              channelAccount.customerId,
              'conversation:updated',
              conversation
            );

            if (this.onInboundReply && !isOptOut && fromPhone) {
              await this.onInboundReply({
                customerId: channelAccount.customerId,
                phone: fromPhone,
              }).catch(() => {});
            }

            if (
              this.onInboundMessage &&
              !isOptOut &&
              msg.type === 'text' &&
              Boolean(msg.text?.body)
            ) {
              this.onInboundMessage({
                customerId: channelAccount.customerId,
                conversationId: conversation.id,
                fromPhone: contactId,
                bodyText,
                messageType: msg.type,
                aiPaused: Boolean((conversation as { aiPaused?: boolean }).aiPaused),
                optedOut: Boolean((conversation as { optedOut?: boolean }).optedOut),
              }).catch(() => {});
            }

            processedMessages += 1;
          }
        }

        if (channelAccount && Array.isArray(value.statuses)) {
          for (const st of value.statuses) {
            if (!st.id || !st.status) continue;
            if (!['sent', 'delivered', 'read', 'failed'].includes(st.status)) continue;

            const nextStatus = st.status as 'sent' | 'delivered' | 'read' | 'failed';
            const allowedPrevMsgStatuses = ALLOWED_PREVIOUS_MESSAGE_STATUSES[nextStatus];

            const rawWebhookErr = st.errors?.[0] as
              | {
                  code?: number | string;
                  title?: string;
                  message?: string;
                  error_data?: { details?: string };
                }
              | undefined;
            const webhookErrorReason =
              nextStatus === 'failed' && rawWebhookErr
                ? sanitizeProviderErrorReason(
                    rawWebhookErr.error_data?.details ||
                      rawWebhookErr.message ||
                      rawWebhookErr.title,
                    {
                      code: rawWebhookErr.code,
                      fallback: 'Meta delivery failed',
                    }
                  )
                : null;

            const msgUpdate = await prisma.message.updateMany({
              where: {
                customerId: channelAccount.customerId,
                externalMessageId: st.id,
                status: { in: allowedPrevMsgStatuses },
              },
              data: {
                status: nextStatus,
                ...(webhookErrorReason ? { errorReason: webhookErrorReason } : {}),
              },
            });

            if (
              typeof (prisma as unknown as { campaignRecipient?: unknown }).campaignRecipient ===
              'object'
            ) {
              const recipientStatus =
                nextStatus === 'read'
                  ? 'Read'
                  : nextStatus === 'delivered'
                  ? 'Delivered'
                  : nextStatus === 'failed'
                  ? 'Failed'
                  : 'Sent';
              const allowedPrevRecipientStatuses =
                ALLOWED_PREVIOUS_RECIPIENT_STATUSES[recipientStatus];

              const recUpdate = await prisma.campaignRecipient
                .updateMany({
                  where: {
                    customerId: channelAccount.customerId,
                    externalMessageId: st.id,
                    status: { in: allowedPrevRecipientStatuses },
                  },
                  data: {
                    status: recipientStatus,
                    ...(nextStatus === 'delivered' ? { deliveredAt: new Date() } : {}),
                    ...(nextStatus === 'read' ? { readAt: new Date() } : {}),
                    ...(webhookErrorReason ? { errorReason: webhookErrorReason } : {}),
                  },
                })
                .catch(() => ({ count: 0 }));

              if (
                recUpdate &&
                recUpdate.count > 0 &&
                typeof prisma.campaignRecipient.findMany === 'function' &&
                typeof (prisma as unknown as { campaign?: { update?: unknown } }).campaign?.update === 'function'
              ) {
                const affected = await prisma.campaignRecipient
                  .findMany({
                    where: {
                      customerId: channelAccount.customerId,
                      externalMessageId: st.id,
                    },
                    select: { campaignId: true },
                  })
                  .catch(() => []);
                const uniqueCampaignIds = Array.from(new Set(affected.map((a) => a.campaignId)));
                for (const campId of uniqueCampaignIds) {
                  const [sent, delivered, read, failed, pending] = await Promise.all([
                    prisma.campaignRecipient.count({
                      where: { campaignId: campId, status: { in: ['Sent', 'Delivered', 'Read'] } },
                    }),
                    prisma.campaignRecipient.count({
                      where: { campaignId: campId, status: { in: ['Delivered', 'Read'] } },
                    }),
                    prisma.campaignRecipient.count({
                      where: { campaignId: campId, status: 'Read' },
                    }),
                    prisma.campaignRecipient.count({
                      where: { campaignId: campId, status: 'Failed' },
                    }),
                    prisma.campaignRecipient.count({
                      where: { campaignId: campId, status: 'Pending' },
                    }),
                  ]);
                  const outcome =
                    pending > 0
                      ? 'Processing'
                      : sent === 0 && failed > 0
                      ? 'Failed'
                      : sent > 0 && failed > 0
                      ? 'Partially Completed'
                      : sent > 0
                      ? 'Completed'
                      : undefined;
                  const nextStats = {
                    sent,
                    delivered,
                    read,
                    failed,
                    pending,
                    ...(outcome ? { outcome } : {}),
                  };
                  const updatedCampaign = await prisma.campaign
                    .update({
                      where: { id: campId },
                      data: { stats: nextStats },
                    })
                    .catch(() => null);
                  if (updatedCampaign) {
                    realtimeEmitter.emitToTenant(channelAccount.customerId, 'campaign:updated', {
                      id: campId,
                      customerId: channelAccount.customerId,
                      status: updatedCampaign.status,
                      stats: updatedCampaign.stats ?? nextStats,
                    });
                  }
                }
              }
            }

            if (msgUpdate.count > 0) {
              realtimeEmitter.emitToTenant(channelAccount.customerId, 'conversation:updated', {
                externalMessageId: st.id,
                status: nextStatus,
              });
              processedStatuses += 1;
            }
          }
        }
      }
    }

    if (deferredError) throw deferredError;

    return {
      received: true,
      processedMessages,
      processedEchoes,
      processedHistoryMessages,
      processedContactsSynced,
      processedStatuses,
      processedLeadGen,
      processedComments,
      processedInstagramMessages,
      processedTemplateUpdates,
    };
  }

  private mapTemplateStatusEvent(eventName: string): {
    status: TemplateStatus;
    shouldPauseAutomations: boolean;
  } | null {
    if (!eventName) return null;
    if (eventName === 'APPROVED' || eventName === 'REINSTATED') {
      return { status: 'Approved', shouldPauseAutomations: false };
    }
    if (
      eventName === 'REJECTED' ||
      eventName === 'DISABLED' ||
      eventName === 'PENDING_DELETION'
    ) {
      return { status: 'Rejected', shouldPauseAutomations: true };
    }
    if (eventName === 'PAUSED') {
      return { status: 'Pending', shouldPauseAutomations: true };
    }
    if (
      eventName === 'PENDING' ||
      eventName === 'IN_APPEAL' ||
      eventName === 'FLAGGED'
    ) {
      return { status: 'Pending', shouldPauseAutomations: false };
    }
    return null;
  }

  private mapTemplateCategoryValue(rawCategory: string | undefined): TemplateCategory | null {
    const normalized = String(rawCategory || '').toUpperCase().trim();
    if (normalized === 'UTILITY') return 'Utility';
    if (normalized === 'AUTHENTICATION') return 'Authentication';
    if (normalized === 'MARKETING') return 'Marketing';
    return null;
  }

  private async pauseAutomationsForTemplate(
    prisma: PrismaClient,
    customerId: string,
    templateId: string
  ): Promise<number> {
    if (
      typeof (prisma as unknown as { automation?: { updateMany?: unknown } }).automation
        ?.updateMany !== 'function'
    ) {
      return 0;
    }
    const res = await prisma.automation.updateMany({
      where: {
        customerId,
        templateId,
        status: 'Active',
        deletedAt: null,
      },
      data: {
        status: 'Paused',
      },
    });
    if (res.count > 0) {
      realtimeEmitter.emitToTenant(customerId, 'automation:updated', {
        templateId,
        status: 'Paused',
        pausedCount: res.count,
      });
    }
    return res.count;
  }

  private async notifyTemplateAdmin(
    prisma: PrismaClient,
    customerId: string,
    title: string,
    message: string,
    type: 'info' | 'warning'
  ): Promise<void> {
    if (
      typeof (prisma as unknown as { notification?: { create?: unknown } }).notification?.create !==
      'function'
    ) {
      return;
    }
    await prisma.notification
      .create({
        data: {
          customerId,
          targetRole: 'CUSTOMER_ADMIN',
          title: title.slice(0, 191),
          message: message.slice(0, 500),
          type,
        },
      })
      .catch(() => {});
  }

  private async handleTemplateWebhookUpdate(
    prisma: PrismaClient,
    wabaId: string,
    value: NonNullable<NonNullable<MetaWebhookPayload['entry']>[number]['changes']>[number]['value'],
    field: 'message_template_status_update' | 'template_category_update'
  ): Promise<boolean> {
    if (!wabaId || !value) return false;

    const metaTemplateId =
      value.message_template_id !== undefined && value.message_template_id !== null
        ? String(value.message_template_id).trim()
        : '';
    const templateName = value.message_template_name
      ? String(value.message_template_name).trim()
      : '';
    const templateLanguage = value.message_template_language
      ? String(value.message_template_language).trim()
      : '';

    if (!metaTemplateId && !templateName) return false;

    const account = await prisma.channelAccount.findFirst({
      where: {
        channelType: 'WhatsApp',
        wabaId,
      },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, customerId: true, status: true, accessTokenEncrypted: true },
    });
    if (!account) return false;

    if (
      typeof (prisma as unknown as { whatsAppTemplate?: { findFirst?: unknown } })
        .whatsAppTemplate?.findFirst !== 'function'
    ) {
      return false;
    }

    let template = metaTemplateId
      ? await prisma.whatsAppTemplate.findFirst({
          where: {
            customerId: account.customerId,
            metaTemplateId,
            deletedAt: null,
          },
          select: {
            id: true,
            name: true,
            language: true,
            category: true,
            status: true,
            metaTemplateId: true,
          },
        })
      : null;

    if (!template && templateName) {
      template = await prisma.whatsAppTemplate.findFirst({
        where: {
          customerId: account.customerId,
          name: templateName,
          ...(templateLanguage ? { language: templateLanguage } : {}),
          deletedAt: null,
        },
        select: {
          id: true,
          name: true,
          language: true,
          category: true,
          status: true,
          metaTemplateId: true,
        },
      });
    }

    if (!template) {
      if (account.status !== 'connected' || !account.accessTokenEncrypted) {
        return false;
      }
      let accessToken: string | null = null;
      try {
        accessToken = decryptSecret(account.accessTokenEncrypted, this.env);
      } catch {
        accessToken = null;
      }
      if (!accessToken) return false;

      let remoteTemplates: Awaited<ReturnType<MetaGraphClient['listWhatsAppTemplates']>>;
      try {
        remoteTemplates = await this.metaClient.listWhatsAppTemplates({
          wabaId,
          accessToken,
        });
      } catch {
        return false;
      }

      const matched = remoteTemplates.filter((remote) => {
        if (metaTemplateId && remote.id === metaTemplateId) return true;
        if (templateName && remote.name === templateName) {
          return !templateLanguage || remote.language === templateLanguage;
        }
        return false;
      });
      if (matched.length === 0) return false;

      const { createdTemplates, updatedTemplates } = await upsertMetaTemplatesForCustomer(
        prisma,
        account.customerId,
        matched
      );
      return createdTemplates + updatedTemplates > 0;
    }

    if (field === 'message_template_status_update') {
      const eventName = String(value.event || '').toUpperCase().trim();
      const mapped = this.mapTemplateStatusEvent(eventName);
      if (!mapped) return false;

      const rawReason =
        value.other_info?.description ||
        value.other_info?.title ||
        (value.reason && value.reason.toUpperCase() !== 'NONE' ? value.reason : '') ||
        '';
      const rejectionReason = mapped.shouldPauseAutomations
        ? (rawReason || `Meta template status: ${eventName}`).slice(0, 255)
        : mapped.status === 'Approved'
        ? null
        : undefined;

      await prisma.whatsAppTemplate.update({
        where: { id: template.id },
        data: {
          status: mapped.status,
          ...(metaTemplateId && !template.metaTemplateId ? { metaTemplateId } : {}),
          ...(rejectionReason !== undefined ? { rejectionReason } : {}),
        },
      });

      const pausedCount = mapped.shouldPauseAutomations
        ? await this.pauseAutomationsForTemplate(prisma, account.customerId, template.id)
        : 0;

      if (mapped.shouldPauseAutomations) {
        const pauseNote =
          pausedCount > 0 ? ` ${pausedCount} linked automation(s) were paused.` : '';
        await this.notifyTemplateAdmin(
          prisma,
          account.customerId,
          `WhatsApp Template ${eventName === 'PAUSED' ? 'Paused' : 'Rejected'}`,
          `Template "${template.name}" (${template.language}) status updated to ${eventName}.${pauseNote}`,
          'warning'
        );
      } else if (mapped.status === 'Approved') {
        await this.notifyTemplateAdmin(
          prisma,
          account.customerId,
          'WhatsApp Template Approved',
          `Template "${template.name}" (${template.language}) was approved by Meta.`,
          'info'
        );
      }

      realtimeEmitter.emitToTenant(account.customerId, 'template:status_updated', {
        templateId: template.id,
        status: mapped.status,
        metaEvent: eventName,
        pausedAutomations: pausedCount,
      });

      return true;
    }

    // field === 'template_category_update'
    const nextCategory = this.mapTemplateCategoryValue(value.new_category ?? value.category);
    if (!nextCategory) return false;

    const prevCategory =
      this.mapTemplateCategoryValue(value.previous_category) ?? template.category;
    const categoryChanged = prevCategory !== nextCategory;

    await prisma.whatsAppTemplate.update({
      where: { id: template.id },
      data: {
        category: nextCategory,
        ...(metaTemplateId && !template.metaTemplateId ? { metaTemplateId } : {}),
      },
    });

    const pausedCount = categoryChanged
      ? await this.pauseAutomationsForTemplate(prisma, account.customerId, template.id)
      : 0;

    if (categoryChanged) {
      const pauseNote =
        pausedCount > 0 ? ` ${pausedCount} linked automation(s) were paused for review.` : '';
      await this.notifyTemplateAdmin(
        prisma,
        account.customerId,
        'WhatsApp Template Recategorised',
        `Template "${template.name}" (${template.language}) category changed from ${prevCategory} to ${nextCategory}.${pauseNote}`,
        'warning'
      );
    }

    realtimeEmitter.emitToTenant(account.customerId, 'template:category_updated', {
      templateId: template.id,
      previousCategory: prevCategory,
      category: nextCategory,
      pausedAutomations: pausedCount,
    });

    return true;
  }

  verifyTelegramSecret(channelAccountId: string, providedSecret?: string): void {
    if (!z.string().uuid().safeParse(channelAccountId).success) {
      throw new BadRequestError('Invalid Telegram channelAccountId');
    }
    const expectedSecret = deriveTelegramWebhookSecret(channelAccountId, this.env);
    if (!expectedSecret || !providedSecret) {
      throw new UnauthorizedError('Missing or unconfigured Telegram webhook secret');
    }
    const expectedBuf = Buffer.from(expectedSecret, 'utf8');
    const providedBuf = Buffer.from(providedSecret.trim(), 'utf8');
    if (
      expectedBuf.length !== providedBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
      throw new UnauthorizedError('Invalid Telegram webhook secret');
    }
  }

  async ingestTelegramWebhook(channelAccountId: string, rawPayload: unknown) {
    if (!z.string().uuid().safeParse(channelAccountId).success) {
      throw new BadRequestError('Invalid Telegram channelAccountId');
    }

    const telegramChatUserSchema = z.object({
      id: z.union([z.number().int(), z.string().min(1)]),
      username: z.string().optional(),
      first_name: z.string().optional(),
      last_name: z.string().optional(),
      type: z.string().optional(),
    });

    const telegramUpdateSchema = z.object({
      update_id: z.number().int(),
      message: z
        .object({
          message_id: z.number().int().optional(),
          date: z.number().int().optional(),
          text: z.string().optional(),
          chat: telegramChatUserSchema,
          from: telegramChatUserSchema.optional(),
        })
        .optional(),
      my_chat_member: z
        .object({
          chat: telegramChatUserSchema,
          from: telegramChatUserSchema.optional(),
          date: z.number().int().optional(),
          new_chat_member: z
            .object({
              status: z.string(),
            })
            .passthrough(),
        })
        .optional(),
    });

    const parsed = telegramUpdateSchema.safeParse(rawPayload);
    if (!parsed.success) {
      throw new BadRequestError('Invalid Telegram webhook payload');
    }

    const prisma = this.getPrisma();
    const channelAccount = await prisma.channelAccount.findFirst({
      where: {
        id: channelAccountId,
        channelType: 'Telegram',
        status: 'connected',
      },
      select: {
        id: true,
        customerId: true,
        customer: {
          select: {
            id: true,
            status: true,
            deletedAt: true,
          },
        },
      },
    });

    if (!channelAccount) {
      throw new NotFoundError('Connected Telegram channel account not found');
    }

    const update = parsed.data;
    const idempotencyKey = `tg_${channelAccount.id}_${update.update_id}`;
    let eventRecordId: string | null = null;

    if (typeof (prisma as unknown as { metaWebhookEvent?: { create?: unknown } }).metaWebhookEvent?.create === 'function') {
      try {
        const eventRecord = await prisma.metaWebhookEvent.create({
          data: {
            idempotencyKey,
            objectType: 'telegram',
            entryId: channelAccount.id,
            customerId: channelAccount.customerId,
            payload: update as unknown as Prisma.InputJsonValue,
            status: 'received',
          },
          select: { id: true },
        });
        eventRecordId = eventRecord.id;
      } catch (err) {
        if (isPrismaUniqueConstraintError(err)) {
          return {
            received: true,
            duplicate: true,
            action: 'ignored' as const,
          };
        }
        throw err;
      }
    }

    const now = new Date();
    let action: 'subscribed' | 'opted_out' | 'blocked' | 'ignored' | 'message_received' = 'ignored';
    let chatId: string | null = null;

    const markSubscriberOptedOut = async (targetChatId: string, preview: string) => {
      const tgPhone = `tg:${targetChatId}`.slice(0, 32);
      await prisma.conversation.upsert({
        where: {
          customerId_channel_externalContactId: {
            customerId: channelAccount.customerId,
            channel: 'Telegram',
            externalContactId: targetChatId,
          },
        },
        update: {
          channelAccountId: channelAccount.id,
          optedOut: true,
          lastInboundAt: now,
          lastMessageAt: now,
          lastMessagePreview: preview.slice(0, 255),
        },
        create: {
          customerId: channelAccount.customerId,
          channelAccountId: channelAccount.id,
          channel: 'Telegram',
          externalContactId: targetChatId,
          optedOut: true,
          lastInboundAt: now,
          lastMessageAt: now,
          lastMessagePreview: preview.slice(0, 255),
        },
      });

      const existingContact = await prisma.contact.findFirst({
        where: {
          customerId: channelAccount.customerId,
          channel: 'Telegram',
          phone: { in: [tgPhone, targetChatId] },
          deletedAt: null,
        },
        select: { id: true },
      });
      if (existingContact) {
        await prisma.contact.update({
          where: { id: existingContact.id },
          data: { consentStatus: 'Opted_Out' },
        });
      }
    };

    try {
      if (update.my_chat_member) {
        const memberStatus = update.my_chat_member.new_chat_member.status.toLowerCase();
        chatId = String(update.my_chat_member.chat.id);
        if (memberStatus === 'kicked' || memberStatus === 'left') {
          await markSubscriberOptedOut(chatId, `Telegram member status: ${memberStatus}`);
          action = 'blocked';
        }
      } else if (update.message?.text) {
        const text = update.message.text.trim();
        chatId = String(update.message.chat.id);
        const tgPhone = `tg:${chatId}`.slice(0, 32);

        if (/^\/start(\s|$|@)/i.test(text)) {
          const customerMeta = (
            channelAccount as { customer?: { status?: string; deletedAt?: Date | null } | null }
          ).customer;
          const isWorkspaceInactive =
            customerMeta !== undefined &&
            customerMeta !== null &&
            (customerMeta.deletedAt !== null ||
              (customerMeta.status !== undefined && customerMeta.status !== 'Active'));

          const startMatch = text.match(/^\/start(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?/i);
          const startParam = startMatch?.[1]?.trim() ?? '';
          let isInvalidOptInPayload = false;
          if (/^optin_/i.test(startParam)) {
            const payloadCustomerId = startParam.slice('optin_'.length);
            const isValidUuid = z.string().uuid().safeParse(payloadCustomerId).success;
            if (!isValidUuid || payloadCustomerId !== channelAccount.customerId) {
              isInvalidOptInPayload = true;
            }
          }

          if (!isWorkspaceInactive && !isInvalidOptInPayload) {
            const userInfo = update.message.from ?? update.message.chat;
            const fullName = [userInfo.first_name, userInfo.last_name].filter(Boolean).join(' ').trim();
            const displayName = (
              fullName ||
              (userInfo.username ? `@${userInfo.username.replace(/^@/, '')}` : `Telegram User (${chatId})`)
            ).slice(0, 191);

            await prisma.conversation.upsert({
              where: {
                customerId_channel_externalContactId: {
                  customerId: channelAccount.customerId,
                  channel: 'Telegram',
                  externalContactId: chatId,
                },
              },
              update: {
                channelAccountId: channelAccount.id,
                optedOut: false,
                lastInboundAt: now,
                lastMessageAt: now,
                lastMessagePreview: text.slice(0, 255),
                deletedAt: null, // a new message brings a deleted chat back to the inbox
              },
              create: {
                customerId: channelAccount.customerId,
                channelAccountId: channelAccount.id,
                channel: 'Telegram',
                externalContactId: chatId,
                optedOut: false,
                lastInboundAt: now,
                lastMessageAt: now,
                lastMessagePreview: text.slice(0, 255),
              },
            });

            const existingContact = await prisma.contact.findFirst({
              where: {
                customerId: channelAccount.customerId,
                channel: 'Telegram',
                phone: { in: [tgPhone, chatId] },
                deletedAt: null,
              },
              select: { id: true },
            });

            if (existingContact) {
              await prisma.contact.update({
                where: { id: existingContact.id },
                data: {
                  name: displayName,
                  consentStatus: 'Opted_In',
                  lastContactedAt: now,
                },
              });
            } else {
              await prisma.contact.create({
                data: {
                  customerId: channelAccount.customerId,
                  channel: 'Telegram',
                  name: displayName,
                  phone: tgPhone,
                  source: 'Telegram',
                  consentStatus: 'Opted_In',
                  lastContactedAt: now,
                },
              });
            }
            action = 'subscribed';
          }
        } else if (/^\/stop(\s|$|@)/i.test(text)) {
          await markSubscriberOptedOut(chatId, text);
          action = 'opted_out';
        } else {
          const userInfo = update.message.from ?? update.message.chat;
          const fullName = [userInfo.first_name, userInfo.last_name].filter(Boolean).join(' ').trim();
          const displayName = (
            fullName ||
            (userInfo.username ? `@${userInfo.username.replace(/^@/, '')}` : `Telegram User (${chatId})`)
          ).slice(0, 191);

          const conversation = await prisma.conversation.upsert({
            where: {
              customerId_channel_externalContactId: {
                customerId: channelAccount.customerId,
                channel: 'Telegram',
                externalContactId: chatId,
              },
            },
            update: {
              channelAccountId: channelAccount.id,
              lastInboundAt: now,
              lastMessageAt: now,
              lastMessagePreview: text.slice(0, 255),
              unreadCount: { increment: 1 },
              deletedAt: null, // a new message brings a deleted chat back to the inbox
            },
            create: {
              customerId: channelAccount.customerId,
              channelAccountId: channelAccount.id,
              channel: 'Telegram',
              externalContactId: chatId,
              optedOut: false,
              lastInboundAt: now,
              lastMessageAt: now,
              lastMessagePreview: text.slice(0, 255),
            },
          });

          const existingContact = await prisma.contact.findFirst({
            where: {
              customerId: channelAccount.customerId,
              channel: 'Telegram',
              phone: { in: [tgPhone, chatId] },
              deletedAt: null,
            },
            select: { id: true },
          });

          if (existingContact) {
            await prisma.contact.update({
              where: { id: existingContact.id },
              data: {
                name: displayName,
                lastContactedAt: now,
              },
            });
          } else {
            await prisma.contact.create({
              data: {
                customerId: channelAccount.customerId,
                channel: 'Telegram',
                name: displayName,
                phone: tgPhone,
                source: 'Telegram',
                consentStatus: 'Consent_Pending',
                lastContactedAt: now,
              },
            });
          }

          if (
            typeof (prisma as unknown as { message?: { create?: unknown } }).message?.create === 'function'
          ) {
            const externalMessageId =
              update.message.message_id !== undefined
                ? `tg:${channelAccount.id}:${String(update.message.message_id)}`
                : undefined;
            const createdMsg = await prisma.message
              .create({
                data: {
                  customerId: channelAccount.customerId,
                  conversationId: conversation.id,
                  senderType: 'Customer',
                  origin: 'CUSTOMER_INBOUND',
                  ...(externalMessageId ? { externalMessageId } : {}),
                  messageType: 'text',
                  body: text,
                  providerTimestamp: now,
                  status: 'delivered',
                },
              })
              .catch(() => null);
            if (createdMsg) {
              realtimeEmitter.emitToTenant(
                channelAccount.customerId,
                'conversation:message',
                createdMsg
              );
            }
          }

          realtimeEmitter.emitToTenant(
            channelAccount.customerId,
            'conversation:updated',
            conversation
          );

          action = 'message_received';

          if (this.onInboundTelegramMessage && !conversation.optedOut) {
            await this.onInboundTelegramMessage({
              customerId: channelAccount.customerId,
              channelAccountId: channelAccount.id,
              conversationId: conversation.id,
              chatId,
              bodyText: text,
              aiPaused: Boolean(conversation.aiPaused),
              optedOut: Boolean(conversation.optedOut),
            }).catch(() => {});
          }
        }
      }

      if (eventRecordId) {
        await prisma.metaWebhookEvent
          .update({
            where: { id: eventRecordId },
            data: { status: 'processed', processedAt: new Date(), lastError: null },
          })
          .catch(() => {});
      }

      return {
        received: true,
        duplicate: false,
        action,
        chatId,
      };
    } catch (err) {
      if (eventRecordId) {
        await prisma.metaWebhookEvent
          .update({
            where: { id: eventRecordId },
            data: {
              status: 'failed',
              lastError: (err instanceof Error ? err.message : String(err)).slice(0, 1000),
            },
          })
          .catch(() => {});
      }
      throw err;
    }
  }
}
