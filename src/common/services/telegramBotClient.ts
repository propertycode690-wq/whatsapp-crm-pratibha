export class TelegramBotError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly telegramErrorCode?: number,
    public readonly retryAfterSec?: number
  ) {
    super(message);
    this.name = 'TelegramBotError';
  }
}

export interface TelegramBotProfile {
  id: string;
  isBot: boolean;
  firstName: string;
  username: string;
}

export interface TelegramSendMessageResult {
  messageId: number;
  chatId: string;
}

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: {
    retry_after?: number;
  };
}

export interface TelegramBotClientOptions {
  timeoutMs?: number;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export class TelegramBotClient {
  private readonly timeoutMs: number;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: TelegramBotClientOptions = {}) {
    this.timeoutMs = Math.max(1000, options.timeoutMs ?? 15_000);
    this.baseUrl = (options.baseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async callApi<T>(
    botToken: string,
    method: string,
    init: { httpMethod?: 'GET' | 'POST'; body?: Record<string, unknown> } = {}
  ): Promise<T> {
    const cleanToken = botToken.trim();
    if (!cleanToken) {
      throw new TelegramBotError('Telegram bot token is required', 400);
    }

    const url = `${this.baseUrl}/bot${cleanToken}/${method}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: init.httpMethod ?? 'POST',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          'Content-Type': 'application/json',
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch (err) {
      const message =
        err instanceof Error && err.name === 'TimeoutError'
          ? `Telegram API request timed out (${method})`
          : `Telegram API network error (${method})`;
      throw new TelegramBotError(message, 502);
    }

    let payload: TelegramApiResponse<T> | null = null;
    try {
      payload = (await response.json()) as TelegramApiResponse<T>;
    } catch {
      payload = null;
    }

    if (!response.ok || !payload?.ok || payload.result === undefined) {
      const apiCode = payload?.error_code ?? response.status;
      const retryFromBody = payload?.parameters?.retry_after;
      const retryHeader = response.headers?.get?.('retry-after');
      const parsedHeaderRetry = retryHeader ? Number.parseInt(retryHeader, 10) : Number.NaN;
      const retryAfterSec =
        typeof retryFromBody === 'number' && retryFromBody > 0
          ? retryFromBody
          : Number.isFinite(parsedHeaderRetry) && parsedHeaderRetry > 0
          ? parsedHeaderRetry
          : undefined;

      // Sanitize description so botToken is never echoed even if an upstream error includes it
      const rawDesc = payload?.description || `Telegram API error (${response.status})`;
      const safeDesc = rawDesc.split(cleanToken).join('[REDACTED]');

      throw new TelegramBotError(safeDesc, response.status, apiCode, retryAfterSec);
    }

    return payload.result;
  }

  async getMe(botToken: string): Promise<TelegramBotProfile> {
    const res = await this.callApi<{
      id: number;
      is_bot: boolean;
      first_name: string;
      username?: string;
    }>(botToken, 'getMe', { httpMethod: 'GET' });

    if (!res.username) {
      throw new TelegramBotError('Telegram bot profile is missing a username', 400);
    }

    return {
      id: String(res.id),
      isBot: Boolean(res.is_bot),
      firstName: res.first_name || res.username,
      username: res.username.startsWith('@') ? res.username : `@${res.username}`,
    };
  }

  async setWebhook(
    botToken: string,
    webhookUrl: string,
    secretToken: string
  ): Promise<boolean> {
    return this.callApi<boolean>(botToken, 'setWebhook', {
      httpMethod: 'POST',
      body: {
        url: webhookUrl,
        secret_token: secretToken,
        allowed_updates: ['message', 'my_chat_member'],
      },
    });
  }

  async deleteWebhook(botToken: string): Promise<boolean> {
    return this.callApi<boolean>(botToken, 'deleteWebhook', {
      httpMethod: 'POST',
      body: { drop_pending_updates: false },
    });
  }

  async sendMessage(
    botToken: string,
    chatId: string,
    text: string
  ): Promise<TelegramSendMessageResult> {
    const res = await this.callApi<{
      message_id: number;
      chat: { id: number | string };
    }>(botToken, 'sendMessage', {
      httpMethod: 'POST',
      body: {
        chat_id: chatId,
        text,
      },
    });

    return {
      messageId: res.message_id,
      chatId: String(res.chat?.id ?? chatId),
    };
  }
}
