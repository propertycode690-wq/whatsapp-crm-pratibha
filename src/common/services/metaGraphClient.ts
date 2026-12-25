import crypto from 'node:crypto';
import { DEFAULT_META_GRAPH_API_VERSION, getEnv, type AppEnv } from '../../config/env';
import { isWhatsAppUserId, normalizeWhatsAppRecipient } from '../utils/whatsappRecipient';

export interface SendWhatsAppMessageParams {
  phoneNumberId: string;
  /** WABA that pays for and owns the message; needed when the number belongs to several accounts. */
  messagingAccountId?: string | null;
  accessToken: string;
  /** Phone number, or the business-scoped user ID of someone who hides their number. */
  to: string;
  type: 'text' | 'image' | 'document' | 'template';
  body?: string;
  mediaUrl?: string | null;
  templateName?: string;
  templateLanguage?: string;
  templateComponents?: unknown[];
}

export interface SubmitWhatsAppTemplateParams {
  wabaId: string;
  accessToken: string;
  name: string;
  category: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
  language: string;
  components: unknown[];
}

export interface MetaTemplateSummary {
  id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  rejected_reason?: string;
  components?: Array<{
    type: string;
    format?: string;
    text?: string;
    buttons?: unknown[];
    example?: { body_text?: unknown[][] };
  }>;
}

export class MetaGraphError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly metaCode?: number,
    public readonly retryAfterSec?: number,
    /** Meta's end-user explanation (error_user_msg), when it gives one */
    public readonly userMessage?: string
  ) {
    super(message);
    this.name = 'MetaGraphError';
  }
}

export { normalizeWhatsAppRecipient };

export interface MetaLeadGenDetails {
  id: string;
  created_time?: string;
  field_data?: Array<{ name: string; values: string[] }>;
  ad_id?: string;
  ad_name?: string;
  adset_id?: string;
  adset_name?: string;
  campaign_id?: string;
  campaign_name?: string;
  form_id?: string;
  platform?: string;
}

export interface MetaPhoneNumberSummary {
  id: string;
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
  messaging_limit_tier?: string;
  is_on_biz_app?: boolean;
  platform_type?: string;
  status?: string;
  code_verification_status?: string;
}

export interface MetaWabaDetails {
  id: string;
  name?: string;
  owner_business_info?: {
    id?: string;
    name?: string;
  };
}

export interface MetaMediaInfo {
  id: string;
  url: string;
  mime_type?: string;
  sha256?: string;
  file_size?: number;
}

export interface MetaPageSummary {
  id: string;
  name: string;
  access_token?: string;
  tasks?: string[];
  instagram_business_account?: {
    id: string;
    username?: string;
  };
}

export interface MetaLeadFormSummary {
  id: string;
  name: string;
  status?: string;
  leads_count?: number;
}

export interface MetaDebugTokenData {
  app_id?: string;
  type?: string;
  is_valid?: boolean;
  expires_at?: number;
  user_id?: string;
  scopes?: string[];
  granular_scopes?: Array<{ scope: string; target_ids?: string[] }>;
}

export interface MetaAdInsightAction {
  action_type: string;
  value?: string;
}

export interface MetaAdInsightRow {
  campaign_id?: string;
  campaign_name?: string;
  spend?: string;
  impressions?: string;
  clicks?: string;
  actions?: MetaAdInsightAction[];
  date_start?: string;
  date_stop?: string;
}

export interface MetaAdCampaignSummary {
  id: string;
  name: string;
  status: string;
  effective_status?: string;
  daily_budget?: string;
  lifetime_budget?: string;
  insights?: { data?: MetaAdInsightRow[] };
}

export function extractMetaLeadCount(actions?: MetaAdInsightAction[]): number {
  if (!Array.isArray(actions) || actions.length === 0) return 0;
  const byType = new Map<string, number>();
  for (const action of actions) {
    const val = Number(action.value ?? 0);
    if (Number.isFinite(val) && val > 0) {
      byType.set(action.action_type, (byType.get(action.action_type) ?? 0) + val);
    }
  }
  if (byType.has('lead')) return byType.get('lead') ?? 0;
  if (byType.has('onsite_conversion.lead_grouped')) {
    return byType.get('onsite_conversion.lead_grouped') ?? 0;
  }
  return byType.get('offsite_conversion.fb_pixel_lead') ?? 0;
}

