import { recordProviderFailure } from "../providerDiag.js";
import { polishFinReply } from "./finPolish.js";
import { guardAssistantIdentity } from "./identityGuard.js";
import { AIProviderFactory } from "./AIProviderFactory.js";
import { aiConfig } from "./config/AIConfig.js";
import {
  buildFinFallbackReply,
  buildFinSystemPrompt,
  buildGroundedAffordabilityReply,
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
import { FIN_FALLBACK_RESERVE_MS, FIN_PROVIDER_BUDGET_MS } from "./finTimeouts.js";
import type { AIHealth, AIMessage, AITask, AITextResponse } from "./types/dtos.js";
import { AIError, AITimeoutError, classifyAIError } from "./types/errors.js";
import type { AIProviderName, IAIProvider } from "./types/IAIProvider.js";

/** Used when the support assistant's whole reply was a vendor self-introduction. */
const SUPPORT_INTRODUCTION =
  "I'm PulsePay's in-app assistant. Tell me what you need help with on your account.";

export interface AssistantReply {
  reply: string;
  degraded: boolean;
  reason?: string;
  provider?: string;
  model?: string;
}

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

/**
 * Appended to Fin's system prompt when the customer is speaking to Fin. The reply is read aloud
 * by the phone, so it must sound like a person talking, not a formatted message.
 */
const FIN_VOICE_RULES = `

## VOICE CONVERSATION
The customer is talking to you by voice and your reply will be read aloud.
- Answer in one to three short sentences, the way a calm financial adviser speaks. Lead with the answer.
- No lists, headings, bullet points, emojis, tables or markdown.
- Write every amount in figures with its currency sign, for example ₦12,500 or $3.00, never in words. The reply is also shown on screen, and the voice reads figures correctly.
- Do not read out account numbers, references or long codes. Say they are on screen instead.
- If something needs the customer to confirm or type, say so briefly; it will appear on screen.
- End with a short follow-up question only when it genuinely helps.
- If the customer speaks Nigerian Pidgin, answer in simple, respectful Nigerian Pidgin. Otherwise answer in English.`;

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
      const general = guardAssistantIdentity(toPlainText(response.text), SUPPORT_INTRODUCTION);
      if (general.replaced) {
        console.warn(`[AI] general assistant described itself as a vendor's product (model ${response.model}) — replaced`);
      }
      return {
        reply: general.text,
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
    /** The language this reply must be in, decided from the customer's latest message. */
    replyLanguage?: "pidgin" | "english" | null;
    message: string;
    context: FinancialContext;
    history?: AIMessage[];
    /** Absolute route deadline; the provider chain also enforces its own smaller budget. */
    deadlineAt?: number;
    /** The customer is talking to Fin by voice: the reply will be read aloud. */
    voice?: boolean;
  }): Promise<AssistantReply> {
    const { text: safeMessage, redactions } = prepareForModel(params.message);
    if (redactions.length) {
      console.warn(`[AI] redacted from Fin input: ${redactions.join(", ")}`);
    }

    const systemPrompt = buildFinSystemPrompt(params.context) + (params.voice ? FIN_VOICE_RULES : "");
    const { text: safeSystemPrompt, redactions: promptRedactions } = prepareForModel(systemPrompt);
    if (promptRedactions.length) {
      console.warn(`[AI] redacted from Fin context: ${promptRedactions.join(", ")}`);
    }

    const messages: AIMessage[] = [
      ...(params.history ?? []).map((m) => ({
        role: m.role,
        // An earlier reply that leaked a vendor identity would otherwise be fed back and repeated.
        text: m.role === "assistant"
          ? guardAssistantIdentity(prepareForModel(m.text).text).text
          : prepareForModel(m.text).text,
      })),
      // The language note rides on this turn only. It is never stored in the conversation.
      {
        role: "user" as const,
        text:
          params.replyLanguage === "pidgin"
            ? `${safeMessage}\n\n(Reply in Nigerian Pidgin.)`
            : params.replyLanguage === "english"
              ? `${safeMessage}\n\n(Reply in English.)`
              : safeMessage,
      },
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
      const groundedAffordability = buildGroundedAffordabilityReply(params.context, safeMessage);
      const { text: polishedDraft, report } = polishFinReply(groundedAffordability ?? cleaned);
      const identity = guardAssistantIdentity(polishedDraft);
      const polished = identity.text;
      if (identity.replaced) {
        console.warn(`[Fin] reply described Fin as a vendor's product (model ${response.model}) — replaced`);
      }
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
        reply: buildFinFallbackReply(params.context, safeMessage),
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
        reply: guardAssistantIdentity(
          response.text.replace(/\[HANDOVER\]\s*$/i, "").trim(),
          SUPPORT_INTRODUCTION,
        ).text,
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
