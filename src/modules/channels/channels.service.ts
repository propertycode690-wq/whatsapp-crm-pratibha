import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../../common/errors/AppError';
import { MetaGraphClient } from '../../common/services/metaGraphClient';
import { decryptSecret, encryptSecret } from '../../common/utils/crypto';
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
  onboardingMode: true,
  isOnBizApp: true,
  coexistenceStatus: true,
  contactsSyncStatus: true,
  historySyncStatus: true,
  lastErrorCode: true,
  lastErrorMessage: true,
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

  private getOAuthStateSecret(): string {
    return (
      this.env.ENCRYPTION_KEY ||
      this.env.JWT_ACCESS_SECRET ||
      'dev-meta-embedded-signup-state-secret'
    );
  }

  createEmbeddedSignupSession(customerId: string, userId: string) {
    const exp = Date.now() + 15 * 60 * 1000;
    const nonce = crypto.randomBytes(12).toString('hex');
    const payloadB64 = Buffer.from(
      JSON.stringify({ customerId, userId, nonce, exp }),
      'utf8'
    ).toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.getOAuthStateSecret())
      .update(payloadB64)
      .digest('base64url');
    const state = `${payloadB64}.${sig}`;

    return {
      state,
      expiresAt: new Date(exp).toISOString(),
      appId: this.env.META_APP_ID ?? null,
      configId: this.env.META_EMBEDDED_SIGNUP_CONFIG_ID ?? null,
      graphApiVersion: this.env.META_GRAPH_API_VERSION,
      ready: Boolean(
        this.env.META_APP_ID &&
          this.env.META_APP_SECRET &&
          this.env.META_EMBEDDED_SIGNUP_CONFIG_ID
      ),
    };
  }

  verifyEmbeddedSignupState(state: string, expectedCustomerId: string, expectedUserId: string): void {
    const parts = state.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new BadRequestError('Invalid Meta Embedded Signup OAuth state parameter');
    }
    const [payloadB64, providedSig] = parts;
    const expectedSig = crypto
      .createHmac('sha256', this.getOAuthStateSecret())
      .update(payloadB64)
      .digest('base64url');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    const providedBuf = Buffer.from(providedSig, 'utf8');
    if (
      expectedBuf.length !== providedBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
      throw new BadRequestError('Meta Embedded Signup OAuth state signature mismatch');
    }

    let parsed: { customerId?: string; userId?: string; exp?: number };
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        customerId?: string;
        userId?: string;
        exp?: number;
      };
    } catch {
      throw new BadRequestError('Malformed Meta Embedded Signup OAuth state payload');
    }

    if (!parsed.exp || parsed.exp < Date.now()) {
      throw new BadRequestError('Meta Embedded Signup OAuth state expired; please retry');
    }
    if (parsed.customerId !== expectedCustomerId || parsed.userId !== expectedUserId) {
      throw new BadRequestError('Meta Embedded Signup OAuth state does not match current session');
    }
  }

  async getWhatsAppStatus(customerId: string) {
    const prisma = this.getPrisma();
    const accounts = await prisma.channelAccount.findMany({
      where: { customerId, channelType: 'WhatsApp' },
      orderBy: { updatedAt: 'desc' },
      select: SAFE_CHANNEL_SELECT,
    });
    return {
      connectedCount: accounts.filter((a) => a.status === 'connected').length,
      accounts,
    };
  }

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
    if (dto.state) {
      this.verifyEmbeddedSignupState(dto.state, customerId, actor.userId);
    }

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
    if (this.env.META_APP_ID && debug.app_id && debug.app_id !== this.env.META_APP_ID) {
      throw new BadRequestError('Meta access token does not belong to the configured Meta App');
    }
    if (Array.isArray(debug.scopes) && debug.scopes.length > 0) {
      const hasWaScope =
        debug.scopes.includes('whatsapp_business_management') ||
        debug.scopes.includes('whatsapp_business_messaging');
      if (!hasWaScope) {
        throw new BadRequestError(
          'Meta access token is missing required WhatsApp Business permissions'
        );
      }
    }
    if (debug.type?.toUpperCase() === 'SYSTEM_USER') {
      tokenType = 'system_user';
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

    let resolvedBusinessPortfolioId = dto.businessPortfolioId ?? null;
    if (!resolvedBusinessPortfolioId && typeof this.metaClient.getWabaDetails === 'function') {
      const wabaDetails = await this.metaClient
        .getWabaDetails({ wabaId: resolvedWabaId, accessToken })
        .catch(() => null);
      if (wabaDetails?.owner_business_info?.id) {
        resolvedBusinessPortfolioId = wabaDetails.owner_business_info.id;
      }
    }

    const isCoexistence =
      dto.onboardingEvent === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' ||
      dto.onboardingMode === 'COEXISTENCE' ||
      matchedPhone?.is_on_biz_app === true ||
      matchedPhone?.platform_type === 'CLOUD_API_COEXISTENCE';

    const subRes = await this.metaClient.subscribeWabaWebhook({
      wabaId: resolvedWabaId,
      accessToken,
    });

    if (isCoexistence && this.env.NODE_ENV !== 'test') {
      await Promise.allSettled([
        this.metaClient.requestCoexistenceSync({
          phoneNumberId: resolvedPhoneNumberId,
          accessToken,
          syncType: 'smb_app_state_sync',
        }),
        this.metaClient.requestCoexistenceSync({
          phoneNumberId: resolvedPhoneNumberId,
          accessToken,
          syncType: 'history',
        }),
      ]);
    }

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
        businessPortfolioId: resolvedBusinessPortfolioId,
        tokenType,
        tokenExpiresAt,
        grantedScopes: (debug.scopes ?? []) as string[],
        webhookSubscribed: subRes.success,
        accessTokenEncrypted: encryptedToken,
        status: 'connected' as const,
        onboardingMode: isCoexistence ? ('COEXISTENCE' as const) : ('CLOUD_API' as const),
        isOnBizApp: isCoexistence,
        coexistenceStatus: isCoexistence ? 'active' : null,
        contactsSyncStatus: isCoexistence ? 'pending' : null,
        historySyncStatus: isCoexistence ? 'pending' : null,
        lastErrorCode: null,
        lastErrorMessage: null,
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
            onboardingMode: channel.onboardingMode,
            isOnBizApp: channel.isOnBizApp,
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
      select: { id: true, wabaId: true, accessTokenEncrypted: true },
    });

    if (!existing) {
      throw new NotFoundError('WhatsApp channel account not found');
    }

    if (existing.wabaId && existing.accessTokenEncrypted) {
      try {
        const token = decryptSecret(existing.accessTokenEncrypted, this.env);
        if (token && typeof this.metaClient.unsubscribeWabaWebhook === 'function') {
          await this.metaClient
            .unsubscribeWabaWebhook({ wabaId: existing.wabaId, accessToken: token })
            .catch(() => {});
        }
      } catch {
        // Proceed with local disconnect even if token decryption/unsubscribe fails
      }
    }

    return prisma.$transaction(async (tx) => {
      const updated = await tx.channelAccount.update({
        where: { id: existing.id },
        data: {
          status: 'disconnected',
          webhookSubscribed: false,
          coexistenceStatus: 'disconnected',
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
