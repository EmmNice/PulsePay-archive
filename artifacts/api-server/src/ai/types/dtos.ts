export type AITask = "general" | "fin";

export type AIRole = "user" | "assistant";

export interface AIMessage {
  role: AIRole;
  text: string;
}

export interface AITextRequest {
  task: AITask;
  systemPrompt: string;
  messages: AIMessage[];
  maxOutputTokens?: number;
  temperature?: number;
  /** Per-attempt deadline supplied by a caller with a smaller end-to-end budget. */
  timeoutMs?: number;
  /** A Bedrock model id to use for this request instead of the task's configured model. */
  model?: string;
}

export interface AITextResponse {
  text: string;
  provider: string;
  model: string;
  usage?: { inputTokens?: number; outputTokens?: number };
  stopReason?: string;
}

export interface AIStructuredRequest<T = unknown> extends AITextRequest {
  shapeDescription: string;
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
  configured: boolean;
  reachable: boolean;
  models: { general: string | null; fin: string | null };
  lastFailureAt: string | null;
  lastFailureMessage: string | null;
  lastFailureCode: string | null;
}
