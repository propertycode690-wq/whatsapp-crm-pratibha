import type { PrismaClient } from '@prisma/client';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../../common/errors/AppError';
import { MetaGraphClient } from '../../common/services/metaGraphClient';
import { encryptSecret } from '../../common/utils/crypto';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import type {
  ConnectWhatsAppDto,
  DisconnectWhatsAppDto,
  EmbeddedSignupWhatsAppDto,
} from './channels.dto';

export interface ChannelActorContext {
  userId: string;
  ipAddress?: string;
  userAgent?: string;
}

const SAFE_CHANNEL_SELECT = {
  id: true,
  customerId: true,
  channelType: true,
  businessName: true,
  phoneOrUsername: true,
  wabaId: true,
  phoneNumberId: true,
  status: true,
  qualityRating: true,
  messagingLimit: true,
  metaUserId: true,
  businessPortfolioId: true,
  tokenType: true,
  tokenExpiresAt: true,
  grantedScopes: true,
  webhookSubscribed: true,
  lastSyncedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

export class ChannelsService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly metaClient: MetaGraphClient = new MetaGraphClient(env)
  ) {}

  async list(customerId: string) {
    const prisma = this.getPrisma();
    return prisma.channelAccount.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      select: SAFE_CHANNEL_SELECT,
    });
  }

  async connectWhatsApp(
    customerId: string,
    dto: ConnectWhatsAppDto,
    actor: ChannelActorContext
  ) {
    const prisma = this.getPrisma();
    let verifiedQuality = dto.qualityRating ?? 'Green';
    let verifiedPhone = dto.phoneOrUsername;
    let verifiedBusiness = dto.businessName;
    let webhookSubscribed = false;

    if (this.env.NODE_ENV !== 'test') {
      const phoneInfo = await this.metaClient.verifyManualPhoneToken({
        phoneNumberId: dto.phoneNumberId,
        accessToken: dto.accessToken,
      });
      if (phoneInfo.quality_rating) verifiedQuality = phoneInfo.quality_rating;
      if (phoneInfo.display_phone_number) verifiedPhone = phoneInfo.display_phone_number;
      if (phoneInfo.verified_name) verifiedBusiness = phoneInfo.verified_name;
      const subRes = await this.metaClient
        .subscribeWabaWebhook({ wabaId: dto.wabaId, accessToken: dto.accessToken })
        .catch(() => ({ success: false }));
      webhookSubscribed = subRes.success;
    }

    const encryptedToken = encryptSecret(dto.accessToken, this.env);
    const now = new Date();

    return prisma.$transaction(async (tx) => {
      const activeOwner = await tx.channelAccount.findFirst({
        where: {
          phoneNumberId: dto.phoneNumberId,
          channelType: 'WhatsApp',
          status: 'connected',
        },
        select: { id: true, customerId: true },
      });
      if (activeOwner && activeOwner.customerId !== customerId) {
        throw new ConflictError(
          'This WhatsApp Phone Number ID is already connected to another workspace'
        );
      }

      // Support multiple WhatsApp numbers per customer keyed by (customerId, phoneNumberId)
      const existingByPhone = await tx.channelAccount.findFirst({
        where: { customerId, channelType: 'WhatsApp', phoneNumberId: dto.phoneNumberId },
        select: { id: true },
      });
      const existingPlaceholder = !existingByPhone
        ? await tx.channelAccount.findFirst({
            where: { customerId, channelType: 'WhatsApp', phoneOrUsername: 'pending' },
            select: { id: true },
          })
        : null;
      const existing = existingByPhone || existingPlaceholder;

      const channel = existing
        ? await tx.channelAccount.update({
            where: { id: existing.id },
            data: {
              businessName: verifiedBusiness,
              phoneOrUsername: verifiedPhone,
              wabaId: dto.wabaId,
              phoneNumberId: dto.phoneNumberId,
              tokenType: 'system_user',
              webhookSubscribed,
              accessTokenEncrypted: encryptedToken,
              status: 'connected',
              qualityRating: verifiedQuality,
              messagingLimit: dto.messagingLimit ?? '1K/day',
              lastSyncedAt: now,
            },
            select: SAFE_CHANNEL_SELECT,
          })
        : await tx.channelAccount.create({
            data: {
              customerId,
              channelType: 'WhatsApp',
              businessName: verifiedBusiness,
              phoneOrUsername: verifiedPhone,
              wabaId: dto.wabaId,
              phoneNumberId: dto.phoneNumberId,
              tokenType: 'system_user',
              webhookSubscribed,
              accessTokenEncrypted: encryptedToken,
              status: 'connected',
              qualityRating: verifiedQuality,
              messagingLimit: dto.messagingLimit ?? '1K/day',
              lastSyncedAt: now,
            },
            select: SAFE_CHANNEL_SELECT,
          });

      await tx.auditLog.create({
        data: {
          customerId,
          actorUserId: actor.userId,
          action: 'CHANNEL_WHATSAPP_CONNECT',
          resourceType: 'ChannelAccount',
          resourceId: channel.id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          afterState: {
            wabaId: channel.wabaId,
            phoneNumberId: channel.phoneNumberId,
            status: channel.status,
            webhookSubscribed,
          },
        },
      });

      return channel;
    });
  }

  async embeddedSignupWhatsApp(
    customerId: string,
    dto: EmbeddedSignupWhatsAppDto,
    actor: ChannelActorContext
  ) {
    const prisma = this.getPrisma();
    const oauthRes = await this.metaClient.exchangeOAuthCode({
      code: dto.code,
      redirectUri: dto.redirectUri,
      allowEnvRedirectFallback: false,
    });

    let accessToken = oauthRes.access_token;
    let tokenType = oauthRes.token_type || 'bearer';
    let expiresIn = oauthRes.expires_in;

    // Attempt long-lived exchange; if Meta already returned a non-expiring System User token, keep it
    try {
      const ll = await this.metaClient.exchangeLongLivedToken({ accessToken });
      if (ll.access_token) {
        accessToken = ll.access_token;
        tokenType = ll.token_type || 'long_lived';
        expiresIn = ll.expires_in ?? expiresIn;
      }
    } catch {
      // Keep original token if long-lived exchange is not applicable
    }

    const debug = await this.metaClient.debugToken({ inputToken: accessToken });
    if (debug.is_valid === false) {
      throw new BadRequestError('Meta access token returned by Embedded Signup is invalid');
    }

    const granularWabaId =
      debug.granular_scopes?.find(
        (s) =>
          (s.scope === 'whatsapp_business_management' || s.scope === 'whatsapp_business_messaging') &&
          Array.isArray(s.target_ids) &&
          s.target_ids.length > 0
      )?.target_ids?.[0] ?? undefined;

    const resolvedWabaId = dto.wabaId || granularWabaId;
    if (!resolvedWabaId) {
      throw new BadRequestError(
        'Could not determine WhatsApp Business Account ID (wabaId) from Meta Embedded Signup'
      );
    }

    const phoneNumbers = await this.metaClient.getWabaPhoneNumbers({
      wabaId: resolvedWabaId,
      accessToken,
    });
    const matchedPhone =
      (dto.phoneNumberId
        ? phoneNumbers.find((p) => p.id === dto.phoneNumberId)
        : phoneNumbers[0]) || phoneNumbers[0];

    const resolvedPhoneNumberId = dto.phoneNumberId || matchedPhone?.id;
    if (!resolvedPhoneNumberId) {
      throw new BadRequestError('No WhatsApp phone number found on the selected WABA');
    }

    const subRes = await this.metaClient.subscribeWabaWebhook({
      wabaId: resolvedWabaId,
      accessToken,
    });

    const tokenExpiresAt = debug.expires_at
      ? new Date(debug.expires_at * 1000)
      : expiresIn
      ? new Date(Date.now() + expiresIn * 1000)
      : null;

    const encryptedToken = encryptSecret(accessToken, this.env);
    const now = new Date();

    return prisma.$transaction(async (tx) => {
      const activeOwner = await tx.channelAccount.findFirst({
        where: {
          phoneNumberId: resolvedPhoneNumberId,
          channelType: 'WhatsApp',
          status: 'connected',
        },
        select: { id: true, customerId: true },
      });
      if (activeOwner && activeOwner.customerId !== customerId) {
        throw new ConflictError(
          'This WhatsApp Phone Number ID is already connected to another workspace'
        );
      }

      const existing = await tx.channelAccount.findFirst({
        where: { customerId, channelType: 'WhatsApp', phoneNumberId: resolvedPhoneNumberId },
        select: { id: true },
      });

      const payload = {
        businessName: matchedPhone?.verified_name || 'WhatsApp Business',
        phoneOrUsername: matchedPhone?.display_phone_number || resolvedPhoneNumberId,
        wabaId: resolvedWabaId,
        phoneNumberId: resolvedPhoneNumberId,
        metaUserId: debug.user_id ?? null,
        businessPortfolioId: dto.businessPortfolioId ?? null,
        tokenType,
        tokenExpiresAt,
        grantedScopes: (debug.scopes ?? []) as string[],
        webhookSubscribed: subRes.success,
        accessTokenEncrypted: encryptedToken,
        status: 'connected' as const,
        qualityRating: matchedPhone?.quality_rating ?? 'Green',
        messagingLimit: matchedPhone?.messaging_limit_tier ?? '1K/day',
        lastSyncedAt: now,
      };

      const channel = existing
        ? await tx.channelAccount.update({
            where: { id: existing.id },
            data: payload,
            select: SAFE_CHANNEL_SELECT,
          })
        : await tx.channelAccount.create({
            data: {
              customerId,
              channelType: 'WhatsApp',
              ...payload,
            },
            select: SAFE_CHANNEL_SELECT,
          });

      await tx.auditLog.create({
        data: {
          customerId,
          actorUserId: actor.userId,
          action: 'CHANNEL_WHATSAPP_EMBEDDED_SIGNUP',
          resourceType: 'ChannelAccount',
          resourceId: channel.id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          afterState: {
            wabaId: channel.wabaId,
            phoneNumberId: channel.phoneNumberId,
            webhookSubscribed: channel.webhookSubscribed,
            metaUserId: channel.metaUserId,
          },
        },
      });

      return channel;
    });
  }

  async disconnectWhatsApp(
    customerId: string,
    dto: DisconnectWhatsAppDto,
    actor: ChannelActorContext
  ) {
    const prisma = this.getPrisma();
    const existing = await prisma.channelAccount.findFirst({
      where: {
        customerId,
        channelType: 'WhatsApp',
        ...(dto.channelAccountId ? { id: dto.channelAccountId } : {}),
      },
      select: { id: true },
    });

    if (!existing) {
      throw new NotFoundError('WhatsApp channel account not found');
    }

    return prisma.$transaction(async (tx) => {
      const updated = await tx.channelAccount.update({
        where: { id: existing.id },
        data: {
          status: 'disconnected',
          accessTokenEncrypted: null,
        },
        select: SAFE_CHANNEL_SELECT,
      });

      await tx.auditLog.create({
        data: {
          customerId,
          actorUserId: actor.userId,
          action: 'CHANNEL_WHATSAPP_DISCONNECT',
          resourceType: 'ChannelAccount',
          resourceId: updated.id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
        },
      });

      return updated;
    });
  }
}
