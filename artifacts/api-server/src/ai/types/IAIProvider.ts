import type {
  AIHealth,
  AIStructuredRequest,
  AIStructuredResponse,
  AITextRequest,
  AITextResponse,
} from "./dtos.js";

export type AIProviderName = "bedrock" | "gemini";

export interface IAIProvider {
  readonly providerName: AIProviderName;

  isConfigured(): boolean;

  generateText(request: AITextRequest): Promise<AITextResponse>;

  /**
   * The same as `generateText`, calling `onDelta` with each piece of text as the model writes it.
   * Optional: a provider without it is called through `generateText` and its reply arrives whole.
   */
  generateTextStream?(request: AITextRequest, onDelta: (text: string) => void): Promise<AITextResponse>;

  generateStructuredResponse<T>(request: AIStructuredRequest<T>): Promise<AIStructuredResponse<T>>;

  healthCheck(): Promise<AIHealth>;
}