export class MetaGraphClient {
  private readonly apiVersion: string;
  private readonly env: AppEnv;

  constructor(
    env: AppEnv = getEnv(),
    private readonly fetchImpl: typeof fetch = fetch
  ) {
    this.env = env;
    this.apiVersion = env.META_GRAPH_API_VERSION || DEFAULT_META_GRAPH_API_VERSION;
  }

  private buildUrl(path: string): string {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    return `https://graph.facebook.com/${this.apiVersion}${cleanPath}`;
  }

  private isNonRetryableMetaError(status: number, errorCode?: number): boolean {
    if (status === 400 || status === 401 || status === 403 || status === 404) {
      return true;
    }
    // 190 = invalid/expired OAuth token; 10/200/294 = permission errors
    if (errorCode !== undefined && [10, 190, 200, 294].includes(errorCode)) {
      return true;
    }
    return false;
  }

  private async sleepMs(ms: number): Promise<void> {
    if (ms <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async requestJson<T>(
    url: string,
    accessToken: string,
    init: RequestInit = {}
  ): Promise<T> {
    const method = (init.method || 'GET').toUpperCase();
    const maxAttempts = method === 'GET' ? 3 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const response = await this.fetchImpl(url, {
        ...init,
        signal: init.signal ?? AbortSignal.timeout(15000),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          ...(init.headers || {}),
        },
      });

      const data = (await response.json().catch(() => ({}))) as {
        error?: { message?: string; code?: number; error_user_msg?: string };
      } & T;

      if (response.ok) {
        return data;
      }

      const retryHeader = response.headers?.get?.('retry-after');
      const parsedRetry = retryHeader ? Number.parseInt(retryHeader, 10) : Number.NaN;
      const retryAfterSeconds =
        Number.isFinite(parsedRetry) && parsedRetry > 0 ? parsedRetry : undefined;
      const errorCode = data?.error?.code;
      const isTransient =
        (response.status === 429 || response.status >= 500) &&
        !this.isNonRetryableMetaError(response.status, errorCode);

      if (isTransient && attempt < maxAttempts) {
        const delayMs =
          this.env.NODE_ENV === 'test'
            ? 5
            : Math.min((retryAfterSeconds ?? 0) * 1000 || 400 * 2 ** (attempt - 1), 5000);
        await this.sleepMs(delayMs);
        continue;
      }

      throw new MetaGraphError(
        data?.error?.message || `Meta Graph API error (${response.status})`,
        response.status,
        errorCode,
        retryAfterSeconds,
        data?.error?.error_user_msg
      );
    }

    throw new MetaGraphError('Meta Graph API request exhausted retries', 502);
  }

