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

  generateStructuredResponse<T>(request: AIStructuredRequest<T>): Promise<AIStructuredResponse<T>>;

  healthCheck(): Promise<AIHealth>;
}
