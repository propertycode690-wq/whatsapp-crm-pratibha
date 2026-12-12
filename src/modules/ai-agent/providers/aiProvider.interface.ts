export type AiProviderId = 'chatgpt' | 'gemini' | 'claude';

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AiCompletionRequest {
  messages: AiChatMessage[];
  apiKey: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
}

export interface AiCompletionResponse {
  reply: string;
  model: string;
  provider: AiProviderId;
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
}

export interface AiProvider {
  readonly id: AiProviderId;
  generateCompletion(request: AiCompletionRequest): Promise<AiCompletionResponse>;
}

