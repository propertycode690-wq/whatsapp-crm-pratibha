import type { PrismaClient } from '@prisma/client';
import {
  TelegramBotClient,
  TelegramBotError,
} from '../../common/services/telegramBotClient';
import { decryptSecret } from '../../common/utils/crypto';
import { sanitizeProviderErrorReason } from '../../common/utils/errorSanitizer';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createLogger } from '../../config/logger';
import { getRedisClient } from '../../config/redis';
import { realtimeEmitter } from '../../realtime/socket';

export interface TelegramRateLimitRedis {
  status?: string;
  connect?: () => Promise<unknown>;
  incr: (key: string) => Promise<number>;
  pexpire: (key: string, ms: number) => Promise<number>;
  pttl: (key: string) => Promise<number>;
  set: (
    key: string,
    value: string,
    pxFlag: 'PX',
    ms: number,
    nxFlag?: 'NX'
  ) => Promise<'OK' | null | unknown>;
}

export class TelegramRateLimiterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelegramRateLimiterError';
  }
}

/** The per-group window is exhausted (distinct from a Redis/infrastructure failure). */
export class TelegramGroupRateLimitError extends TelegramRateLimiterError {
  constructor(message: string) {
    super(message);
    this.name = 'TelegramGroupRateLimitError';
  }
}

export interface TelegramDispatchOptions {
  claimLeaseMs?: number;
  maxAttempts?: number;
  baseRetryDelayMs?: number;
  globalRatePerSec?: number;
  perChatIntervalMs?: number;
  perGroupRatePerMin?: number;
  perGroupWindowMs?: number;
  perGroupMaxWaitMs?: number;
  redisClient?: TelegramRateLimitRedis | null;
}

function normalizeTelegramChatId(raw: string): string {
  return raw.replace(/^tg:/i, '').trim();
}

