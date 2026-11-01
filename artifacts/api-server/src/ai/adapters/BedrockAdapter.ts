import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  type ContentBlock,
  type Message,
} from "@aws-sdk/client-bedrock-runtime";
import { fromTemporaryCredentials } from "@aws-sdk/credential-providers";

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

export class BedrockAdapter implements IAIProvider {
  readonly providerName: AIProviderName = "bedrock";

  private readonly health = new ProviderHealthTracker("bedrock");
  private client: BedrockRuntimeClient | null = null;
  private clientRegion: string | null = null;

  isConfigured(): boolean {
    return aiConfig.bedrock.configured;
  }

  private localClient: BedrockRuntimeClient | null = null;
  private clientKey: string | null = null;

  /** This account's own credentials (task role or explicit keys). */
  private getLocalClient(): BedrockRuntimeClient {
    const region = aiConfig.bedrock.region;
    if (this.localClient && this.clientRegion === region) return this.localClient;
    const { accessKeyId, secretAccessKey, sessionToken } = aiConfig.bedrock;
    this.localClient = new BedrockRuntimeClient({
      region,
      ...(accessKeyId && secretAccessKey
        ? { credentials: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) } }
        : {}),
    });
    this.clientRegion = region;
    return this.localClient;
  }

  /**
   * The client for the primary model. When AI_BEDROCK_ROLE_ARN is set, calls run under that
   * role (another AWS account, where Claude is enabled); the SDK refreshes the session itself.
   */
  private getClient(): BedrockRuntimeClient {
    const { region, roleArn, roleExternalId } = aiConfig.bedrock;
    if (!roleArn) return this.getLocalClient();
    const key = `${region}|${roleArn}|${roleExternalId ?? ""}`;
    if (this.client && this.clientKey === key) return this.client;
    this.client = new BedrockRuntimeClient({
      region,
      credentials: fromTemporaryCredentials({
        params: {
          RoleArn: roleArn,
          RoleSessionName: "pulsepay-ai",
          DurationSeconds: 3600,
          ...(roleExternalId ? { ExternalId: roleExternalId } : {}),
        },
        clientConfig: { region },
      }),
    });
    this.clientKey = key;
    return this.client;
  }

  async generateText(request: AITextRequest): Promise<AITextResponse> {
    if (!this.isConfigured()) {
      throw new AINotConfiguredError(
        "bedrock",
        "AWS Bedrock is not configured: set AI_BEDROCK_REGION (or AWS_REGION) plus credentials.",
      );
    }

    let model = request.model?.trim() || aiConfig.modelFor(request.task, "bedrock");
    const messages: Message[] = request.messages.map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: [{ text: m.text }] as ContentBlock[],
    }));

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

      const timeoutMs = request.timeoutMs ?? aiConfig.requestTimeoutMs;
      let response;
      try {
        response = await this.getClient().send(command, { abortSignal: AbortSignal.timeout(timeoutMs) });
      } catch (primaryErr) {
        // Cross-account model unavailable (role, quota, outage): answer with this account's model.
        const fallbackModel = aiConfig.bedrock.fallbackModel;
        if (!aiConfig.bedrock.roleArn || !fallbackModel || fallbackModel === model) throw primaryErr;
        console.warn(`[AI] bedrock ${model} failed (${(primaryErr as Error)?.name ?? "error"}); using ${fallbackModel}`);
        model = fallbackModel;
        command.input.modelId = fallbackModel;
        response = await this.getLocalClient().send(command, { abortSignal: AbortSignal.timeout(timeoutMs) });
      }

      const text = (response.output?.message?.content ?? [])
        .map((block) => (block as { text?: string }).text ?? "")
        .join("")
        .trim();

      if (!text) {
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

  /**
   * Streamed generation for Fin's spoken replies: the first sentence can be checked and spoken while
   * the rest is still being written.
   *
   * The fallback model is used only if the primary fails before any text has been delivered. Once a
   * delta has gone out, switching models would splice two different answers together, so the error
   * is raised instead and the caller decides.
   */
  async generateTextStream(request: AITextRequest, onDelta: (text: string) => void): Promise<AITextResponse> {
    if (!this.isConfigured()) {
      throw new AINotConfiguredError("bedrock", "AWS Bedrock is not configured.");
    }
    let model = request.model?.trim() || aiConfig.modelFor(request.task, "bedrock");
    const messages: Message[] = request.messages.map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: [{ text: m.text }] as ContentBlock[],
    }));
    if (messages.length === 0) throw new AIMalformedResponseError("bedrock", "No messages supplied to generateTextStream");
    const input = {
      modelId: model,
      system: [{ text: request.systemPrompt }],
      messages,
      inferenceConfig: {
        maxTokens: request.maxOutputTokens ?? aiConfig.maxOutputTokensFor(request.task),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      },
    };
    const timeoutMs = request.timeoutMs ?? aiConfig.requestTimeoutMs;
    let delivered = false;
    let text = "";
    let stopReason: string | undefined;
    let usage: { inputTokens?: number; outputTokens?: number } = {};
    const consume = async (client: BedrockRuntimeClient, modelId: string) => {
      const response = await client.send(new ConverseStreamCommand({ ...input, modelId }), {
        abortSignal: AbortSignal.timeout(timeoutMs),
      });
      for await (const event of response.stream ?? []) {
        const delta = event.contentBlockDelta?.delta?.text;
        if (delta) {
          delivered = true;
          text += delta;
          onDelta(delta);
        }
        if (event.messageStop?.stopReason) stopReason = event.messageStop.stopReason;
        if (event.metadata?.usage) {
          usage = { inputTokens: event.metadata.usage.inputTokens, outputTokens: event.metadata.usage.outputTokens };
        }
      }
    };
    try {
      try {
        await consume(this.getClient(), model);
      } catch (primaryErr) {
        const fallbackModel = aiConfig.bedrock.fallbackModel;
        if (delivered || !aiConfig.bedrock.roleArn || !fallbackModel || fallbackModel === model) throw primaryErr;
        console.warn(`[AI] bedrock ${model} stream failed (${(primaryErr as Error)?.name ?? "error"}); using ${fallbackModel}`);
        model = fallbackModel;
        await consume(this.getLocalClient(), fallbackModel);
      }
      text = text.trim();
      if (!text) {
        throw new AIEmptyResponseError("bedrock", `Model ${model} returned no text (stopReason: ${stopReason ?? "unknown"})`);
      }
      this.health.recordSuccess();
      return { text, provider: "bedrock", model, usage, stopReason: stopReason?.toLowerCase() };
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
    }
  }
  return null;
}
