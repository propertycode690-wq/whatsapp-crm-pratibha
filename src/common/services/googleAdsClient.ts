import type { AppEnv } from '../../config/env';

export class GoogleAdsError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly googleErrorCode?: string
  ) {
    super(message);
    this.name = 'GoogleAdsError';
  }
}

export interface GoogleAdsCampaignMetric {
  id: string;
  name: string;
  status: string;
  dailyBudget: number;
  budgetResourceName?: string;
  spent: number;
  impressions: number;
  clicks: number;
}

export interface GoogleOAuthTokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

export const GOOGLE_ADS_OAUTH_SCOPE = 'https://www.googleapis.com/auth/adwords';

export class GoogleAdsClient {
  private readonly apiBase = 'https://googleads.googleapis.com/v18';

  constructor(
    private readonly env: AppEnv,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  buildOAuthUrl(params: { clientId: string; redirectUri: string; state: string }): string {
    const query = new URLSearchParams({
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      response_type: 'code',
      scope: GOOGLE_ADS_OAUTH_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state: params.state,
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${query.toString()}`;
  }

  async exchangeOAuthCode(params: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  }): Promise<GoogleOAuthTokens> {
    const res = await this.fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: params.code,
        client_id: params.clientId,
        client_secret: params.clientSecret,
        redirect_uri: params.redirectUri,
        grant_type: 'authorization_code',
      }).toString(),
    });
    const data = (await res.json().catch(() => ({}))) as GoogleOAuthTokens & {
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !data.access_token) {
      throw new GoogleAdsError(
        data.error_description || data.error || 'Failed to exchange Google Ads OAuth code',
        res.status || 400,
        data.error
      );
    }
    return data;
  }

  async refreshAccessToken(params: {
    refreshToken: string;
    clientId: string;
    clientSecret: string;
  }): Promise<GoogleOAuthTokens> {
    const res = await this.fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        refresh_token: params.refreshToken,
        client_id: params.clientId,
        client_secret: params.clientSecret,
        grant_type: 'refresh_token',
      }).toString(),
    });
    const data = (await res.json().catch(() => ({}))) as GoogleOAuthTokens & {
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !data.access_token) {
      throw new GoogleAdsError(
        data.error_description || data.error || 'Failed to refresh Google Ads access token',
        res.status || 401,
        data.error
      );
    }
    return data;
  }

  async listAccessibleCustomers(params: {
    accessToken: string;
    developerToken: string;
  }): Promise<string[]> {
    const res = await this.fetchImpl(`${this.apiBase}/customers:listAccessibleCustomers`, {
      method: 'GET',
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'developer-token': params.developerToken,
      },
    });
    const data = (await res.json().catch(() => ({}))) as {
      resourceNames?: string[];
      error?: { message?: string; status?: string };
    };
    if (!res.ok) {
      throw new GoogleAdsError(
        data.error?.message || `Google Ads API error (${res.status})`,
        res.status,
        data.error?.status
      );
    }
    return (data.resourceNames ?? []).map((r) => r.replace(/^customers\//, ''));
  }

  async searchCampaignMetrics(params: {
    googleCustomerId: string;
    accessToken: string;
    developerToken: string;
  }): Promise<GoogleAdsCampaignMetric[]> {
    const cleanId = params.googleCustomerId.replace(/-/g, '').trim();
    const query =
      'SELECT campaign.id, campaign.name, campaign.status, campaign_budget.resource_name, campaign_budget.amount_micros, metrics.cost_micros, metrics.impressions, metrics.clicks FROM campaign WHERE segments.date DURING LAST_30_DAYS';

    const res = await this.fetchImpl(`${this.apiBase}/customers/${cleanId}/googleAds:search`, {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'developer-token': params.developerToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      results?: Array<{
        campaign?: { id?: string; name?: string; status?: string };
        campaignBudget?: { resourceName?: string; amountMicros?: string | number };
        metrics?: {
          costMicros?: string | number;
          impressions?: string | number;
          clicks?: string | number;
        };
      }>;
      error?: { message?: string; status?: string };
    };
    if (!res.ok) {
      throw new GoogleAdsError(
        data.error?.message || `Google Ads query error (${res.status})`,
        res.status,
        data.error?.status
      );
    }

    return (data.results ?? []).map((row) => ({
      id: String(row.campaign?.id ?? ''),
      name: row.campaign?.name || 'Google Ads Campaign',
      status: row.campaign?.status === 'ENABLED' ? 'Active' : 'Paused',
      dailyBudget: Number((Number(row.campaignBudget?.amountMicros ?? 0) / 1_000_000).toFixed(2)),
      ...(row.campaignBudget?.resourceName ? { budgetResourceName: row.campaignBudget.resourceName } : {}),
      spent: Number((Number(row.metrics?.costMicros ?? 0) / 1_000_000).toFixed(2)),
      impressions: Number(row.metrics?.impressions ?? 0),
      clicks: Number(row.metrics?.clicks ?? 0),
    }));
  }

  async updateCampaignStatus(params: {
    googleCustomerId: string;
    campaignId: string;
    status: 'ENABLED' | 'PAUSED';
    accessToken: string;
    developerToken: string;
  }): Promise<void> {
    const cleanId = params.googleCustomerId.replace(/-/g, '').trim();
    const res = await this.fetchImpl(`${this.apiBase}/customers/${cleanId}/campaigns:mutate`, {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'developer-token': params.developerToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operations: [
          {
            update: {
              resourceName: `customers/${cleanId}/campaigns/${params.campaignId}`,
              status: params.status,
            },
            updateMask: 'status',
          },
        ],
      }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: { message?: string; status?: string } };
      throw new GoogleAdsError(
        data.error?.message || `Google Ads mutate error (${res.status})`,
        res.status,
        data.error?.status
      );
    }
  }

  async updateCampaignBudget(params: {
    googleCustomerId: string;
    budgetResourceName: string;
    dailyBudgetAmount: number;
    accessToken: string;
    developerToken: string;
  }): Promise<void> {
    const cleanId = params.googleCustomerId.replace(/-/g, '').trim();
    const amountMicros = String(Math.round(params.dailyBudgetAmount * 1_000_000));
    const res = await this.fetchImpl(`${this.apiBase}/customers/${cleanId}/campaignBudgets:mutate`, {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'developer-token': params.developerToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operations: [
          {
            update: {
              resourceName: params.budgetResourceName,
              amountMicros,
            },
            updateMask: 'amount_micros',
          },
        ],
      }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: { message?: string; status?: string } };
      throw new GoogleAdsError(
        data.error?.message || `Google Ads budget mutate error (${res.status})`,
        res.status,
        data.error?.status
      );
    }
  }
}
