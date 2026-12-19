import { BadRequestError } from '../../../common/errors/AppError';
import type {
  AiCompletionRequest,
  AiCompletionResponse,
  AiProvider,
} from './aiProvider.interface';

export class OpenAiProvider implements AiProvider {
  readonly id = 'chatgpt' as const;

  constructor(
    private readonly defaultModel: string = 'gpt-4o-mini',
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async generateCompletion(request: AiCompletionRequest): Promise<AiCompletionResponse> {
    const model = request.model || this.defaultModel;
    const maxCompletionTokens = request.maxTokens ?? 400;

    const sendChatRequest = async (opts: {
      useLegacyMaxTokens?: boolean;
      omitTemperature?: boolean;
    }) => {
      const bodyPayload: Record<string, unknown> = {
        model,
        messages: request.messages,
        ...(opts.useLegacyMaxTokens
          ? { max_tokens: maxCompletionTokens }
          : { max_completion_tokens: maxCompletionTokens }),
      };
      if (!opts.omitTemperature) {
        bodyPayload.temperature = request.temperature ?? 0.4;
      }

      const res = await this.fetchImpl('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(25000),
        headers: {
          Authorization: `Bearer ${request.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyPayload),
      });

      const data = (await res.json().catch(() => ({}))) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
        error?: { message?: string; param?: string };
      };
      return { res, data };
    };

    let { res: response, data: payload } = await sendChatRequest({});

    if (!response.ok && response.status === 400) {
      const errMsg = String(payload?.error?.message || '').toLowerCase();
      const errParam = String(payload?.error?.param || '').toLowerCase();
      if (errParam === 'max_completion_tokens' || errMsg.includes('max_completion_tokens')) {
        ({ res: response, data: payload } = await sendChatRequest({
          useLegacyMaxTokens: true,
        }));
      } else if (errParam === 'temperature' || errMsg.includes('temperature')) {
        ({ res: response, data: payload } = await sendChatRequest({
          omitTemperature: true,
        }));
      }
    }

    if (!response.ok) {
      throw new BadRequestError(
        payload?.error?.message || `OpenAI API request failed (${response.status})`
      );
    }

    const reply = payload.choices?.[0]?.message?.content?.trim();
    if (!reply) {
      throw new BadRequestError('OpenAI returned an empty completion');
    }

    const promptTokens = payload.usage?.prompt_tokens ?? 0;
    const completionTokens = payload.usage?.completion_tokens ?? 0;
    // Conservative gpt-4o-mini rate estimate: $0.15/1M input + $0.60/1M output
    const estimatedCostUsd = Number(
      ((promptTokens * 0.00000015) + (completionTokens * 0.0000006)).toFixed(4)
    );

    return {
      reply,
      model,
      provider: this.id,
      promptTokens,
      completionTokens,
      estimatedCostUsd,
    };
  }
}

