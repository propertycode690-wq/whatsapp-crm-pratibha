import crypto from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { BadRequestError, ForbiddenError, UnauthorizedError } from '../../common/errors/AppError';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { enqueueMetaWebhookEventJob } from '../../queues';
import { realtimeEmitter } from '../../realtime/socket';

export interface InboundMessageHookPayload {
  customerId: string;
  conversationId: string;
  fromPhone: string;
  bodyText: string;
  messageType: string;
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
  text: string;
}

interface MetaWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: {
        id?: string;
        text?: string;
        from?: { id?: string; username?: string };
        media?: { id?: string };
        metadata?: { phone_number_id?: string };
        messages?: Array<{
          id?: string;
          from?: string;
          type?: string;
          text?: { body?: string };
        }>;
        statuses?: Array<{
          id?: string;
          status?: string;
          errors?: Array<{ title?: string; message?: string }>;
        }>;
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

export class WebhooksService {
  private onInboundMessage?: (payload: InboundMessageHookPayload) => Promise<void>;
  private onMetaLeadGen?: (payload: MetaLeadGenHookPayload) => Promise<void>;
  private onInstagramComment?: (payload: InstagramCommentHookPayload) => Promise<void>;

  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv()
  ) {}

  setInboundMessageHandler(
    handler: (payload: InboundMessageHookPayload) => Promise<void>
  ): void {
    this.onInboundMessage = handler;
  }

  setMetaLeadGenHandler(handler: (payload: MetaLeadGenHookPayload) => Promise<void>): void {
    this.onMetaLeadGen = handler;
  }

  setInstagramCommentHandler(
    handler: (payload: InstagramCommentHookPayload) => Promise<void>
  ): void {
    this.onInstagramComment = handler;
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
    let processedStatuses = 0;
    let processedLeadGen = 0;
    let processedComments = 0;

    for (const entry of payload.entry ?? []) {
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
            await this.onInstagramComment({
              igAccountId: entry.id,
              commentId: value.id,
              mediaId: value.media?.id,
              commenterUsername: value.from?.username || value.from?.id || 'instagram_user',
              text: value.text,
            }).catch(() => {});
          }
          processedComments += 1;
          continue;
        }

        const phoneNumberId = value.metadata?.phone_number_id;
        const channelAccount = phoneNumberId
          ? await prisma.channelAccount.findFirst({
              where: { phoneNumberId, channelType: 'WhatsApp', status: 'connected' },
              orderBy: { updatedAt: 'desc' },
              select: { id: true, customerId: true },
            })
          : null;

        if (channelAccount && Array.isArray(value.messages)) {
          for (const msg of value.messages) {
            if (!msg.id || !msg.from) continue;

            const existingMsg = await prisma.message.findUnique({
              where: { externalMessageId: msg.id },
              select: { id: true },
            });
            if (existingMsg) continue;

            const bodyText = msg.text?.body || `[${msg.type || 'message'}]`;
            const normalizedUpper = bodyText.trim().toUpperCase();
            const isOptOut = OPT_OUT_KEYWORDS.has(normalizedUpper);
            const isOptIn = OPT_IN_KEYWORDS.has(normalizedUpper);
            const now = new Date();

            const conversation = await prisma.conversation.upsert({
              where: {
                customerId_channel_externalContactId: {
                  customerId: channelAccount.customerId,
                  channel: 'WhatsApp',
                  externalContactId: msg.from,
                },
              },
              update: {
                unreadCount: { increment: 1 },
                lastInboundAt: now,
                lastMessagePreview: bodyText.slice(0, 255),
                lastMessageAt: now,
                ...(isOptOut ? { optedOut: true } : isOptIn ? { optedOut: false } : {}),
              },
              create: {
                customerId: channelAccount.customerId,
                channelAccountId: channelAccount.id,
                channel: 'WhatsApp',
                externalContactId: msg.from,
                unreadCount: 1,
                lastInboundAt: now,
                lastMessagePreview: bodyText.slice(0, 255),
                lastMessageAt: now,
                optedOut: isOptOut,
              },
            });

            if (
              (isOptOut || isOptIn) &&
              typeof (prisma as unknown as { contact?: unknown }).contact === 'object'
            ) {
              await prisma.contact
                .updateMany({
                  where: {
                    customerId: channelAccount.customerId,
                    phone: { contains: msg.from.slice(-9) },
                    deletedAt: null,
                  },
                  data: { consentStatus: isOptOut ? 'Opted_Out' : 'Opted_In' },
                })
                .catch(() => {});
            }

            let createdMsg;
            try {
              createdMsg = await prisma.message.create({
                data: {
                  customerId: channelAccount.customerId,
                  conversationId: conversation.id,
                  senderType: 'Customer',
                  externalMessageId: msg.id,
                  messageType: msg.type === 'image' || msg.type === 'document' ? msg.type : 'text',
                  body: bodyText,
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

            if (
              this.onInboundMessage &&
              !isOptOut &&
              msg.type === 'text' &&
              Boolean(msg.text?.body)
            ) {
              this.onInboundMessage({
                customerId: channelAccount.customerId,
                conversationId: conversation.id,
                fromPhone: msg.from,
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

            const msgUpdate = await prisma.message.updateMany({
              where: {
                customerId: channelAccount.customerId,
                externalMessageId: st.id,
                status: { in: allowedPrevMsgStatuses },
              },
              data: {
                status: nextStatus,
                ...(nextStatus === 'failed' && st.errors?.[0]?.title
                  ? { errorReason: st.errors[0].title.slice(0, 255) }
                  : {}),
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

              await prisma.campaignRecipient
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
                    ...(nextStatus === 'failed' && st.errors?.[0]?.title
                      ? { errorReason: st.errors[0].title.slice(0, 255) }
                      : {}),
                  },
                })
                .catch(() => {});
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

    return {
      received: true,
      processedMessages,
      processedStatuses,
      processedLeadGen,
      processedComments,
    };
  }
}
