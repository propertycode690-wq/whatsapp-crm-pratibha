import type { PricingCategory, PrismaClient } from '@prisma/client';
import {
  MetaGraphClient,
  MetaGraphError,
  normalizeWhatsAppRecipient,
} from '../../common/services/metaGraphClient';
import { decryptSecret } from '../../common/utils/crypto';
import { sanitizeProviderErrorReason } from '../../common/utils/errorSanitizer';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { realtimeEmitter } from '../../realtime/socket';
import { QuotaService, quotaExhaustedMessage } from '../quota/quota.service';
import { WalletService } from '../wallet/wallet.service';

export interface ResolvedWhatsAppCredentials {
  channelAccountId: string;
  phoneNumberId: string;
  wabaId: string | null;
  accessToken: string;
}

export interface SendDirectWhatsAppParams {
  customerId: string;
  phone: string;
  contactName?: string;
  leadId?: string | null;
  type: 'text' | 'template';
  body: string;
  templateName?: string;
  templateLanguage?: string;
  templateComponents?: unknown[];
  pricingCategory?: PricingCategory;
  campaignId?: string | null;
  note?: string;
}

export interface SendDirectWhatsAppResult {
  ok: boolean;
  messageId: string;
  externalMessageId?: string;
  errorReason?: string;
  /** Machine-readable failure class so callers (campaigns) can pause instead of failing. */
  errorCode?: 'QUOTA_EXHAUSTED' | 'INSUFFICIENT_BALANCE' | 'SPEND_CAP_EXCEEDED';
  walletDeducted?: number;
}

export interface DispatchQueuedOptions {
  isFinalAttempt?: boolean;
}

const RETRYABLE_META_ERROR_CODES = new Set([1, 2, 4, 17, 613, 130429, 131048, 131056]);

export function isRetryableMetaError(err: unknown): boolean {
  if (err instanceof MetaGraphError) {
    if (err.statusCode === 429 || err.statusCode >= 500) {
      return true;
    }
    if (err.metaCode !== undefined && RETRYABLE_META_ERROR_CODES.has(err.metaCode)) {
      return true;
    }
    return false;
  }
  // Network errors, DNS failures, timeouts, AbortError, etc. are retryable
  return true;
}

export interface DispatchDirectOptions {
  maxAttempts?: number;
  baseRetryDelayMs?: number;
}

