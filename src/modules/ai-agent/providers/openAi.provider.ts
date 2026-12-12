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
    const response = await this.fetchImpl('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      signal: AbortSignal.timeout(25000),
      headers: {
        Authorization: `Bearer ${request.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: request.messages,
        max_tokens: request.maxTokens ?? 400,
        temperature: request.temperature ?? 0.4,
      }),
    });

    const payload = (await response.json().catch(() => ({}))) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      error?: { message?: string };
    };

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

