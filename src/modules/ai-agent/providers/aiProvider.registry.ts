import { BadRequestError } from '../../../common/errors/AppError';
import type { AiProvider, AiProviderId } from './aiProvider.interface';
import { OpenAiProvider } from './openAi.provider';

export class AiProviderRegistry {
  private readonly providers = new Map<AiProviderId, AiProvider>();

  constructor(defaultOpenAiModel: string = 'gpt-4o-mini', fetchImpl: typeof fetch = fetch) {
    this.register(new OpenAiProvider(defaultOpenAiModel, fetchImpl));
  }

  register(provider: AiProvider): void {
    this.providers.set(provider.id, provider);
  }

  getProvider(id: AiProviderId): AiProvider {
    const provider = this.providers.get(id);
    if (!provider) {
      throw new BadRequestError(
        `AI provider "${id}" is not yet enabled in this deployment. Supported providers: ${Array.from(
          this.providers.keys()
        ).join(', ')}`
      );
    }
    return provider;
  }

  hasProvider(id: AiProviderId): boolean {
    return this.providers.has(id);
  }
}

