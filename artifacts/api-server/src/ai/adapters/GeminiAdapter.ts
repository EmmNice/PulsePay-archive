import { GoogleGenAI } from "@google/genai";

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
import { parseJsonPayload } from "./BedrockAdapter.js";

export class GeminiAdapter implements IAIProvider {
  readonly providerName: AIProviderName = "gemini";

  private readonly health = new ProviderHealthTracker("gemini");
  private client: GoogleGenAI | null = null;
  private clientKey: string | null = null;

  isConfigured(): boolean {
    return aiConfig.gemini.configured;
  }

  private getClient(): GoogleGenAI {
    const apiKey = aiConfig.gemini.apiKey;
    if (!apiKey) {
      throw new AINotConfiguredError("gemini", "GEMINI_API_KEY is not set");
    }
    if (this.client && this.clientKey === apiKey) return this.client;
    this.client = new GoogleGenAI({ apiKey });
    this.clientKey = apiKey;
    return this.client;
  }

  async generateText(request: AITextRequest): Promise<AITextResponse> {
    const model = aiConfig.modelFor(request.task, "gemini");

    try {
      const client = this.getClient();
      const response = await client.models.generateContent({
        model,
        config: {
          systemInstruction: request.systemPrompt,
          maxOutputTokens: request.maxOutputTokens ?? aiConfig.maxOutputTokensFor(request.task),
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          abortSignal: AbortSignal.timeout(request.timeoutMs ?? aiConfig.requestTimeoutMs),
        },
        contents: request.messages.map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.text }],
        })),
      });

      const text = response.text?.trim() ?? "";
      if (!text) {
        throw new AIEmptyResponseError("gemini", `Model ${model} returned no text`);
      }

      this.health.recordSuccess();
      return {
        text,
        provider: "gemini",
        model,
        usage: {
          inputTokens: response.usageMetadata?.promptTokenCount,
          outputTokens: response.usageMetadata?.candidatesTokenCount,
        },
        stopReason: response.candidates?.[0]?.finishReason?.toLowerCase(),
      };
    } catch (err) {
      const classified = classifyAIError("gemini", err);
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
        "gemini",
        `Model ${response.model} did not return parseable JSON`,
      );
    }

    const validated = request.validate ? request.validate(parsed) : (parsed as T);
    if (validated === null || validated === undefined) {
      throw new AIMalformedResponseError(
        "gemini",
        `Model ${response.model} returned JSON that failed validation`,
      );
    }

    return { data: validated, raw: response.text, provider: "gemini", model: response.model };
  }

  async healthCheck(): Promise<AIHealth> {
    return this.health.snapshot({
      configured: this.isConfigured(),
      models: {
        general: this.isConfigured() ? aiConfig.modelFor("general", "gemini") : null,
        fin: this.isConfigured() ? aiConfig.modelFor("fin", "gemini") : null,
      },
    });
  }
}