  async sendWhatsAppMessage(
    params: SendWhatsAppMessageParams
  ): Promise<{ externalMessageId: string; raw: unknown }> {
    const to = normalizeWhatsAppRecipient(params.to);
    if (!to) {
      throw new MetaGraphError('Invalid WhatsApp recipient phone number', 400);
    }

    const recipient = isWhatsAppUserId(to) ? { recipient: to } : { to };
    let payload: Record<string, unknown>;

    if (params.type === 'template') {
      payload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        ...recipient,
        type: 'template',
        template: {
          name: params.templateName,
          language: { code: params.templateLanguage || 'en_US' },
          ...(Array.isArray(params.templateComponents) && params.templateComponents.length > 0
            ? { components: params.templateComponents }
            : {}),
        },
      };
    } else if (params.type === 'image' && params.mediaUrl) {
      const proxyMatch = params.mediaUrl.match(/\/conversations\/media\/([^/?#]+)$/);
      const mediaObj = proxyMatch?.[1]
        ? { id: decodeURIComponent(proxyMatch[1]) }
        : { link: params.mediaUrl };
      payload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        ...recipient,
        type: 'image',
        image: {
          ...mediaObj,
          ...(params.body ? { caption: params.body } : {}),
        },
      };
    } else if (params.type === 'document' && params.mediaUrl) {
      const proxyMatch = params.mediaUrl.match(/\/conversations\/media\/([^/?#]+)$/);
      const mediaObj = proxyMatch?.[1]
        ? { id: decodeURIComponent(proxyMatch[1]) }
        : { link: params.mediaUrl };
      payload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        ...recipient,
        type: 'document',
        document: {
          ...mediaObj,
          ...(params.body ? { caption: params.body } : {}),
        },
      };
    } else {
      payload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        ...recipient,
        type: 'text',
        text: {
          preview_url: false,
          body: params.body || '',
        },
      };
    }

    // Without this Meta picks an account itself and may bill, or reject, the wrong one
    if (params.messagingAccountId) {
      payload.messaging_account_id = params.messagingAccountId;
    }

    const res = await this.requestJson<{ messages?: Array<{ id?: string }> }>(
      this.buildUrl(`/${params.phoneNumberId}/messages`),
      params.accessToken,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );

    const externalMessageId = res.messages?.[0]?.id;
    if (!externalMessageId) {
      throw new MetaGraphError('Meta Graph API did not return a message ID', 502);
    }

    return { externalMessageId, raw: res };
  }

  async submitWhatsAppTemplate(
    params: SubmitWhatsAppTemplateParams
  ): Promise<{ externalTemplateId: string; status: string }> {
    const res = await this.requestJson<{ id?: string; status?: string }>(
      this.buildUrl(`/${params.wabaId}/message_templates`),
      params.accessToken,
      {
        method: 'POST',
        body: JSON.stringify({
          name: params.name,
          category: params.category,
          language: params.language,
          components: params.components,
        }),
      }
    );

    if (!res.id) {
      throw new MetaGraphError('Meta Graph API did not return a template ID', 502);
    }

    return {
      externalTemplateId: res.id,
      status: res.status || 'PENDING',
    };
  }

  async getWhatsAppTemplate(params: {
    templateId: string;
    accessToken: string;
  }): Promise<MetaTemplateSummary> {
    return this.requestJson<MetaTemplateSummary>(
      this.buildUrl(
        `/${encodeURIComponent(params.templateId)}?fields=id,name,language,status,category,components,rejected_reason`
      ),
      params.accessToken,
      { method: 'GET' }
    );
  }

  /** Meta replaces every component on edit, so `components` must be the complete set. */
  async editWhatsAppTemplate(params: {
    templateId: string;
    accessToken: string;
    category?: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
    components: unknown[];
  }): Promise<void> {
    const res = await this.requestJson<{ success?: boolean }>(
      this.buildUrl(`/${encodeURIComponent(params.templateId)}`),
      params.accessToken,
      {
        method: 'POST',
        body: JSON.stringify({
          ...(params.category ? { category: params.category } : {}),
          components: params.components,
        }),
      }
    );
    if (res.success === false) {
      throw new MetaGraphError('Meta did not accept the template edit', 502);
    }
  }

  /** hsm_id limits the delete to one language; name alone would delete every language. */
  async deleteWhatsAppTemplate(params: {
    wabaId: string;
    accessToken: string;
    templateId: string;
    name: string;
  }): Promise<void> {
    const query = new URLSearchParams({ hsm_id: params.templateId, name: params.name });
    const res = await this.requestJson<{ success?: boolean }>(
      this.buildUrl(`/${params.wabaId}/message_templates?${query.toString()}`),
      params.accessToken,
      { method: 'DELETE' }
    );
    if (res.success === false) {
      throw new MetaGraphError('Meta did not delete the template', 502);
    }
  }

  async listWhatsAppTemplates(params: {
    wabaId: string;
    accessToken: string;
  }): Promise<MetaTemplateSummary[]> {
    const allTemplates: MetaTemplateSummary[] = [];
    let nextUrl: string | undefined = this.buildUrl(
      `/${params.wabaId}/message_templates?fields=id,name,language,status,category,components,rejected_reason&limit=100`
    );
    let pageCount = 0;
    const maxPages = 50;

    while (nextUrl && pageCount < maxPages) {
      let res: { data?: MetaTemplateSummary[]; paging?: { next?: string } };
      try {
        res = await this.requestJson<{ data?: MetaTemplateSummary[]; paging?: { next?: string } }>(
          nextUrl,
          params.accessToken,
          { method: 'GET' }
        );
      } catch (err) {
        if (pageCount === 0) {
          throw err;
        }
        break;
      }
      if (Array.isArray(res.data)) {
        allTemplates.push(...res.data);
      }
      const candidateNext = res.paging?.next;
      nextUrl =
        typeof candidateNext === 'string' && candidateNext.startsWith('https://')
          ? candidateNext
          : undefined;
      pageCount += 1;
    }

    return allTemplates;
  }

  private async requestPublicJson<T>(url: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchImpl(url, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(15000),
      headers: {
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
    });

    const data = (await response.json().catch(() => ({}))) as {
      error?: { message?: string; code?: number };
    } & T;

    if (!response.ok) {
      const retryHeader = response.headers?.get?.('retry-after');
      const parsedRetry = retryHeader ? Number.parseInt(retryHeader, 10) : Number.NaN;
      throw new MetaGraphError(
        data?.error?.message || `Meta Graph API error (${response.status})`,
        response.status,
        data?.error?.code,
        Number.isFinite(parsedRetry) && parsedRetry > 0 ? parsedRetry : undefined
      );
    }

    return data;
  }

  private requireAppCredentials(): { appId: string; appSecret: string } {
    const appId = this.env.META_APP_ID;
    const appSecret = this.env.META_APP_SECRET;
    if (!appId || !appSecret) {
      throw new MetaGraphError(
        'Central Meta App credentials (META_APP_ID and META_APP_SECRET) are not configured on the server.',
        503
      );
    }
    return { appId, appSecret };
  }

  async exchangeOAuthCode(params: {
    code: string;
    redirectUri?: string;
    allowEnvRedirectFallback?: boolean;
  }): Promise<{ access_token: string; token_type?: string; expires_in?: number }> {
    const { appId, appSecret } = this.requireAppCredentials();
    const search = new URLSearchParams({
      client_id: appId,
      client_secret: appSecret,
      code: params.code,
    });
    const effectiveRedirect =
      params.redirectUri ||
      (params.allowEnvRedirectFallback ? this.env.META_OAUTH_REDIRECT_URI : undefined);
    if (effectiveRedirect) {
      search.set('redirect_uri', effectiveRedirect);
    }
    const res = await this.requestPublicJson<{
      access_token?: string;
      token_type?: string;
      expires_in?: number;
    }>(this.buildUrl(`/oauth/access_token?${search.toString()}`), { method: 'GET' });
    if (!res.access_token) {
      throw new MetaGraphError('Meta OAuth code exchange did not return an access token', 502);
    }
    return {
      access_token: res.access_token,
      token_type: res.token_type,
      expires_in: res.expires_in,
    };
  }

  async exchangeLongLivedToken(params: {
    accessToken: string;
  }): Promise<{ access_token: string; token_type?: string; expires_in?: number }> {
    const { appId, appSecret } = this.requireAppCredentials();
    const search = new URLSearchParams({
      grant_type: 'fb_exchange_token',
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: params.accessToken,
    });
    const res = await this.requestPublicJson<{
      access_token?: string;
      token_type?: string;
      expires_in?: number;
    }>(this.buildUrl(`/oauth/access_token?${search.toString()}`), { method: 'GET' });
    if (!res.access_token) {
      throw new MetaGraphError('Meta long-lived token exchange did not return an access token', 502);
    }
    return {
      access_token: res.access_token,
      token_type: res.token_type,
      expires_in: res.expires_in,
    };
  }

  async debugToken(params: { inputToken: string }): Promise<MetaDebugTokenData> {
    const { appId, appSecret } = this.requireAppCredentials();
    const search = new URLSearchParams({
      input_token: params.inputToken,
      access_token: `${appId}|${appSecret}`,
    });
    const res = await this.requestPublicJson<{ data?: MetaDebugTokenData }>(
      this.buildUrl(`/debug_token?${search.toString()}`),
      { method: 'GET' }
    );
    return res.data || {};
  }

  async getWabaPhoneNumbers(params: {
    wabaId: string;
    accessToken: string;
  }): Promise<MetaPhoneNumberSummary[]> {
    const res = await this.requestJson<{ data?: MetaPhoneNumberSummary[] }>(
      this.buildUrl(
        `/${params.wabaId}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating,messaging_limit_tier,is_on_biz_app,platform_type,status`
      ),
      params.accessToken,
      { method: 'GET' }
    );
    return Array.isArray(res.data) ? res.data : [];
  }

  async getPhoneNumberRegistration(params: {
    phoneNumberId: string;
    accessToken: string;
  }): Promise<MetaPhoneNumberSummary> {
    return this.requestJson<MetaPhoneNumberSummary>(
      this.buildUrl(
        `/${params.phoneNumberId}?fields=id,display_phone_number,status,code_verification_status,is_on_biz_app`
      ),
      params.accessToken,
      { method: 'GET' }
    );
  }

  private async postPhoneNumberAction(
    params: { phoneNumberId: string; accessToken: string },
    action: 'request_code' | 'verify_code' | 'register',
    body: Record<string, string>
  ): Promise<void> {
    const res = await this.requestJson<{ success?: boolean }>(
      this.buildUrl(`/${params.phoneNumberId}/${action}`),
      params.accessToken,
      {
        method: 'POST',
        body: JSON.stringify(body),
        // Registering can take far longer than other calls, and cutting it off can leave it half done
        ...(action === 'register' ? { signal: AbortSignal.timeout(120_000) } : {}),
      }
    );
    if (res.success === false) {
      throw new MetaGraphError('Meta did not accept the request', 502);
    }
  }

  async requestPhoneNumberCode(params: {
    phoneNumberId: string;
    accessToken: string;
    method: 'SMS' | 'VOICE';
  }): Promise<void> {
    await this.postPhoneNumberAction(params, 'request_code', {
      code_method: params.method,
      language: 'en_US',
    });
  }

  async verifyPhoneNumberCode(params: {
    phoneNumberId: string;
    accessToken: string;
    code: string;
  }): Promise<void> {
    await this.postPhoneNumberAction(params, 'verify_code', { code: params.code });
  }

  async registerPhoneNumber(params: {
    phoneNumberId: string;
    accessToken: string;
    pin: string;
  }): Promise<void> {
    await this.postPhoneNumberAction(params, 'register', {
      messaging_product: 'whatsapp',
      pin: params.pin,
    });
  }

  async getWabaDetails(params: {
    wabaId: string;
    accessToken: string;
  }): Promise<MetaWabaDetails> {
    return this.requestJson<MetaWabaDetails>(
      this.buildUrl(`/${params.wabaId}?fields=id,name,owner_business_info`),
      params.accessToken,
      { method: 'GET' }
    );
  }

  async subscribeWabaWebhook(params: {
    wabaId: string;
    accessToken: string;
  }): Promise<{ success: boolean }> {
    const res = await this.requestJson<{ success?: boolean }>(
      this.buildUrl(`/${params.wabaId}/subscribed_apps`),
      params.accessToken,
      { method: 'POST' }
    );
    return { success: Boolean(res.success ?? true) };
  }

  async unsubscribeWabaWebhook(params: {
    wabaId: string;
    accessToken: string;
  }): Promise<{ success: boolean }> {
    const res = await this.requestJson<{ success?: boolean }>(
      this.buildUrl(`/${params.wabaId}/subscribed_apps`),
      params.accessToken,
      { method: 'DELETE' }
    );
    return { success: Boolean(res.success ?? true) };
  }

  async requestCoexistenceSync(params: {
    phoneNumberId: string;
    accessToken: string;
    syncType: 'smb_app_state_sync' | 'history';
  }): Promise<{ requestId?: string; raw: unknown }> {
    const res = await this.requestJson<{ request_id?: string }>(
      this.buildUrl(`/${params.phoneNumberId}/smb_app_data`),
      params.accessToken,
      {
        method: 'POST',
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          sync_type: params.syncType,
        }),
      }
    );
    return { requestId: res.request_id, raw: res };
  }

