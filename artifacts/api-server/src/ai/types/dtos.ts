/**
 * Provider-neutral AI data transfer objects.
 *
 * Nothing here names a vendor. Adapters translate these into whatever shape
 * their SDK wants, which is what lets the provider change without features
 * changing.
 */

/**
 * Which workload a call belongs to.
 *
 * The task, not the model, is what features specify. Model selection is
 * configuration (see AIConfig), so routing "deeper financial reasoning" to a
 * stronger model is an environment change rather than a code change.
 */
export type AITask = "general" | "fin";

export type AIRole = "user" | "assistant";

export interface AIMessage {
  role: AIRole;
  text: string;
}

export interface AITextRequest {
  task: AITask;
  /**
   * Instructions that define the assistant's behaviour. Kept separate from the
   * conversation because every provider treats system instructions differently
   * (Bedrock Converse has a `system` block, Gemini has `systemInstruction`) and
   * concatenating them into the user turn — which the previous implementation
   * did — measurably weakens instruction-following.
   */
  systemPrompt: string;
  messages: AIMessage[];
  maxOutputTokens?: number;
  temperature?: number;
}

export interface AITextResponse {
  text: string;
  provider: string;
  model: string;
  /** Present when the provider reports usage; used for cost attribution. */
  usage?: { inputTokens?: number; outputTokens?: number };
  /** Provider's own stop reason, normalised to lower case where available. */
  stopReason?: string;
}

export interface AIStructuredRequest<T = unknown> extends AITextRequest {
  /**
   * A short description of the JSON shape expected, injected into the prompt.
   * Not a JSON Schema: schema support differs sharply between providers, and a
   * described shape plus strict parsing works uniformly.
   */
  shapeDescription: string;
  /** Validates and narrows the parsed payload. Throws or returns null to reject. */
  validate?: (parsed: unknown) => T | null;
}

export interface AIStructuredResponse<T> {
  data: T;
  raw: string;
  provider: string;
  model: string;
}

export interface AIHealth {
  provider: string;
  /** Credentials and model configuration are present. */
  configured: boolean;
  /** The last observed call succeeded, or nothing has failed recently. */
  reachable: boolean;
  models: { general: string | null; fin: string | null };
  lastFailureAt: string | null;
  /** Never returned to customers — provider text can carry account detail. */
  lastFailureMessage: string | null;
  lastFailureCode: string | null;
}
