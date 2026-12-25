import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../../common/errors/AppError';
import {
  MetaGraphClient,
  MetaGraphError,
  type MetaDebugTokenData,
} from '../../common/services/metaGraphClient';
import {
  TelegramBotClient,
  TelegramBotError,
} from '../../common/services/telegramBotClient';
import { decryptSecret, encryptSecret } from '../../common/utils/crypto';
import { deriveTelegramWebhookSecret } from '../../common/utils/telegramWebhook';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import type {
  ConnectExistingWhatsAppDto,
  ConnectTelegramDto,
  ConnectWhatsAppDto,
  DisconnectTelegramDto,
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

const TOKEN_EXPIRY_WARNING_DAYS = 7;
const EXISTING_ACCOUNT_SELECTION_TTL_MS = 10 * 60 * 1000;

export interface ExistingWhatsAppAccountOption {
  wabaId: string;
  wabaName: string | null;
  phoneNumberId: string;
  phone: string;
  verifiedName: string | null;
}

/** WABAs the user ticked in Meta's dialog. Empty when Meta did not restrict the grant to specific ones. */
function getGrantedWabaIds(debug: MetaDebugTokenData): string[] {
  const idsFor = (scope: string) =>
    debug.granular_scopes?.find((s) => s.scope === scope)?.target_ids ?? [];
  const management = idsFor('whatsapp_business_management');
  const messaging = idsFor('whatsapp_business_messaging');
  if (management.length === 0 || messaging.length === 0) {
    return [...new Set([...management, ...messaging])];
  }
  return [...new Set(management.filter((id) => messaging.includes(id)))];
}

const NUMBER_ACTIVATION_ERRORS: Record<number, string> = {
  131031: 'Wrong PIN. This number already has a two-step verification PIN; enter that one.',
  133005: 'Wrong PIN. This number already has a two-step verification PIN; enter that one.',
  133006: 'Meta needs this number verified again. Request a new code first.',
  133008: 'Too many wrong PIN attempts. Meta has locked this number for a while; try again later.',
  133009: 'The PIN was entered too quickly. Wait a few minutes and try again.',
  133015: 'This number was deleted recently. Wait 5 minutes and try again.',
  133016: 'Too many activation attempts. Meta blocks this number for 72 hours after 10 attempts.',
};

function toNumberActivationError(err: unknown): unknown {
  if (err instanceof Error && err.name === 'TimeoutError') {
    return new BadRequestError(
      'Meta is taking longer than usual. Wait a few minutes, then reload this page to check before trying again.'
    );
  }
  if (!(err instanceof MetaGraphError)) return err;
  const known = err.metaCode ? NUMBER_ACTIVATION_ERRORS[err.metaCode] : undefined;
  return new BadRequestError(known ?? `Meta: ${err.userMessage || err.message}`);
}

export function enrichWhatsAppChannelHealth<
  T extends {
    channelType?: string;
    status?: string;
    wabaId?: string | null;
    tokenExpiresAt?: Date | string | null;
    lastErrorCode?: string | null;
  }
>(channel: T) {
  if (channel.channelType && channel.channelType !== 'WhatsApp') {
    return {
      ...channel,
      tokenExpired: false,
      tokenExpiringSoon: false,
      daysUntilTokenExpiry: null as number | null,
      tokenInvalidOrRevoked: false,
      needsReconnect: false,
      reconnectReason: null as string | null,
    };
  }
  const expiresAtMs = channel.tokenExpiresAt ? new Date(channel.tokenExpiresAt).getTime() : NaN;
  const hasExpiry = Number.isFinite(expiresAtMs);
  const nowMs = Date.now();
  const tokenExpired = hasExpiry && expiresAtMs <= nowMs;
  const daysUntilTokenExpiry = hasExpiry
    ? Math.ceil((expiresAtMs - nowMs) / 86_400_000)
    : null;
  const tokenExpiringSoon =
    hasExpiry && !tokenExpired && daysUntilTokenExpiry !== null && daysUntilTokenExpiry <= TOKEN_EXPIRY_WARNING_DAYS;
  const tokenInvalidOrRevoked = String(channel.lastErrorCode || '').trim() === '190';
  const needsReconnect = Boolean(tokenInvalidOrRevoked || tokenExpired || tokenExpiringSoon);

  let reconnectReason: string | null = null;
  if (tokenInvalidOrRevoked) {
    reconnectReason =
      'Meta access token expired or was revoked (Error 190). Please reconnect your WhatsApp account.';
  } else if (tokenExpired) {
    reconnectReason = 'Meta access token has expired. Please reconnect your WhatsApp account.';
  } else if (tokenExpiringSoon) {
    reconnectReason = `Meta access token expires in ${Math.max(0, daysUntilTokenExpiry ?? 0)} day(s). Reconnect to avoid service disruption.`;
  }

  return {
    ...channel,
    tokenExpired,
    tokenExpiringSoon,
    daysUntilTokenExpiry,
    tokenInvalidOrRevoked,
    needsReconnect,
    reconnectReason,
  };
}

export class ChannelsService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly metaClient: MetaGraphClient = new MetaGraphClient(env),
    private readonly onWhatsAppConnected?: (
      customerId: string,
      actor: ChannelActorContext
    ) => Promise<unknown>,
    private readonly telegramClient: TelegramBotClient = new TelegramBotClient()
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
    const rows = await prisma.channelAccount.findMany({
      where: { customerId, channelType: 'WhatsApp' },
      orderBy: { updatedAt: 'desc' },
      select: SAFE_CHANNEL_SELECT,
    });
    const accounts = rows.map((row) => enrichWhatsAppChannelHealth(row));
    return {
      connectedCount: accounts.filter((a) => a.status === 'connected').length,
      needsReconnect: accounts.some((a) => a.needsReconnect),
      accounts,
    };
  }

  async list(customerId: string) {
    const prisma = this.getPrisma();
    const rows = await prisma.channelAccount.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      select: SAFE_CHANNEL_SELECT,
    });
    return rows.map((row) => enrichWhatsAppChannelHealth(row));
  }

  async connectWhatsApp(
    customerId: string,
    dto: ConnectWhatsAppDto,
    actor: ChannelActorContext
  ) {
    const prisma = this.getPrisma();
    let verifiedQuality = dto.qualityRating ?? 'UNKNOWN';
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

    const savedChannel = await prisma.$transaction(async (tx) => {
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
              messagingLimit: dto.messagingLimit ?? 'UNKNOWN',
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
              messagingLimit: dto.messagingLimit ?? 'UNKNOWN',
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

    if (this.onWhatsAppConnected && this.env.NODE_ENV !== 'test') {
      void this.onWhatsAppConnected(customerId, actor).catch(() => {});
    }

    return savedChannel;
  }

  async embeddedSignupWhatsApp(
    customerId: string,
    dto: EmbeddedSignupWhatsAppDto,
    actor: ChannelActorContext
  ) {
    if (dto.state) {
      this.verifyEmbeddedSignupState(dto.state, customerId, actor.userId);
    }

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

    const grantedWabaIds = getGrantedWabaIds(debug);
    if (!dto.wabaId && grantedWabaIds.length > 1) {
      throw new BadRequestError(
        'Meta gave access to several WhatsApp accounts. Use "Existing WhatsApp account" to choose which one to connect.'
      );
    }

    const resolvedWabaId = dto.wabaId || grantedWabaIds[0];
    if (!resolvedWabaId) {
      throw new BadRequestError(
        'Could not determine WhatsApp Business Account ID (wabaId) from Meta Embedded Signup'
      );
    }

    return this.saveMetaLoginConnection(customerId, actor, {
      accessToken,
      tokenType,
      expiresIn,
      debug,
      wabaId: resolvedWabaId,
      phoneNumberId: dto.phoneNumberId,
      businessPortfolioId: dto.businessPortfolioId,
      coexistenceOnboarding:
        dto.onboardingEvent === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' ||
        dto.onboardingMode === 'COEXISTENCE',
      isExistingAccount: false,
    });
  }

  /**
   * Connects a WhatsApp account that is already set up on Meta. Embedded Signup only
   * onboards new numbers, so this uses the plain permission login instead.
   */
  async connectExistingWhatsApp(
    customerId: string,
    dto: ConnectExistingWhatsAppDto,
    actor: ChannelActorContext
  ) {
    let accessToken: string;
    let expiresIn: number | undefined;

    if ('selectionToken' in dto) {
      accessToken = this.openSelectionToken(dto.selectionToken, customerId, actor.userId);
    } else {
      this.verifyEmbeddedSignupState(dto.state, customerId, actor.userId);
      // Check the token is ours before exchanging it
      this.assertUsableWhatsAppToken(
        await this.metaClient.debugToken({ inputToken: dto.accessToken })
      );
      const longLived = await this.metaClient.exchangeLongLivedToken({
        accessToken: dto.accessToken,
      });
      accessToken = longLived.access_token;
      expiresIn = longLived.expires_in;
    }

    const debug = await this.metaClient.debugToken({ inputToken: accessToken });
    this.assertUsableWhatsAppToken(debug);

    const wabaIds = getGrantedWabaIds(debug);
    if (wabaIds.length === 0) {
      throw new BadRequestError(
        'Meta did not say which WhatsApp account to use. Connect again, choose "Opt in to current WhatsApp accounts only" and tick one account.'
      );
    }

    const accounts = await this.listExistingAccountOptions(wabaIds, accessToken);
    if (accounts.length === 0) {
      throw new BadRequestError('No WhatsApp phone number found on the selected account');
    }

    // With several accounts on one number, Meta may bill any of them for a message
    for (const account of accounts) {
      const sharing = accounts.filter((a) => a.phoneNumberId === account.phoneNumberId);
      if (sharing.length > 1) {
        throw new BadRequestError(
          `${account.phone} is linked to more than one of the accounts you ticked (${sharing
            .map((a) => a.wabaId)
            .join(', ')}). Connect again and tick only the account that should pay for messages.`
        );
      }
    }

    const chosen =
      'selectionToken' in dto
        ? accounts.find(
            (a) => a.wabaId === dto.wabaId && a.phoneNumberId === dto.phoneNumberId
          )
        : accounts.length === 1
          ? accounts[0]
          : undefined;

    if (!chosen) {
      if ('selectionToken' in dto) {
        throw new BadRequestError('The selected WhatsApp account was not granted by Meta');
      }
      return {
        selectionRequired: true as const,
        selectionToken: this.createSelectionToken(accessToken, customerId, actor.userId),
        accounts,
      };
    }

    return this.saveMetaLoginConnection(customerId, actor, {
      accessToken,
      tokenType: debug.type?.toUpperCase() === 'SYSTEM_USER' ? 'system_user' : 'long_lived',
      expiresIn,
      debug,
      wabaId: chosen.wabaId,
      phoneNumberId: chosen.phoneNumberId,
      coexistenceOnboarding: false,
      isExistingAccount: true,
    });
  }

  private assertUsableWhatsAppToken(debug: MetaDebugTokenData): void {
    if (debug.is_valid !== true) {
      throw new BadRequestError('Meta access token is invalid; please connect again');
    }
    if (!this.env.META_APP_ID || debug.app_id !== this.env.META_APP_ID) {
      throw new BadRequestError('Meta access token does not belong to the configured Meta App');
    }
    const missing = ['whatsapp_business_management', 'whatsapp_business_messaging'].filter(
      (scope) => !debug.scopes?.includes(scope)
    );
    if (missing.length > 0) {
      throw new BadRequestError(
        `Meta login did not grant the required WhatsApp permissions: ${missing.join(', ')}`
      );
    }
  }

  private async listExistingAccountOptions(
    wabaIds: string[],
    accessToken: string
  ): Promise<ExistingWhatsAppAccountOption[]> {
    const perWaba = await Promise.all(
      wabaIds.map(async (wabaId) => {
        const [phones, details] = await Promise.all([
          this.metaClient.getWabaPhoneNumbers({ wabaId, accessToken }),
          this.metaClient.getWabaDetails({ wabaId, accessToken }).catch(() => null),
        ]);
        return phones.map((phone) => ({
          wabaId,
          wabaName: details?.name ?? null,
          phoneNumberId: phone.id,
          phone: phone.display_phone_number ?? phone.id,
          verifiedName: phone.verified_name ?? null,
        }));
      })
    );
    return perWaba.flat();
  }

  private createSelectionToken(accessToken: string, customerId: string, userId: string): string {
    return encryptSecret(
      JSON.stringify({
        purpose: 'whatsapp-account-selection',
        accessToken,
        customerId,
        userId,
        exp: Date.now() + EXISTING_ACCOUNT_SELECTION_TTL_MS,
      }),
      this.env
    );
  }

  private openSelectionToken(token: string, customerId: string, userId: string): string {
    let parsed: {
      purpose?: string;
      accessToken?: string;
      customerId?: string;
      userId?: string;
      exp?: number;
    };
    try {
      parsed = JSON.parse(decryptSecret(token, this.env));
    } catch {
      throw new BadRequestError('Invalid WhatsApp account selection; please connect again');
    }
    if (
      parsed.purpose !== 'whatsapp-account-selection' ||
      !parsed.accessToken ||
      parsed.customerId !== customerId ||
      parsed.userId !== userId
    ) {
      throw new BadRequestError('WhatsApp account selection does not match the current session');
    }
    if (!parsed.exp || parsed.exp < Date.now()) {
      throw new BadRequestError('WhatsApp account selection expired; please connect again');
    }
    return parsed.accessToken;
  }

  private async saveMetaLoginConnection(
    customerId: string,
    actor: ChannelActorContext,
    params: {
      accessToken: string;
      tokenType: string;
      expiresIn?: number;
      debug: MetaDebugTokenData;
      wabaId: string;
      phoneNumberId?: string;
      businessPortfolioId?: string;
      coexistenceOnboarding: boolean;
      isExistingAccount: boolean;
    }
  ) {
    const prisma = this.getPrisma();
    const { accessToken, tokenType, expiresIn, debug, isExistingAccount } = params;
    const resolvedWabaId = params.wabaId;

    const phoneNumbers = await this.metaClient.getWabaPhoneNumbers({
      wabaId: resolvedWabaId,
      accessToken,
    });
    const matchedPhone =
      (params.phoneNumberId
        ? phoneNumbers.find((p) => p.id === params.phoneNumberId)
        : phoneNumbers[0]) || phoneNumbers[0];

    const resolvedPhoneNumberId = params.phoneNumberId || matchedPhone?.id;
    if (!resolvedPhoneNumberId) {
      throw new BadRequestError('No WhatsApp phone number found on the selected WABA');
    }

    let resolvedBusinessPortfolioId = params.businessPortfolioId ?? null;
    if (!resolvedBusinessPortfolioId && typeof this.metaClient.getWabaDetails === 'function') {
      const wabaDetails = await this.metaClient
        .getWabaDetails({ wabaId: resolvedWabaId, accessToken })
        .catch(() => null);
      if (wabaDetails?.owner_business_info?.id) {
        resolvedBusinessPortfolioId = wabaDetails.owner_business_info.id;
      }
    }

    const isCoexistence =
      params.coexistenceOnboarding ||
      matchedPhone?.is_on_biz_app === true ||
      matchedPhone?.platform_type === 'CLOUD_API_COEXISTENCE';

    const subRes = await this.metaClient.subscribeWabaWebhook({
      wabaId: resolvedWabaId,
      accessToken,
    });

    // Meta allows the app-data sync only while a number is being onboarded
    if (isCoexistence && !isExistingAccount && this.env.NODE_ENV !== 'test') {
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

    const savedChannel = await prisma.$transaction(async (tx) => {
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

      const existingByPhone = await tx.channelAccount.findFirst({
        where: { customerId, channelType: 'WhatsApp', phoneNumberId: resolvedPhoneNumberId },
        select: { id: true },
      });
      const existingPlaceholder = !existingByPhone
        ? await tx.channelAccount.findFirst({
            where: { customerId, channelType: 'WhatsApp', phoneOrUsername: 'pending' },
            select: { id: true },
          })
        : null;
      const existing = existingByPhone || existingPlaceholder;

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
        ...(isExistingAccount
          ? {}
          : {
              contactsSyncStatus: isCoexistence ? 'pending' : null,
              historySyncStatus: isCoexistence ? 'pending' : null,
            }),
        lastErrorCode: null,
        lastErrorMessage: null,
        qualityRating: matchedPhone?.quality_rating ?? 'UNKNOWN',
        messagingLimit: matchedPhone?.messaging_limit_tier ?? 'UNKNOWN',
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
          action: isExistingAccount
            ? 'CHANNEL_WHATSAPP_CONNECT_EXISTING'
            : 'CHANNEL_WHATSAPP_EMBEDDED_SIGNUP',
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

    if (this.onWhatsAppConnected && this.env.NODE_ENV !== 'test') {
      void this.onWhatsAppConnected(customerId, actor).catch(() => {});
    }

    return savedChannel;
  }

  private async getConnectedNumber(customerId: string) {
    const channel = await this.getPrisma().channelAccount.findFirst({
      where: { customerId, channelType: 'WhatsApp', status: 'connected' },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, phoneNumberId: true, accessTokenEncrypted: true },
    });
    const accessToken = channel?.accessTokenEncrypted
      ? decryptSecret(channel.accessTokenEncrypted, this.env)
      : null;
    if (!channel?.phoneNumberId || !accessToken) {
      throw new BadRequestError('WhatsApp is not connected for this workspace. Connect it first.');
    }
    return { channelId: channel.id, phoneNumberId: channel.phoneNumberId, accessToken };
  }

  /** Being connected only means we have permission; Meta must also have the number registered. */
  private async readNumberStatus(params: { phoneNumberId: string; accessToken: string }) {
    const number = await this.metaClient.getPhoneNumberRegistration(params);
    const status = (number.status ?? 'UNKNOWN').toUpperCase();
    const isOnBizApp = Boolean(number.is_on_biz_app);
    return {
      phone: number.display_phone_number ?? null,
      status,
      codeVerified: number.code_verification_status === 'VERIFIED',
      // Numbers shared with the WhatsApp Business app are registered by the app itself
      needsActivation: !isOnBizApp && ['DISCONNECTED', 'PENDING'].includes(status),
    };
  }

  async getWhatsAppNumberStatus(customerId: string) {
    const number = await this.getConnectedNumber(customerId);
    try {
      return await this.readNumberStatus(number);
    } catch (err) {
      throw toNumberActivationError(err);
    }
  }

  private async requireInactiveNumber(customerId: string) {
    const number = await this.getConnectedNumber(customerId);
    const status = await this.readNumberStatus(number);
    if (!status.needsActivation) {
      throw new BadRequestError('This number does not need activation.');
    }
    return number;
  }

  async requestWhatsAppNumberCode(customerId: string, method: 'SMS' | 'VOICE') {
    try {
      const number = await this.requireInactiveNumber(customerId);
      await this.metaClient.requestPhoneNumberCode({ ...number, method });
      return { alreadyVerified: false };
    } catch (err) {
      if (err instanceof MetaGraphError && err.metaCode === 136024) {
        return { alreadyVerified: true };
      }
      throw toNumberActivationError(err);
    }
  }

  async verifyWhatsAppNumberCode(customerId: string, code: string) {
    try {
      const number = await this.requireInactiveNumber(customerId);
      await this.metaClient.verifyPhoneNumberCode({ ...number, code });
      return { verified: true };
    } catch (err) {
      throw toNumberActivationError(err);
    }
  }

  /** Registers the number for Cloud API messaging. The PIN goes to Meta only and is never stored. */
  async activateWhatsAppNumber(customerId: string, pin: string, actor: ChannelActorContext) {
    try {
      const number = await this.requireInactiveNumber(customerId);
      await this.metaClient.registerPhoneNumber({ ...number, pin });
      await this.getPrisma().auditLog.create({
        data: {
          customerId,
          actorUserId: actor.userId,
          action: 'CHANNEL_WHATSAPP_NUMBER_ACTIVATE',
          resourceType: 'ChannelAccount',
          resourceId: number.channelId,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
        },
      });
      return { activated: true };
    } catch (err) {
      throw toNumberActivationError(err);
    }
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

    const savedChannel = await prisma.$transaction(async (tx) => {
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

    return savedChannel;
  }

  private deriveTelegramWebhookSecret(channelId: string): string | null {
    return deriveTelegramWebhookSecret(channelId, this.env);
  }

  private resolveTelegramWebhookUrl(channelId: string): string | null {
    const base = this.env.APP_PUBLIC_URL?.trim().replace(/\/+$/, '');
    if (!base || !base.startsWith('https://')) {
      return null;
    }
    return `${base}${this.env.API_PREFIX}/webhooks/telegram/${channelId}`;
  }

  async connectTelegram(
    customerId: string,
    dto: ConnectTelegramDto,
    actor: ChannelActorContext
  ) {
    const prisma = this.getPrisma();

    let profile;
    try {
      profile = await this.telegramClient.getMe(dto.botToken);
    } catch (err) {
      if (err instanceof TelegramBotError) {
        if (err.statusCode === 401 || err.statusCode === 404 || err.telegramErrorCode === 401) {
          throw new BadRequestError('Invalid Telegram bot token');
        }
        throw new BadRequestError(err.message);
      }
      throw new BadRequestError('Failed to validate Telegram bot token');
    }

    const encryptedToken = encryptSecret(dto.botToken, this.env);
    const now = new Date();

    const savedChannel = await prisma.$transaction(async (tx) => {
      const activeOwner = await tx.channelAccount.findFirst({
        where: {
          channelType: 'Telegram',
          phoneOrUsername: profile.username,
          status: 'connected',
        },
        select: { id: true, customerId: true },
      });
      if (activeOwner && activeOwner.customerId !== customerId) {
        throw new ConflictError('This Telegram bot is already connected to another workspace');
      }

      const existing = await tx.channelAccount.findFirst({
        where: { customerId, channelType: 'Telegram' },
        select: { id: true },
      });

      const payload = {
        businessName: profile.firstName,
        phoneOrUsername: profile.username,
        botTokenEncrypted: encryptedToken,
        status: 'connected' as const,
        webhookSubscribed: false,
        lastErrorCode: null,
        lastErrorMessage: null,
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
              channelType: 'Telegram',
              ...payload,
            },
            select: SAFE_CHANNEL_SELECT,
          });

      await tx.auditLog.create({
        data: {
          customerId,
          actorUserId: actor.userId,
          action: 'CHANNEL_TELEGRAM_CONNECT',
          resourceType: 'ChannelAccount',
          resourceId: channel.id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          afterState: {
            channelType: 'Telegram',
            botUsername: profile.username,
            botId: profile.id,
          },
        },
      });

      return channel;
    });

    const webhookUrl = this.resolveTelegramWebhookUrl(savedChannel.id);
    const webhookSecret = this.deriveTelegramWebhookSecret(savedChannel.id);
    if (webhookUrl && webhookSecret) {
      try {
        await this.telegramClient.setWebhook(dto.botToken, webhookUrl, webhookSecret);
        return await prisma.channelAccount.update({
          where: { id: savedChannel.id },
          data: { webhookSubscribed: true, lastErrorCode: null, lastErrorMessage: null },
          select: SAFE_CHANNEL_SELECT,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Telegram webhook registration failed';
        return await prisma.channelAccount.update({
          where: { id: savedChannel.id },
          data: {
            webhookSubscribed: false,
            lastErrorCode: 'WEBHOOK_SETUP_FAILED',
            lastErrorMessage: msg.slice(0, 255),
          },
          select: SAFE_CHANNEL_SELECT,
        });
      }
    }

    return savedChannel;
  }

  async disconnectTelegram(
    customerId: string,
    dto: DisconnectTelegramDto,
    actor: ChannelActorContext
  ) {
    const prisma = this.getPrisma();
    const existing = await prisma.channelAccount.findFirst({
      where: {
        customerId,
        channelType: 'Telegram',
        ...(dto.channelAccountId ? { id: dto.channelAccountId } : {}),
      },
      select: { id: true, botTokenEncrypted: true },
    });

    if (!existing) {
      throw new NotFoundError('Telegram channel account not found');
    }

    if (existing.botTokenEncrypted) {
      try {
        const token = decryptSecret(existing.botTokenEncrypted, this.env);
        if (token) {
          await this.telegramClient.deleteWebhook(token).catch(() => {});
        }
      } catch {
        // Proceed with local disconnect even if token decryption or deleteWebhook fails
      }
    }

    return prisma.$transaction(async (tx) => {
      const updated = await tx.channelAccount.update({
        where: { id: existing.id },
        data: {
          status: 'disconnected',
          webhookSubscribed: false,
          botTokenEncrypted: null,
        },
        select: SAFE_CHANNEL_SELECT,
      });

      await tx.auditLog.create({
        data: {
          customerId,
          actorUserId: actor.userId,
          action: 'CHANNEL_TELEGRAM_DISCONNECT',
          resourceType: 'ChannelAccount',
          resourceId: updated.id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
        },
      });

      return updated;
    });
  }

  async listTelegramSubscribers(customerId: string) {
    const prisma = this.getPrisma();

    const [conversations, contacts] = await Promise.all([
      prisma.conversation.findMany({
        where: { customerId, channel: 'Telegram' },
        select: {
          id: true,
          externalContactId: true,
          optedOut: true,
          lastInboundAt: true,
          lastMessageAt: true,
          lead: { select: { name: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 1000,
      }),
      prisma.contact.findMany({
        where: { customerId, channel: 'Telegram', deletedAt: null },
        select: {
          id: true,
          name: true,
          phone: true,
          consentStatus: true,
          lastContactedAt: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 1000,
      }),
    ]);

    const contactByChatId = new Map<
      string,
      { id: string; name: string; consentStatus: string; lastContactedAt: Date | null }
    >();
    const optedOutChatIds = new Set<string>();

    for (const ct of contacts) {
      const chatId = ct.phone.replace(/^tg:/i, '').trim();
      if (!chatId) continue;
      if (ct.consentStatus === 'Opted_Out') {
        optedOutChatIds.add(chatId);
      }
      if (!contactByChatId.has(chatId)) {
        contactByChatId.set(chatId, {
          id: ct.id,
          name: ct.name,
          consentStatus: ct.consentStatus,
          lastContactedAt: ct.lastContactedAt,
        });
      }
    }

    const subscribersByChatId = new Map<
      string,
      {
        chatId: string;
        name: string;
        conversationId: string | null;
        contactId: string | null;
        consentStatus: string;
        lastActiveAt: Date | null;
      }
    >();

    for (const conv of conversations) {
      const chatId = conv.externalContactId.replace(/^tg:/i, '').trim();
      if (!chatId) continue;
      if (conv.optedOut) {
        optedOutChatIds.add(chatId);
        continue;
      }
      if (optedOutChatIds.has(chatId)) continue;

      const ct = contactByChatId.get(chatId);
      subscribersByChatId.set(chatId, {
        chatId,
        name: ct?.name || conv.lead?.name || `Telegram User (${chatId})`,
        conversationId: conv.id,
        contactId: ct?.id ?? null,
        consentStatus: ct?.consentStatus ?? 'Opted_In',
        lastActiveAt: conv.lastInboundAt || conv.lastMessageAt || ct?.lastContactedAt || null,
      });
    }

    for (const [chatId, ct] of contactByChatId.entries()) {
      if (optedOutChatIds.has(chatId) || subscribersByChatId.has(chatId)) continue;
      if (ct.consentStatus !== 'Opted_In') continue;
      subscribersByChatId.set(chatId, {
        chatId,
        name: ct.name,
        conversationId: null,
        contactId: ct.id,
        consentStatus: ct.consentStatus,
        lastActiveAt: ct.lastContactedAt,
      });
    }

    return Array.from(subscribersByChatId.values());
  }
}