  async getWhatsAppMediaInfo(params: {
    mediaId: string;
    accessToken: string;
  }): Promise<MetaMediaInfo> {
    const res = await this.requestJson<MetaMediaInfo>(
      this.buildUrl(`/${encodeURIComponent(params.mediaId)}`),
      params.accessToken,
      { method: 'GET' }
    );
    if (!res.url) {
      throw new MetaGraphError('Meta Graph API did not return a media download URL', 502);
    }
    return res;
  }

  async downloadWhatsAppMedia(params: {
    mediaUrl: string;
    accessToken: string;
  }): Promise<{ buffer: Buffer; contentType: string }> {
    const response = await this.fetchImpl(params.mediaUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(20000),
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
      },
    });
    if (!response.ok) {
      throw new MetaGraphError(`Failed to download Meta media (${response.status})`, response.status);
    }
    const arrayBuf = await response.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuf),
      contentType: response.headers.get('content-type') || 'application/octet-stream',
    };
  }

  async uploadWhatsAppMedia(params: {
    phoneNumberId: string;
    accessToken: string;
    fileBuffer: Buffer;
    mimeType: string;
    fileName: string;
  }): Promise<{ mediaId: string }> {
    const formData = new FormData();
    formData.append('messaging_product', 'whatsapp');
    formData.append('type', params.mimeType);
    formData.append(
      'file',
      new Blob([new Uint8Array(params.fileBuffer)], { type: params.mimeType }),
      params.fileName
    );

    const response = await this.fetchImpl(this.buildUrl(`/${params.phoneNumberId}/media`), {
      method: 'POST',
      signal: AbortSignal.timeout(20000),
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
      },
      body: formData,
    });
    const data = (await response.json().catch(() => ({}))) as {
      id?: string;
      error?: { message?: string; code?: number };
    };
    if (!response.ok || !data.id) {
      throw new MetaGraphError(
        data?.error?.message || `Meta media upload error (${response.status})`,
        response.status,
        data?.error?.code
      );
    }
    return { mediaId: data.id };
  }

  async verifyManualPhoneToken(params: {
    phoneNumberId: string;
    accessToken: string;
  }): Promise<MetaPhoneNumberSummary> {
    return this.requestJson<MetaPhoneNumberSummary>(
      this.buildUrl(`/${params.phoneNumberId}?fields=id,display_phone_number,verified_name,quality_rating`),
      params.accessToken,
      { method: 'GET' }
    );
  }

  async listUserPages(params: { accessToken: string }): Promise<MetaPageSummary[]> {
    const res = await this.requestJson<{ data?: MetaPageSummary[] }>(
      this.buildUrl('/me/accounts?fields=id,name,access_token,tasks,instagram_business_account{id,username}'),
      params.accessToken,
      { method: 'GET' }
    );
    return Array.isArray(res.data) ? res.data : [];
  }

  async getTokenPermissions(params: {
    accessToken: string;
  }): Promise<Array<{ permission: string; status: string }>> {
    const res = await this.requestJson<{
      data?: Array<{ permission?: string; status?: string }>;
    }>(this.buildUrl('/me/permissions'), params.accessToken, { method: 'GET' });
    return Array.isArray(res.data)
      ? res.data
          .filter((p) => typeof p.permission === 'string' && typeof p.status === 'string')
          .map((p) => ({ permission: p.permission!, status: p.status! }))
      : [];
  }

  async getTokenDebugInfo(params: { inputToken: string }): Promise<{
    isValid: boolean;
    expiresAt: number | null;
    scopes: string[];
  } | null> {
    const appId = this.env.META_APP_ID;
    const appSecret = this.env.META_APP_SECRET;
    if (!appId || !appSecret) return null;
    const appAccessToken = `${appId}|${appSecret}`;
    const res = await this.requestJson<{
      data?: {
        is_valid?: boolean;
        expires_at?: number;
        data_access_expires_at?: number;
        scopes?: string[];
      };
    }>(
      this.buildUrl(`/debug_token?input_token=${encodeURIComponent(params.inputToken)}`),
      appAccessToken,
      { method: 'GET' }
    );
    const d = res.data;
    if (!d) return null;
    const rawExp = d.expires_at && d.expires_at > 0 ? d.expires_at : d.data_access_expires_at ?? null;
    return {
      isValid: Boolean(d.is_valid),
      expiresAt: rawExp && rawExp > 0 ? rawExp * 1000 : null,
      scopes: Array.isArray(d.scopes) ? d.scopes : [],
    };
  }

  async subscribePageLeadgen(params: {
    pageId: string;
    pageAccessToken: string;
  }): Promise<{ success: boolean }> {
    const res = await this.requestJson<{ success?: boolean }>(
      this.buildUrl(`/${params.pageId}/subscribed_apps?subscribed_fields=leadgen`),
      params.pageAccessToken,
      { method: 'POST' }
    );
    return { success: Boolean(res.success ?? true) };
  }

  async getPageSubscribedApps(params: {
    pageId: string;
    pageAccessToken: string;
  }): Promise<Array<{ id?: string; name?: string; subscribed_fields?: string[] }>> {
    const res = await this.requestJson<{
      data?: Array<{ id?: string; name?: string; subscribed_fields?: string[] }>;
    }>(this.buildUrl(`/${params.pageId}/subscribed_apps`), params.pageAccessToken, { method: 'GET' });
    return Array.isArray(res.data) ? res.data : [];
  }

  async listPageLeadForms(params: {
    pageId: string;
    pageAccessToken: string;
  }): Promise<MetaLeadFormSummary[]> {
    const res = await this.requestJson<{ data?: MetaLeadFormSummary[] }>(
      this.buildUrl(`/${params.pageId}/leadgen_forms?fields=id,name,status,leads_count&limit=50`),
      params.pageAccessToken,
      { method: 'GET' }
    );
    return Array.isArray(res.data) ? res.data : [];
  }

  async fetchMetaLeadGenDetails(params: {
    leadgenId: string;
    accessToken: string;
  }): Promise<MetaLeadGenDetails> {
    try {
      return await this.requestJson<MetaLeadGenDetails>(
        this.buildUrl(
          `/${params.leadgenId}?fields=id,created_time,field_data,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,platform`
        ),
        params.accessToken,
        { method: 'GET' }
      );
    } catch (err) {
      // Fallback if ads_read / optional campaign fields are not granted yet
      if (err instanceof MetaGraphError && (err.statusCode === 400 || err.statusCode === 403)) {
        return this.requestJson<MetaLeadGenDetails>(
          this.buildUrl(`/${params.leadgenId}?fields=id,created_time,field_data,ad_id,form_id,platform`),
          params.accessToken,
          { method: 'GET' }
        );
      }
      throw err;
    }
  }

  async replyToInstagramComment(params: {
    commentId: string;
    message: string;
    pageAccessToken: string;
  }): Promise<{ id?: string }> {
    return this.requestJson<{ id?: string }>(
      this.buildUrl(`/${params.commentId}/replies`),
      params.pageAccessToken,
      {
        method: 'POST',
        body: JSON.stringify({ message: params.message }),
      }
    );
  }

  async sendInstagramPrivateReply(params: {
    igAccountId: string;
    commentId: string;
    message: string;
    pageAccessToken: string;
  }): Promise<{ recipient_id?: string; message_id?: string }> {
    return this.requestJson<{ recipient_id?: string; message_id?: string }>(
      this.buildUrl(`/${params.igAccountId}/messages`),
      params.pageAccessToken,
      {
        method: 'POST',
        body: JSON.stringify({
          recipient: { comment_id: params.commentId },
          message: { text: params.message },
        }),
      }
    );
  }

  /** Instagram DM reply to a user who messaged the business (standard 24h messaging window). */
  async sendInstagramDirectMessage(params: {
    igAccountId: string;
    recipientId: string;
    message: string;
    pageAccessToken: string;
  }): Promise<{ recipient_id?: string; message_id?: string }> {
    return this.requestJson<{ recipient_id?: string; message_id?: string }>(
      this.buildUrl(`/${params.igAccountId}/messages`),
      params.pageAccessToken,
      {
        method: 'POST',
        body: JSON.stringify({
          recipient: { id: params.recipientId },
          message: { text: params.message },
        }),
      }
    );
  }

  async getAdAccounts(params: {
    accessToken: string;
  }): Promise<Array<{ id: string; account_id: string; name?: string; currency?: string; account_status?: number }>> {
    const res = await this.requestJson<{
      data?: Array<{ id: string; account_id: string; name?: string; currency?: string; account_status?: number }>;
    }>(
      this.buildUrl('/me/adaccounts?fields=id,account_id,name,currency,account_status&limit=50'),
      params.accessToken,
      { method: 'GET' }
    );
    return Array.isArray(res.data) ? res.data : [];
  }

  private async requestPaginated<T>(
    initialUrl: string,
    accessToken: string,
    maxPages = 10
  ): Promise<T[]> {
    const rows: T[] = [];
    let nextUrl: string | undefined = initialUrl;
    let page = 0;

    while (nextUrl && page < maxPages) {
      const res: { data?: T[]; paging?: { next?: string } } = await this.requestJson<{
        data?: T[];
        paging?: { next?: string };
      }>(nextUrl, accessToken, { method: 'GET' });
      if (Array.isArray(res.data)) {
        rows.push(...res.data);
      }
      nextUrl = typeof res.paging?.next === 'string' && res.paging.next.length > 0
        ? res.paging.next
        : undefined;
      page += 1;
    }

    return rows;
  }

  async getAdCampaignsWithInsights(params: {
    adAccountId: string;
    accessToken: string;
    datePreset?: string;
    since?: string;
    until?: string;
  }): Promise<MetaAdCampaignSummary[]> {
    const cleanId = params.adAccountId.startsWith('act_')
      ? params.adAccountId
      : `act_${params.adAccountId}`;

    const insightQualifier =
      params.since && params.until
        ? `insights.time_range(${JSON.stringify({ since: params.since, until: params.until })})`
        : `insights.date_preset(${params.datePreset || 'last_30d'})`;

    return this.requestPaginated<MetaAdCampaignSummary>(
      this.buildUrl(
        `/${cleanId}/campaigns?fields=id,name,status,effective_status,daily_budget,lifetime_budget,${insightQualifier}{spend,impressions,clicks,actions,date_start,date_stop}&limit=50`
      ),
      params.accessToken
    );
  }

  async getAdCampaignInsights(params: {
    adAccountId: string;
    accessToken: string;
    datePreset?: string;
    since?: string;
    until?: string;
  }): Promise<MetaAdInsightRow[]> {
    const cleanId = params.adAccountId.startsWith('act_')
      ? params.adAccountId
      : `act_${params.adAccountId}`;
    const query = new URLSearchParams({
      level: 'campaign',
      fields: 'campaign_id,campaign_name,spend,impressions,clicks,actions,date_start,date_stop',
      limit: '100',
    });
    if (params.since && params.until) {
      query.set('time_range', JSON.stringify({ since: params.since, until: params.until }));
    } else {
      query.set('date_preset', params.datePreset || 'last_30d');
    }
    return this.requestPaginated<MetaAdInsightRow>(
      this.buildUrl(`/${cleanId}/insights?${query.toString()}`),
      params.accessToken
    );
  }

  async updateAdCampaign(params: {
    campaignId: string;
    accessToken: string;
    status?: 'ACTIVE' | 'PAUSED';
    dailyBudgetCents?: number;
  }): Promise<{ success?: boolean }> {
    const payload: Record<string, unknown> = {};
    if (params.status) payload.status = params.status;
    if (params.dailyBudgetCents !== undefined) {
      payload.daily_budget = Math.round(params.dailyBudgetCents);
    }
    return this.requestJson<{ success?: boolean }>(
      this.buildUrl(`/${params.campaignId}`),
      params.accessToken,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  }

  async sendConversionEvent(params: {
    pixelId: string;
    accessToken: string;
    eventName: string;
    eventTime: number;
    eventId: string;
    actionSource?: 'business_messaging' | 'website' | 'system_generated';
    phone?: string;
    email?: string;
    ctwaClid?: string;
    customData?: Record<string, unknown>;
  }): Promise<{ events_received?: number; fbtrace_id?: string }> {
    const hashSha256 = (val: string) =>
      crypto.createHash('sha256').update(val.trim().toLowerCase()).digest('hex');

    const userData: Record<string, unknown> = {};
    if (params.phone) {
      const digits = params.phone.replace(/\D/g, '');
      if (digits) userData.ph = [hashSha256(digits)];
    }
    if (params.email) {
      userData.em = [hashSha256(params.email)];
    }
    if (params.ctwaClid) {
      userData.ctwa_clid = params.ctwaClid;
    }

    return this.requestJson<{ events_received?: number; fbtrace_id?: string }>(
      this.buildUrl(`/${encodeURIComponent(params.pixelId)}/events`),
      params.accessToken,
      {
        method: 'POST',
        body: JSON.stringify({
          data: [
            {
              event_name: params.eventName,
              event_time: params.eventTime,
              event_id: params.eventId,
              action_source: params.actionSource ?? 'business_messaging',
              user_data: userData,
              ...(params.customData ? { custom_data: params.customData } : {}),
            },
          ],
        }),
      }
    );
  }
}