export class WhatsAppDispatchService {
  private readonly directMaxAttempts: number;
  private readonly directBaseRetryDelayMs: number;

  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly metaClient: MetaGraphClient = new MetaGraphClient(env),
    private readonly walletService: WalletService = new WalletService(getPrisma, env),
    directOptions: DispatchDirectOptions = {},
    private readonly quotaService: QuotaService = new QuotaService(getPrisma)
  ) {
    this.directMaxAttempts = Math.max(1, directOptions.maxAttempts ?? 3);
    this.directBaseRetryDelayMs = Math.max(1, directOptions.baseRetryDelayMs ?? (env.NODE_ENV === 'test' ? 5 : 1000));
  }

  async resolveWorkspaceCredentials(
    customerId: string
  ): Promise<ResolvedWhatsAppCredentials | null> {
    const prisma = this.getPrisma();
    const account = await prisma.channelAccount.findFirst({
      where: {
        customerId,
        channelType: 'WhatsApp',
        status: 'connected',
      },
      orderBy: { updatedAt: 'desc' },
    });

    if (account && account.accessTokenEncrypted && account.phoneNumberId) {
      try {
        const accessToken = decryptSecret(account.accessTokenEncrypted, this.env);
        if (accessToken) {
          return {
            channelAccountId: account.id,
            phoneNumberId: account.phoneNumberId,
            wabaId: account.wabaId ?? null,
            accessToken,
          };
        }
      } catch {
        return null;
      }
    }

    return null;
  }

  private async handleMetaTokenRevoked(
    customerId: string,
    channelAccountId: string
  ): Promise<void> {
    const prisma = this.getPrisma();
    await prisma.channelAccount
      .update({
        where: { id: channelAccountId },
        data: { status: 'disconnected' },
      })
      .catch(() => {});
    if (
      typeof (prisma as unknown as { notification?: { create?: unknown } }).notification?.create ===
      'function'
    ) {
      await prisma.notification
        .create({
          data: {
            customerId,
            targetRole: 'CUSTOMER_ADMIN',
            title: 'WhatsApp Reconnection Required',
            message:
              'Your Meta WhatsApp access token expired or was revoked (Error 190). Please reconnect.',
            type: 'warning',
          },
        })
        .catch(() => {});
    }
    realtimeEmitter.emitToTenant(customerId, 'channel:disconnected', {
      channelAccountId,
      reason: 'META_TOKEN_EXPIRED',
    });
  }

  async dispatchQueuedMessage(
    messageId: string,
    options: DispatchQueuedOptions = {}
  ): Promise<void> {
    const prisma = this.getPrisma();
    const msg = await prisma.message.findUnique({
      where: { id: messageId },
      include: {
        conversation: true,
      },
    });

    if (!msg || msg.isInternalNote || !msg.conversation) return;
    if (msg.conversation.channel !== 'WhatsApp') return;
    if (msg.status !== 'queued') return;

    const failMessage = async (reason: string) => {
      const updated = await prisma.message.update({
        where: { id: msg.id },
        data: { status: 'failed', errorReason: sanitizeProviderErrorReason(reason) },
      });
      realtimeEmitter.emitToTenant(msg.customerId, 'conversation:message', updated);
    };

    if (msg.conversation.optedOut) {
      await failMessage('Contact has opted out (STOP)');
      return;
    }

    const creds = await this.resolveWorkspaceCredentials(msg.customerId);
    if (!creds) {
      await failMessage('WhatsApp Cloud API credentials not configured for workspace');
      return;
    }

    // Monthly quota admission (idempotent per message, so BullMQ retries never double-count).
    const admission = await this.quotaService.reserve(msg.customerId, msg.id);
    if (!admission.ok) {
      await failMessage(
        admission.reason === 'QUOTA_EXHAUSTED'
          ? quotaExhaustedMessage(admission.usage)
          : 'Workspace not found'
      );
      return;
    }

    const pricingCategory: PricingCategory =
      msg.messageType === 'template' ? 'Utility' : 'Service';
    const chargeKey = `wa_msg_${msg.id}`;

    const deduction = await this.walletService.deductForMessage({
      customerId: msg.customerId,
      category: pricingCategory,
      quantity: 1,
      idempotencyKey: chargeKey,
      note: `Outbound WhatsApp message (${msg.id})`,
    });

    if (!deduction.ok) {
      await this.quotaService.release(msg.id);
      await failMessage(
        deduction.reason === 'INSUFFICIENT_BALANCE'
          ? 'Insufficient wallet balance'
          : 'Monthly spend cap exceeded'
      );
      return;
    }

    try {
      const msgType =
        msg.messageType === 'image' || msg.messageType === 'document'
          ? msg.messageType
          : 'text';

      const sent = await this.metaClient.sendWhatsAppMessage({
        phoneNumberId: creds.phoneNumberId,
        messagingAccountId: creds.wabaId,
        accessToken: creds.accessToken,
        to: msg.conversation.externalContactId,
        type: msgType,
        body: msg.body,
        mediaUrl: msg.mediaUrl,
      });

      const updated = await prisma.message.update({
        where: { id: msg.id },
        data: {
          status: 'sent',
          externalMessageId: sent.externalMessageId,
          errorReason: null,
        },
      });
      await this.quotaService.consume(msg.id);
      realtimeEmitter.emitToTenant(msg.customerId, 'conversation:message', updated);
    } catch (err) {
      if (err instanceof MetaGraphError && (err.metaCode === 190 || err.statusCode === 401)) {
        await this.handleMetaTokenRevoked(msg.customerId, creds.channelAccountId);
      }

      const reason =
        err instanceof MetaGraphError
          ? err.message
          : err instanceof Error
          ? err.message
          : 'Failed to send WhatsApp message';

      if (isRetryableMetaError(err) && !options.isFinalAttempt) {
        // Keep status as 'queued' and rethrow so BullMQ retries with backoff without double-charging
        throw err;
      }

      // Permanent failure or final retry exhausted: give the quota slot back and refund wallet
      await this.quotaService.release(msg.id);
      if (
        deduction.deducted > 0 &&
        typeof this.walletService.refundMessageDeduction === 'function'
      ) {
        await this.walletService
          .refundMessageDeduction({
            customerId: msg.customerId,
            idempotencyKey: chargeKey,
            amount: deduction.deducted,
            category: pricingCategory,
            note: `Refund for failed outbound WhatsApp message (${msg.id})`,
          })
          .catch(() => {});
      }

      await failMessage(reason);
    }
  }

  async sendDirectMessage(params: SendDirectWhatsAppParams): Promise<SendDirectWhatsAppResult> {
    const prisma = this.getPrisma();
    const normalizedPhone = normalizeWhatsAppRecipient(params.phone);
    if (!normalizedPhone) {
      return {
        ok: false,
        messageId: '',
        errorReason: 'Invalid recipient phone number',
      };
    }

    let channelAccount = await prisma.channelAccount.findFirst({
      where: { customerId: params.customerId, channelType: 'WhatsApp' },
      orderBy: { updatedAt: 'desc' },
    });

    if (!channelAccount) {
      channelAccount = await prisma.channelAccount.create({
        data: {
          customerId: params.customerId,
          channelType: 'WhatsApp',
          status: 'disconnected',
          businessName: 'WhatsApp Business',
          phoneOrUsername: 'pending',
        },
      });
    }

    const now = new Date();
    const conversation = await prisma.conversation.upsert({
      where: {
        customerId_channel_externalContactId: {
          customerId: params.customerId,
          channel: 'WhatsApp',
          externalContactId: normalizedPhone,
        },
      },
      update: {
        lastMessagePreview: params.body.slice(0, 255),
        lastMessageAt: now,
        deletedAt: null, // a new message brings a deleted chat back to the inbox
      },
      create: {
        customerId: params.customerId,
        channelAccountId: channelAccount.id,
        leadId: params.leadId ?? null,
        channel: 'WhatsApp',
        externalContactId: normalizedPhone,
        lastMessagePreview: params.body.slice(0, 255),
        lastMessageAt: now,
      },
    });

    const msgRecord = await prisma.message.create({
      data: {
        customerId: params.customerId,
        conversationId: conversation.id,
        senderType: 'Agent',
        origin: 'CRM_API',
        messageType: params.type === 'template' ? 'template' : 'text',
        body: params.body,
        providerTimestamp: now,
        status: 'queued',
      },
    });

    if (conversation.optedOut) {
      await prisma.message.update({
        where: { id: msgRecord.id },
        data: { status: 'failed', errorReason: 'Contact has opted out (STOP)' },
      });
      return {
        ok: false,
        messageId: msgRecord.id,
        errorReason: 'Contact has opted out (STOP)',
      };
    }

    const creds = await this.resolveWorkspaceCredentials(params.customerId);
    if (!creds) {
      const reason = 'WhatsApp Cloud API credentials not configured for workspace';
      await prisma.message.update({
        where: { id: msgRecord.id },
        data: { status: 'failed', errorReason: reason },
      });
      return { ok: false, messageId: msgRecord.id, errorReason: reason };
    }

    const admission = await this.quotaService.reserve(params.customerId, msgRecord.id);
    if (!admission.ok) {
      const reason =
        admission.reason === 'QUOTA_EXHAUSTED'
          ? quotaExhaustedMessage(admission.usage)
          : 'Workspace not found';
      await prisma.message.update({
        where: { id: msgRecord.id },
        data: { status: 'failed', errorReason: reason },
      });
      return {
        ok: false,
        messageId: msgRecord.id,
        errorReason: reason,
        ...(admission.reason === 'QUOTA_EXHAUSTED' ? { errorCode: 'QUOTA_EXHAUSTED' as const } : {}),
      };
    }

    const category: PricingCategory =
      params.pricingCategory ?? (params.type === 'template' ? 'Marketing' : 'Service');
    const chargeKey = `wa_msg_${msgRecord.id}`;

    const deduction = await this.walletService.deductForMessage({
      customerId: params.customerId,
      category,
      quantity: 1,
      campaignId: params.campaignId ?? null,
      idempotencyKey: chargeKey,
      note: params.note ?? `WhatsApp ${params.type} message to ${normalizedPhone}`,
    });

    if (!deduction.ok) {
      const reason =
        deduction.reason === 'INSUFFICIENT_BALANCE'
          ? 'Insufficient wallet balance'
          : 'Monthly spend cap exceeded';
      await this.quotaService.release(msgRecord.id);
      await prisma.message.update({
        where: { id: msgRecord.id },
        data: { status: 'failed', errorReason: reason },
      });
      return {
        ok: false,
        messageId: msgRecord.id,
        errorReason: reason,
        errorCode:
          deduction.reason === 'INSUFFICIENT_BALANCE' ? 'INSUFFICIENT_BALANCE' : 'SPEND_CAP_EXCEEDED',
      };
    }

    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= this.directMaxAttempts; attempt += 1) {
      try {
        const sent = await this.metaClient.sendWhatsAppMessage({
          phoneNumberId: creds.phoneNumberId,
          messagingAccountId: creds.wabaId,
          accessToken: creds.accessToken,
          to: normalizedPhone,
          type: params.type,
          body: params.body,
          templateName: params.templateName,
          templateLanguage: params.templateLanguage,
          templateComponents: params.templateComponents,
        });

        const updated = await prisma.message.update({
          where: { id: msgRecord.id },
          data: {
            status: 'sent',
            externalMessageId: sent.externalMessageId,
            errorReason: null,
          },
        });
        await this.quotaService.consume(msgRecord.id);
        realtimeEmitter.emitToTenant(params.customerId, 'conversation:message', updated);

        return {
          ok: true,
          messageId: msgRecord.id,
          externalMessageId: sent.externalMessageId,
          walletDeducted: deduction.deducted,
        };
      } catch (err) {
        lastErr = err;
        if (err instanceof MetaGraphError && (err.metaCode === 190 || err.statusCode === 401)) {
          await this.handleMetaTokenRevoked(params.customerId, creds.channelAccountId);
          break;
        }
        if (attempt < this.directMaxAttempts && isRetryableMetaError(err)) {
          const retryAfterMs =
            err instanceof MetaGraphError && err.retryAfterSec
              ? Math.min(err.retryAfterSec * 1000, this.env.NODE_ENV === 'test' ? 50 : 30_000)
              : 0;
          const backoffMs = Math.min(this.directBaseRetryDelayMs * 2 ** (attempt - 1), 30_000);
          await new Promise((resolve) => setTimeout(resolve, Math.max(retryAfterMs, backoffMs)));
          continue;
        }
        break;
      }
    }

    await this.quotaService.release(msgRecord.id);
    if (
      deduction.deducted > 0 &&
      typeof this.walletService.refundMessageDeduction === 'function'
    ) {
      await this.walletService
        .refundMessageDeduction({
          customerId: params.customerId,
          idempotencyKey: chargeKey,
          amount: deduction.deducted,
          category,
          campaignId: params.campaignId ?? null,
          note: `Refund for failed WhatsApp ${params.type} message (${msgRecord.id})`,
        })
        .catch(() => {});
    }

    const reason = sanitizeProviderErrorReason(
      lastErr,
      lastErr instanceof MetaGraphError
        ? {
            code: lastErr.metaCode ?? lastErr.statusCode,
            fallback: 'Meta Graph API send failed',
          }
        : { fallback: 'Meta Graph API send failed' }
    );
    const failed = await prisma.message.update({
      where: { id: msgRecord.id },
      data: { status: 'failed', errorReason: reason },
    });
    realtimeEmitter.emitToTenant(params.customerId, 'conversation:message', failed);
    return {
      ok: false,
      messageId: msgRecord.id,
      errorReason: reason,
      walletDeducted: 0,
    };
  }
}

