import { recordProviderFailure } from "../providerDiag.js";
import { polishFinReply } from "./finPolish.js";
import { AIProviderFactory } from "./AIProviderFactory.js";
import { aiConfig } from "./config/AIConfig.js";
import {
  buildFinFallbackReply,
  buildFinSystemPrompt,
  type FinancialContext,
} from "./prompts/fin.js";
import {
  buildGeneralSystemPrompt,
  GENERAL_UNAVAILABLE_REPLY,
  formatGeneralContext,
  type GeneralAssistantContext,
} from "./prompts/general.js";
import {
  buildTicketSystemPrompt,
  TICKET_ASSISTANT_UNAVAILABLE,
  type TicketContext,
} from "./prompts/ticket.js";
import { conversationFor, type IncomingTurn } from "./conversation.js";
import { toPlainText } from "./plainText.js";
import { prepareForModel } from "./redact.js";
import type { AIHealth, AIMessage, AITask, AITextResponse } from "./types/dtos.js";
import { AIError, AITimeoutError, classifyAIError } from "./types/errors.js";
import type { AIProviderName, IAIProvider } from "./types/IAIProvider.js";

export interface AssistantReply {
  reply: string;
  degraded: boolean;
  reason?: string;
  provider?: string;
  model?: string;
}

// Mobile allows 45 seconds for the whole request. Fin reserves the rest for its account-data
// reads, conversation writes, HTTP transit, and the local fallback that still answers when a
// provider is unavailable.
const FIN_PROVIDER_BUDGET_MS = 28_000;
const FIN_FALLBACK_RESERVE_MS = 6_000;

function providerChain(): AIProviderName[] {
  const chain: AIProviderName[] = [aiConfig.provider];
  const fallback = aiConfig.fallbackProvider;
  if (fallback) chain.push(fallback);
  return chain;
}