export function isTelegramGroupChat(chatId: string): boolean {
  return normalizeTelegramChatId(chatId).startsWith('-');
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TelegramDispatchService {
  private readonly claimLeaseMs: number;
  private readonly maxAttempts: number;
  private readonly baseRetryDelayMs: number;
  private readonly globalRatePerSec: number;
  private readonly perChatIntervalMs: number;
  private readonly perGroupRatePerMin: number;
  private readonly perGroupWindowMs: number;
  private readonly perGroupMaxWaitMs: number;
  private readonly injectedRedis?: TelegramRateLimitRedis | null;
  private readonly logger: ReturnType<typeof createLogger>;

  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly telegramClient: TelegramBotClient = new TelegramBotClient(),
    options: TelegramDispatchOptions = {}
  ) {
    this.logger = createLogger(env);
    this.claimLeaseMs = Math.max(1000, options.claimLeaseMs ?? 5 * 60 * 1000);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.baseRetryDelayMs = Math.max(
      1,
      options.baseRetryDelayMs ?? (env.NODE_ENV === 'test' ? 5 : 1000)
    );
    this.globalRatePerSec = Math.min(30, Math.max(1, options.globalRatePerSec ?? 25));
    this.perChatIntervalMs = Math.max(
      0,
      options.perChatIntervalMs ?? (env.NODE_ENV === 'test' ? 5 : 1000)
    );
    this.perGroupRatePerMin = Math.min(20, Math.max(1, options.perGroupRatePerMin ?? 20));
    this.perGroupWindowMs = Math.max(10, options.perGroupWindowMs ?? 60_000);
    this.perGroupMaxWaitMs = Math.max(
      0,
      options.perGroupMaxWaitMs ?? (env.NODE_ENV === 'test' ? 50 : 5000)
    );
    this.injectedRedis = options.redisClient;
  }

  private async resolveRedisClient(): Promise<TelegramRateLimitRedis> {
    const client =
      this.injectedRedis !== undefined
        ? this.injectedRedis
        : (getRedisClient(this.env) as TelegramRateLimitRedis | null);

    if (!client) {
      throw new TelegramRateLimiterError(
        'Distributed Telegram rate limiter requires Redis (REDIS_URL not configured)'
      );
    }

    if (client.status === 'wait' && typeof client.connect === 'function') {
      try {
        await client.connect();
      } catch (err) {
        throw new TelegramRateLimiterError(
          `Distributed Telegram rate limiter Redis connection failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    return client;
  }

  private async acquireDistributedRateLimitSlot(
    redis: TelegramRateLimitRedis,
    channelAccountId: string,
    chatId: string,
    opts: { groupOnly?: boolean; groupMaxWaitMs?: number } = {}
  ): Promise<void> {
    const groupOnly = opts.groupOnly === true;
    const groupMaxWaitMs = opts.groupMaxWaitMs ?? this.perGroupMaxWaitMs;
    const cooldownKey = `tg:rl:cooldown:${channelAccountId}`;
    const chatKey = `tg:rl:chat:${channelAccountId}:${chatId}`;
    const globalKey = `tg:rl:global:${channelAccountId}`;
    const maxSlotAttempts = 30;

    try {
      // 1. Respect shared 429 retry_after cooldown across all workers
      for (let i = 0; !groupOnly && i < maxSlotAttempts; i += 1) {
        const cooldownTtl = await redis.pttl(cooldownKey);
        if (cooldownTtl <= 0) break;
        await sleep(Math.min(cooldownTtl, this.env.NODE_ENV === 'test' ? 50 : 5000));
      }

      // 2. Distributed per-chat rate limit (~1000 ms between sends to same chat)
      if (!groupOnly && this.perChatIntervalMs > 0) {
        let chatAcquired = false;
        for (let i = 0; i < maxSlotAttempts; i += 1) {
          const res = await redis.set(chatKey, '1', 'PX', this.perChatIntervalMs, 'NX');
          if (res === 'OK') {
            chatAcquired = true;
            break;
          }
          const ttl = await redis.pttl(chatKey);
          const waitMs = ttl > 0 ? ttl : this.perChatIntervalMs;
          await sleep(Math.max(1, Math.min(waitMs, 5000)));
        }
        if (!chatAcquired) {
          throw new TelegramRateLimiterError(
            `Per-chat rate limit wait exceeded for chat ${chatId}`
          );
        }
      }

      // 2b. Distributed per-group rate limit (max 20 messages/minute per Telegram group)
      if (isTelegramGroupChat(chatId)) {
        const groupKey = `tg:rl:group:${channelAccountId}:${normalizeTelegramChatId(chatId)}`;
        let groupAcquired = false;
        for (let i = 0; i < maxSlotAttempts; i += 1) {
          const groupCount = await redis.incr(groupKey);
          if (groupCount === 1) {
            await redis.pexpire(groupKey, this.perGroupWindowMs);
          }
          if (groupCount <= this.perGroupRatePerMin) {
            groupAcquired = true;
            break;
          }
          let ttl = await redis.pttl(groupKey);
          if (ttl < 0) {
            await redis.pexpire(groupKey, this.perGroupWindowMs);
            ttl = this.perGroupWindowMs;
          }
          if (ttl > groupMaxWaitMs) {
            throw new TelegramGroupRateLimitError(
              `Per-group rate limit exceeded (${this.perGroupRatePerMin}/min) for group ${chatId}`
            );
          }
          await sleep(Math.max(1, ttl));
        }
        if (!groupAcquired) {
          throw new TelegramGroupRateLimitError(
            `Per-group rate limit wait exceeded for group ${chatId}`
          );
        }
      }

      if (groupOnly) return;

      // 3. Distributed global bot rate limit (default 25 msg/sec, max 30 msg/sec)
      let globalAcquired = false;
      for (let i = 0; i < maxSlotAttempts; i += 1) {
        const count = await redis.incr(globalKey);
        if (count === 1) {
          await redis.pexpire(globalKey, 1000);
        }
        if (count <= this.globalRatePerSec) {
          globalAcquired = true;
          break;
        }
        let ttl = await redis.pttl(globalKey);
        if (ttl < 0) {
          await redis.pexpire(globalKey, 1000);
          ttl = 1000;
        }
        await sleep(Math.max(1, Math.min(ttl, 2000)));
      }
      if (!globalAcquired) {
        throw new TelegramRateLimiterError(
          `Global Telegram rate limit wait exceeded for channel ${channelAccountId}`
        );
      }
    } catch (err) {
      if (err instanceof TelegramRateLimiterError) throw err;
      throw new TelegramRateLimiterError(
        `Distributed Telegram rate limiter Redis error: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  private async recalculateStats(prisma: PrismaClient, campaignId: string): Promise<void> {
    const [totalSent, totalFailed, remainingPending] = await Promise.all([
      prisma.campaignRecipient.count({
        where: { campaignId, status: 'Sent' },
      }),
      prisma.campaignRecipient.count({
        where: { campaignId, status: 'Failed' },
      }),
      prisma.campaignRecipient.count({
        where: { campaignId, status: 'Pending' },
      }),
    ]);

    const currentCampaign = await prisma.campaign.findUnique({
      where: { id: campaignId },
      select: { status: true },
    });

    const isCompleted = currentCampaign?.status === 'Running' && remainingPending === 0;
    const updatedCampaign = await prisma.campaign.update({
      where: { id: campaignId },
      data: {
        ...(isCompleted ? { status: 'Completed', completedAt: new Date() } : {}),
        stats: {
          sent: totalSent,
          delivered: 0,
          read: 0,
          failed: totalFailed,
        },
      },
    });
    if (updatedCampaign?.customerId) {
      realtimeEmitter.emitToTenant(updatedCampaign.customerId, 'campaign:updated', {
        id: updatedCampaign.id,
        customerId: updatedCampaign.customerId,
        status: updatedCampaign.status,
        stats: updatedCampaign.stats,
        completedAt: updatedCampaign.completedAt ?? null,
      });
    }
  }

  private async markSubscriberBlocked(
    prisma: PrismaClient,
    customerId: string,
    chatId: string,
    reason: string
  ): Promise<void> {
    const tgPhone = `tg:${chatId}`.slice(0, 32);
    const convModel = (prisma as unknown as {
      conversation?: {
        updateMany?: (args: unknown) => Promise<unknown>;
      };
    }).conversation;
    if (typeof convModel?.updateMany === 'function') {
      await convModel
        .updateMany({
          where: {
            customerId,
            channel: 'Telegram',
            externalContactId: chatId,
          },
          data: {
            optedOut: true,
            lastMessagePreview: reason.slice(0, 255),
          },
        })
        .catch(() => {});
    }

    const contactModel = (prisma as unknown as {
      contact?: {
        updateMany?: (args: unknown) => Promise<unknown>;
      };
    }).contact;
    if (typeof contactModel?.updateMany === 'function') {
      await contactModel
        .updateMany({
          where: {
            customerId,
            channel: 'Telegram',
            phone: { in: [tgPhone, chatId] },
            deletedAt: null,
          },
          data: { consentStatus: 'Opted_Out' },
        })
        .catch(() => {});
    }
  }

  private isRetryableTelegramError(err: unknown): boolean {
    if (err instanceof TelegramBotError) {
      if (err.statusCode === 429 || err.telegramErrorCode === 429) return true;
      if (err.statusCode >= 500) return true;
      return false;
    }
    return true;
  }

  async processTelegramCampaign(campaignId: string): Promise<void> {
    const prisma = this.getPrisma();
    const campaign = await prisma.campaign.findFirst({
      where: { id: campaignId, deletedAt: null },
    });

    if (!campaign || campaign.channel !== 'Telegram') return;

    if (campaign.status === 'Scheduled') {
      const now = new Date();
      if (!campaign.scheduledFor || new Date(campaign.scheduledFor) > now) {
        return;
      }
      if (typeof prisma.campaign.updateMany === 'function') {
        const transitioned = await prisma.campaign.updateMany({
          where: {
            id: campaign.id,
            status: 'Scheduled',
            scheduledFor: { lte: now },
          },
          data: { status: 'Running' },
        });
        if (transitioned.count === 0) return;
      } else {
        await prisma.campaign.update({
          where: { id: campaign.id },
          data: { status: 'Running' },
        });
      }
      campaign.status = 'Running';
    }

    if (campaign.status !== 'Running') return;

    const messageText = campaign.description?.trim() ?? '';
    if (!messageText || messageText.length > 4096) {
      await prisma.campaignRecipient.updateMany({
        where: { campaignId: campaign.id, status: 'Pending' },
        data: {
          status: 'Failed',
          errorReason: !messageText
            ? 'Telegram broadcast message text is empty'
            : 'Telegram broadcast message exceeds 4096 characters',
        },
      });
      await this.recalculateStats(prisma, campaign.id);
      return;
    }

    const channelAccount = await prisma.channelAccount.findFirst({
      where: {
        customerId: campaign.customerId,
        channelType: 'Telegram',
        status: 'connected',
      },
      select: { id: true, botTokenEncrypted: true },
    });

    let botToken: string | null = null;
    if (channelAccount?.botTokenEncrypted) {
      try {
        botToken = decryptSecret(channelAccount.botTokenEncrypted, this.env);
      } catch {
        botToken = null;
      }
    }

    if (!channelAccount || !botToken) {
      await prisma.campaign.update({
        where: { id: campaign.id },
        data: { status: 'Paused' },
      });
      return;
    }

    // Load opted-out / blocked Telegram chatIds for tenant
    const optedOutChatIds = new Set<string>();
    const convModel = (prisma as unknown as {
      conversation?: {
        findMany?: (args: unknown) => Promise<Array<{ externalContactId: string; optedOut: boolean }>>;
      };
    }).conversation;
    if (typeof convModel?.findMany === 'function') {
      const convs = await convModel
        .findMany({
          where: { customerId: campaign.customerId, channel: 'Telegram', optedOut: true },
          select: { externalContactId: true, optedOut: true },
        })
        .catch(() => []);
      for (const c of convs) {
        const id = normalizeTelegramChatId(c.externalContactId);
        if (id) optedOutChatIds.add(id);
      }
    }

    const contactModel = (prisma as unknown as {
      contact?: {
        findMany?: (args: unknown) => Promise<Array<{ phone: string; consentStatus: string }>>;
      };
    }).contact;
    if (typeof contactModel?.findMany === 'function') {
      const cts = await contactModel
        .findMany({
          where: {
            customerId: campaign.customerId,
            channel: 'Telegram',
            consentStatus: 'Opted_Out',
            deletedAt: null,
          },
          select: { phone: true, consentStatus: true },
        })
        .catch(() => []);
      for (const ct of cts) {
        const id = normalizeTelegramChatId(ct.phone);
        if (id) optedOutChatIds.add(id);
      }
    }

    const redis = await this.resolveRedisClient();

    const pendingRecipients = await prisma.campaignRecipient.findMany({
      where: { campaignId: campaign.id, status: 'Pending' },
      orderBy: { name: 'asc' },
    });

    for (const recipient of pendingRecipients) {
      // Atomic row-level claim with timestamped lease
      if (typeof prisma.campaignRecipient.updateMany === 'function') {
        const existingReason = (recipient as { errorReason?: string | null }).errorReason ?? null;
        const nowMs = Date.now();
        if (existingReason && existingReason.startsWith('__CLAIMING__')) {
          const parts = existingReason.split(':');
          const claimedAtMs = parts.length > 1 ? Number(parts[1]) : Number.NaN;
          if (Number.isFinite(claimedAtMs) && nowMs - claimedAtMs < this.claimLeaseMs) {
            continue;
          }
        } else if (existingReason !== null) {
          continue;
        }

        const claim = await prisma.campaignRecipient.updateMany({
          where: { id: recipient.id, status: 'Pending', errorReason: existingReason },
          data: { errorReason: `__CLAIMING__:${nowMs}` },
        });
        if (claim.count === 0) continue;
      }

      const latest = await prisma.campaign.findUnique({
        where: { id: campaign.id },
        select: { status: true },
      });
      if (!latest || latest.status !== 'Running') {
        await prisma.campaignRecipient
          .update({ where: { id: recipient.id }, data: { errorReason: null } })
          .catch(() => {});
        break;
      }

      const chatId = normalizeTelegramChatId(recipient.phone);
      if (!chatId || optedOutChatIds.has(chatId)) {
        await prisma.campaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: 'Failed',
            errorReason: 'Skipped: Subscriber has opted out or blocked the bot',
          },
        });
        continue;
      }

      let sentResult: { messageId: number; chatId: string } | null = null;
      let finalError: unknown = null;

      for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
        try {
          // Campaigns wait out a full group window (21st+ message is delayed, not dropped/aborted).
          await this.acquireDistributedRateLimitSlot(redis, channelAccount.id, chatId, {
            groupMaxWaitMs: Math.max(this.perGroupMaxWaitMs, this.perGroupWindowMs),
          });
        } catch (rlErr) {
          // Release claim safely and fail dispatch without falling back to unrestricted local sends
          await prisma.campaignRecipient
            .update({ where: { id: recipient.id }, data: { errorReason: null } })
            .catch(() => {});
          throw rlErr;
        }

        try {
          sentResult = await this.telegramClient.sendMessage(botToken, chatId, messageText);
          break;
        } catch (err) {
          finalError = err;

          if (
            err instanceof TelegramBotError &&
            (err.statusCode === 403 || err.telegramErrorCode === 403)
          ) {
            optedOutChatIds.add(chatId);
            await this.markSubscriberBlocked(prisma, campaign.customerId, chatId, err.message);
            break;
          }

          if (
            err instanceof TelegramBotError &&
            (err.statusCode === 429 || err.telegramErrorCode === 429) &&
            err.retryAfterSec
          ) {
            const cooldownMs = Math.min(
              err.retryAfterSec * 1000,
              this.env.NODE_ENV === 'test' ? 50 : 30_000
            );
            await redis
              .set(`tg:rl:cooldown:${channelAccount.id}`, '1', 'PX', cooldownMs)
              .catch(() => {});
          }

          if (attempt < this.maxAttempts && this.isRetryableTelegramError(err)) {
            const retryAfterMs =
              err instanceof TelegramBotError && err.retryAfterSec
                ? Math.min(
                    err.retryAfterSec * 1000,
                    this.env.NODE_ENV === 'test' ? 50 : 30_000
                  )
                : 0;
            const backoffMs = Math.min(this.baseRetryDelayMs * 2 ** (attempt - 1), 30_000);
            await sleep(Math.max(retryAfterMs, backoffMs));
            continue;
          }
          break;
        }
      }

      if (sentResult) {
        await prisma.campaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: 'Sent',
            externalMessageId: String(sentResult.messageId),
            sentAt: new Date(),
            errorReason: null,
          },
        });
      } else {
        const reason = sanitizeProviderErrorReason(
          finalError,
          finalError instanceof TelegramBotError
            ? {
                code: finalError.telegramErrorCode ?? finalError.statusCode,
                fallback: 'Telegram message send failed',
              }
            : { fallback: 'Telegram message send failed' }
        );
        await prisma.campaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: 'Failed',
            errorReason: reason,
          },
        });
      }
    }

    await this.recalculateStats(prisma, campaign.id);
  }

  async dispatchQueuedMessage(messageId: string): Promise<void> {
    const prisma = this.getPrisma();
    const message = await prisma.message.findFirst({
      where: { id: messageId },
      include: {
        conversation: {
          select: {
            id: true,
            customerId: true,
            channel: true,
            channelAccountId: true,
            externalContactId: true,
            optedOut: true,
          },
        },
      },
    });

    if (!message || !message.conversation || message.conversation.channel !== 'Telegram') {
      return;
    }
    if (message.status === 'sent' || message.isInternalNote) {
      return;
    }

    const conv = message.conversation;
    if (conv.optedOut) {
      await prisma.message.update({
        where: { id: message.id },
        data: { status: 'failed', errorReason: 'Subscriber opted out of Telegram messages' },
      });
      return;
    }

    const account = await prisma.channelAccount.findFirst({
      where: {
        ...(conv.channelAccountId ? { id: conv.channelAccountId } : {}),
        customerId: conv.customerId,
        channelType: 'Telegram',
        status: 'connected',
      },
      select: { id: true, botTokenEncrypted: true },
    });

    if (!account?.botTokenEncrypted) {
      await prisma.message.update({
        where: { id: message.id },
        data: { status: 'failed', errorReason: 'No connected Telegram bot for this workspace' },
      });
      return;
    }

    const botToken = decryptSecret(account.botTokenEncrypted, this.env);
    const chatId = normalizeTelegramChatId(conv.externalContactId);

    // Only Telegram GROUP chats are rate limited on the 1:1/Inbox/AI path (20 msg/min per group).
    // Private chats are never throttled or sent through Redis here. Redis infrastructure failures
    // fail OPEN for these interactive messages (logged); only an exhausted group window defers.
    if (isTelegramGroupChat(chatId)) {
      try {
        const redisClient =
          this.injectedRedis !== undefined
            ? this.injectedRedis
            : (getRedisClient(this.env) as TelegramRateLimitRedis | null);
        if (redisClient) {
          if (redisClient.status === 'wait' && typeof redisClient.connect === 'function') {
            await redisClient.connect();
          }
          await this.acquireDistributedRateLimitSlot(redisClient, account.id, chatId, {
            groupOnly: true,
          });
        }
      } catch (rlErr) {
        if (rlErr instanceof TelegramGroupRateLimitError) {
          // Defer: the message was NOT sent and stays pending, so the queue retry cannot duplicate it.
          throw rlErr;
        }
        this.logger.warn(
          { err: rlErr instanceof Error ? rlErr.message : String(rlErr), messageId },
          'Telegram group limiter unavailable; sending without group throttle'
        );
      }
    }

    let sent: Awaited<ReturnType<TelegramBotClient['sendMessage']>>;
    try {
      sent = await this.telegramClient.sendMessage(botToken, conv.externalContactId, message.body);
    } catch (err) {
      const reason = sanitizeProviderErrorReason(
        err,
        err instanceof TelegramBotError
          ? {
              code: err.telegramErrorCode ?? err.statusCode,
              fallback: 'Telegram sendMessage failed',
            }
          : { fallback: 'Telegram sendMessage failed' }
      );
      const failedMsg = await prisma.message.update({
        where: { id: message.id },
        data: {
          status: 'failed',
          errorReason: reason,
        },
      });
      realtimeEmitter.emitToTenant(conv.customerId, 'conversation:message', failedMsg);
      throw err;
    }

    // The message IS delivered now. Persist state; a persistence failure must never trigger a re-send.
    try {
      const updatedMsg = await prisma.message.update({
        where: { id: message.id },
        data: {
          status: 'sent',
          externalMessageId: `tg-out:${account.id}:${sent.messageId}`,
          providerTimestamp: new Date(),
          errorReason: null,
        },
      });
      realtimeEmitter.emitToTenant(conv.customerId, 'conversation:message', updatedMsg);
    } catch (persistErr) {
      // Do NOT mark failed or rethrow: the message was delivered and a retry would duplicate it.
      this.logger.error(
        { err: persistErr instanceof Error ? persistErr.message : String(persistErr), messageId },
        'Telegram message delivered but status persistence failed'
      );
    }
  }
}
