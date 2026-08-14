import type {
  AIHealth,
  AIStructuredRequest,
  AIStructuredResponse,
  AITextRequest,
  AITextResponse,
} from "./dtos.js";

/** Providers PulsePay can be configured to use. */
export type AIProviderName = "bedrock" | "gemini";

/**
 * The contract every AI provider adapter implements.
 *
 * Deliberately small. Three capabilities cover everything PulsePay asks of a
 * model today, and every additional method is another thing a future provider
 * has to implement before it can be swapped in.
 *
 * Financial analysis is NOT a method here, though it is one of the application's
 * capabilities. `AIService.analyzeFinancialData` owns it, because the part that
 * matters — deciding which figures are gathered, redacted and sent — is business
 * logic that must behave identically on every provider. Putting it in the
 * interface would oblige each adapter to reimplement it and invite them to
 * diverge on exactly the code path that handles customers' financial data.
 */
export interface IAIProvider {
  readonly providerName: AIProviderName;

  /** True when credentials and configuration are sufficient to make a call. */
  isConfigured(): boolean;

  generateText(request: AITextRequest): Promise<AITextResponse>;

  /**
   * Text-in, validated-JSON-out. Adapters must reject unparseable output with
   * AIMalformedResponseError rather than returning a guess.
   */
  generateStructuredResponse<T>(request: AIStructuredRequest<T>): Promise<AIStructuredResponse<T>>;

  /**
   * Liveness of the provider as observed by real calls.
   *
   * Implementations must not make a billable call to answer this: the endpoint
   * behind it is polled by the support screen, and a health check that costs
   * money per poll gets disabled and then rots.
   */
  healthCheck(): Promise<AIHealth>;
}