async function generateWithChain(params: {
  task: AITask;
  systemPrompt: string;
  messages: AIMessage[];
  operation: string;
  deadlineAt?: number;
}): Promise<AITextResponse> {
  const chain = providerChain();
  let lastError: AIError | null = null;

  for (const [index, name] of chain.entries()) {
    let provider: IAIProvider;
    try {
      provider = AIProviderFactory.getProvider(name);
    } catch (err) {
      lastError = classifyAIError(name, err);
      continue;
    }

    if (!provider.isConfigured()) {
      lastError = classifyAIError(name, new Error(`${name} is not configured`));
      continue;
    }

    try {
      const remainingMs = params.deadlineAt === undefined
        ? null
        : Math.floor(params.deadlineAt - Date.now());
      if (remainingMs !== null && remainingMs <= 0) {
        lastError = new AITimeoutError(
          name,
          `${params.operation} exhausted its response budget before ${name} could answer`,
        );
        break;
      }

      // Keep a small fallback reserve without halving a healthy primary provider's time.
      // If the primary fails quickly, the fallback naturally receives all of the unused budget.
      const providersLeft = chain.length - index;
      const attemptBudgetMs =
        remainingMs !== null && providersLeft > 1
          ? Math.max(1, remainingMs - FIN_FALLBACK_RESERVE_MS)
          : remainingMs;
      const timeoutMs = attemptBudgetMs === null
        ? undefined
        : Math.max(1, Math.min(aiConfig.requestTimeoutMs, attemptBudgetMs));

      return await provider.generateText({
        task: params.task,
        systemPrompt: params.systemPrompt,
        messages: params.messages,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
    } catch (err) {
      const classified = err instanceof AIError ? err : classifyAIError(name, err);
      lastError = classified;
      recordProviderFailure(`ai:${name}`, params.operation, {
        message: classified.message,
        code: classified.code,
      });
      console.error(
        `[AI] ${params.operation} failed on ${name} (${classified.code}): ${classified.message}`,
      );
    }
  }

  throw lastError ?? classifyAIError(chain[0] ?? "bedrock", new Error("No AI provider available"));
}

export const AIService = {
  async askGeneralAssistant(params: {
    message: string;
    context?: GeneralAssistantContext | string;
    isAuthenticated?: boolean;
    curatedAnswers?: string;
    history?: IncomingTurn[];
  }): Promise<AssistantReply> {
    const contextText =
      typeof params.context === "string"
        ? params.context
        : params.context
          ? formatGeneralContext(params.context)
          : undefined;

    const { text: safeMessage, redactions } = prepareForModel(params.message);
    if (redactions.length) {
      console.warn(`[AI] redacted from general assistant input: ${redactions.join(", ")}`);
    }

    try {
      const response = await generateWithChain({
        task: "general",
        systemPrompt: buildGeneralSystemPrompt({
          context: contextText,
          isAuthenticated: params.isAuthenticated,
          curatedAnswers: params.curatedAnswers,
        }),
        messages: conversationFor({ history: params.history, message: safeMessage }),
        operation: "askGeneralAssistant",
      });
      return {
        reply: toPlainText(response.text),
        degraded: false,
        provider: response.provider,
        model: response.model,
      };
    } catch (err) {
      const classified = err instanceof AIError ? err : classifyAIError("unknown", err);
      return {
        reply: GENERAL_UNAVAILABLE_REPLY,
        degraded: true,
        reason: classified.code,
      };
    }
  },

  async analyzeFinancialData(params: {
    message: string;
    context: FinancialContext;
    history?: AIMessage[];
    /** Absolute route deadline; the provider chain also enforces its own smaller budget. */
    deadlineAt?: number;
  }): Promise<AssistantReply> {
    const { text: safeMessage, redactions } = prepareForModel(params.message);
    if (redactions.length) {
      console.warn(`[AI] redacted from Fin input: ${redactions.join(", ")}`);
    }

    const systemPrompt = buildFinSystemPrompt(params.context);
    const { text: safeSystemPrompt, redactions: promptRedactions } = prepareForModel(systemPrompt);
    if (promptRedactions.length) {
      console.warn(`[AI] redacted from Fin context: ${promptRedactions.join(", ")}`);
    }

    const messages: AIMessage[] = [
      ...(params.history ?? []).slice(-12).map((m) => ({
        role: m.role,
        text: prepareForModel(m.text).text,
      })),
      { role: "user" as const, text: safeMessage },
    ];

    try {
      const providerDeadlineAt = Math.min(
        params.deadlineAt ?? Number.POSITIVE_INFINITY,
        Date.now() + FIN_PROVIDER_BUDGET_MS,
      );
      const response = await generateWithChain({
        task: "fin",
        systemPrompt: safeSystemPrompt,
        messages,
        operation: "analyzeFinancialData",
        deadlineAt: providerDeadlineAt,
      });

      const cleaned = response.text.replace(/\[ESCALATE\]\s*$/i, "").trim();

      const { text: polished, report } = polishFinReply(cleaned);
      if (report.selfCorrected || report.bulletCount > 5) {
        console.warn(
          `[Fin] reply broke the voice standard — selfCorrected=${report.selfCorrected} bullets=${report.bulletCount}`,
        );
      }

      return {
        reply: polished,
        degraded: false,
        provider: response.provider,
        model: response.model,
      };
    } catch (err) {
      const classified = err instanceof AIError ? err : classifyAIError("unknown", err);
      return {
        reply: buildFinFallbackReply(params.context),
        degraded: true,
        reason: classified.code,
      };
    }
  },

  async assistWithTicket(params: {
    message: string;
    ticket: TicketContext;
  }): Promise<AssistantReply & { handover: boolean }> {
    const { text: safeMessage, redactions } = prepareForModel(params.message);
    if (redactions.length) {
      console.warn(`[AI] redacted from ticket assistance input: ${redactions.join(", ")}`);
    }

    const systemPrompt = prepareForModel(buildTicketSystemPrompt(params.ticket)).text;
    const messages: AIMessage[] = [
      ...params.ticket.history.slice(-8).map((h) => ({
        role: (h.author === "customer" ? "user" : "assistant") as AIMessage["role"],
        text: prepareForModel(h.body).text,
      })),
      { role: "user" as const, text: safeMessage },
    ];

    try {
      const response = await generateWithChain({
        task: "general",
        systemPrompt,
        messages,
        operation: "assistWithTicket",
      });
      const handover = /\[HANDOVER\]\s*$/i.test(response.text);
      return {
        reply: response.text.replace(/\[HANDOVER\]\s*$/i, "").trim(),
        degraded: false,
        provider: response.provider,
        model: response.model,
        handover,
      };
    } catch (err) {
      const classified = err instanceof AIError ? err : classifyAIError("unknown", err);
      return {
        reply: TICKET_ASSISTANT_UNAVAILABLE,
        degraded: true,
        reason: classified.code,
        handover: false,
      };
    }
  },

  async health(): Promise<AIHealth & { activeProvider: AIProviderName; fallbackProvider: AIProviderName | null }> {
    const active = aiConfig.provider;
    const snapshot = await AIProviderFactory.getProvider(active).healthCheck();
    return { ...snapshot, activeProvider: active, fallbackProvider: aiConfig.fallbackProvider };
  },

  configSummary(): {
    activeProvider: AIProviderName;
    fallbackProvider: AIProviderName | null;
    requestTimeoutMs: number;
    models: Record<AITask, string>;
    bedrock: { region: string; configured: boolean; credentialSource: string };
    gemini: { configured: boolean };
  } {
    return {
      activeProvider: aiConfig.provider,
      fallbackProvider: aiConfig.fallbackProvider,
      requestTimeoutMs: aiConfig.requestTimeoutMs,
      models: { general: aiConfig.modelFor("general"), fin: aiConfig.modelFor("fin") },
      bedrock: {
        region: aiConfig.bedrock.region,
        configured: aiConfig.bedrock.configured,
        credentialSource: aiConfig.bedrock.credentialSource,
      },
      gemini: { configured: aiConfig.gemini.configured },
    };
  },
};

export type { FinancialContext, GeneralAssistantContext, TicketContext };
