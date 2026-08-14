import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ContentBlock,
  type Message,
} from "@aws-sdk/client-bedrock-runtime";

import { aiConfig } from "../config/AIConfig.js";
import type {
  AIHealth,
  AIStructuredRequest,
  AIStructuredResponse,
  AITextRequest,
  AITextResponse,
} from "../types/dtos.js";
import {
  AIEmptyResponseError,
  AIMalformedResponseError,
  AINotConfiguredError,
  classifyAIError,
} from "../types/errors.js";
import type { AIProviderName, IAIProvider } from "../types/IAIProvider.js";
import { ProviderHealthTracker } from "../health.js";

/**
 * AWS Bedrock adapter, built on the Converse API.
 *
 * Converse rather than InvokeModel: InvokeModel requires a different request and
 * response body for every model family (Anthropic messages, Titan textGenerationConfig,
 * Llama prompt strings), so the model id could not be a configuration value —
 * changing it would mean changing code, which is the thing this refactor exists to
 * prevent. Converse takes one shape and normalises across families, so
 * BEDROCK_FIN_AI_MODEL can point at Claude today and Nova or Llama tomorrow.
 */
export class BedrockAdapter implements IAIProvider {
  readonly providerName: AIProviderName = "bedrock";

  private readonly health = new ProviderHealthTracker("bedrock");
  private client: BedrockRuntimeClient | null = null;
  private clientRegion: string | null = null;

  isConfigured(): boolean {
    return aiConfig.bedrock.configured;
  }

  /**
   * Build the client lazily and rebuild it if the region changes.
   *
   * Explicit credentials are passed only when present; otherwise the SDK's
   * default chain resolves them, which is how a task role or instance profile is
   * meant to work. Passing `credentials: undefined` is not the same as omitting
   * it — the former disables the chain — hence the conditional spread.
   */
  private getClient(): BedrockRuntimeClient {
    const region = aiConfig.bedrock.region;
    if (this.client && this.clientRegion === region) return this.client;

    const { accessKeyId, secretAccessKey, sessionToken } = aiConfig.bedrock;
    this.client = new BedrockRuntimeClient({
      region,
      ...(accessKeyId && secretAccessKey
        ? { credentials: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) } }
        : {}),
    });
    this.clientRegion = region;
    return this.client;
  }

  async generateText(request: AITextRequest): Promise<AITextResponse> {
    if (!this.isConfigured()) {
      throw new AINotConfiguredError(
        "bedrock",
        "AWS Bedrock is not configured: set AI_BEDROCK_REGION (or AWS_REGION) plus credentials.",
      );
    }

    const model = aiConfig.modelFor(request.task, "bedrock");
    const messages: Message[] = request.messages.map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: [{ text: m.text }] as ContentBlock[],
    }));

    // Converse rejects an empty conversation, and a system prompt alone is not a
    // turn. Callers always pass at least the customer's message, so this only
    // guards a programming error.
    if (messages.length === 0) {
      throw new AIMalformedResponseError("bedrock", "No messages supplied to generateText");
    }

    try {
      const command = new ConverseCommand({
        modelId: model,
        system: [{ text: request.systemPrompt }],
        messages,
        inferenceConfig: {
          maxTokens: request.maxOutputTokens ?? aiConfig.maxOutputTokensFor(request.task),
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        },
      });

      const response = await this.getClient().send(command, {
        abortSignal: AbortSignal.timeout(aiConfig.requestTimeoutMs),
      });

      const text = (response.output?.message?.content ?? [])
        .map((block) => (block as { text?: string }).text ?? "")
        .join("")
        .trim();

      if (!text) {
        // Distinct from an outage: the call was billed and returned nothing,
        // which normally means the output budget was consumed before any text.
        throw new AIEmptyResponseError(
          "bedrock",
          `Model ${model} returned no text (stopReason: ${response.stopReason ?? "unknown"})`,
        );
      }

      this.health.recordSuccess();
      return {
        text,
        provider: "bedrock",
        model,
        usage: {
          inputTokens: response.usage?.inputTokens,
          outputTokens: response.usage?.outputTokens,
        },
        stopReason: response.stopReason?.toLowerCase(),
      };
    } catch (err) {
      const classified = classifyAIError("bedrock", err);
      this.health.recordFailure(classified);
      throw classified;
    }
  }

  async generateStructuredResponse<T>(
    request: AIStructuredRequest<T>,
  ): Promise<AIStructuredResponse<T>> {
    const response = await this.generateText({
      ...request,
      systemPrompt: `${request.systemPrompt}

## OUTPUT FORMAT
Reply with JSON only — no prose, no markdown fences. Shape:
${request.shapeDescription}`,
    });

    const parsed = parseJsonPayload(response.text);
    if (parsed === null) {
      throw new AIMalformedResponseError(
        "bedrock",
        `Model ${response.model} did not return parseable JSON`,
      );
    }

    const validated = request.validate ? request.validate(parsed) : (parsed as T);
    if (validated === null || validated === undefined) {
      throw new AIMalformedResponseError(
        "bedrock",
        `Model ${response.model} returned JSON that failed validation`,
      );
    }

    return { data: validated, raw: response.text, provider: "bedrock", model: response.model };
  }

  async healthCheck(): Promise<AIHealth> {
    return this.health.snapshot({
      configured: this.isConfigured(),
      models: {
        general: this.isConfigured() ? aiConfig.modelFor("general", "bedrock") : null,
        fin: this.isConfigured() ? aiConfig.modelFor("fin", "bedrock") : null,
      },
    });
  }
}

/**
 * Extract a JSON object from model output.
 *
 * Models wrap JSON in prose or code fences even when told not to, and failing the
 * whole request over a stray fence would be needlessly brittle. Anything that is
 * still not valid JSON is rejected rather than guessed at.
 */
export function parseJsonPayload(text: string): unknown | null {
  const withoutFences = text.replace(/```(?:json)?/gi, "").trim();
  const candidates = [withoutFences];

  const firstBrace = withoutFences.indexOf("{");
  const lastBrace = withoutFences.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(withoutFences.slice(firstBrace, lastBrace + 1));
  }
  const firstBracket = withoutFences.indexOf("[");
  const lastBracket = withoutFences.lastIndexOf("]");
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    candidates.push(withoutFences.slice(firstBracket, lastBracket + 1));
  }

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next candidate
    }
  }
  return null;
}
