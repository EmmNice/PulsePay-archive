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
import { AIError, classifyAIError } from "./types/errors.js";
import type { AIProviderName, IAIProvider } from "./types/IAIProvider.js";

/**
 * The application's AI entry point.
 *
 * Features call this and nothing below it. They do not know which provider is
 * active, they never see a model id, and they never handle a provider exception —
 * which is what makes swapping Bedrock for PulseAssist a configuration change.
 *
 * Responsibilities that belong here rather than in an adapter:
 *   - choosing the provider (and the fallback, when one is configured)
 *   - redacting outbound text
 *   - owning the financial context Fin receives
 *   - turning provider failures into a safe answer plus a server-side diagnostic
 */

export interface AssistantReply {
  reply: string;
  /** True when the answer did not come from a model. */
  degraded: boolean;
  /** Machine-readable cause, for support. Safe to return to a client. */
  reason?: string;
  provider?: string;
  model?: string;
}

/** Providers to try, in order. One unless a fallback is explicitly configured. */
function providerChain(): AIProviderName[] {
  const chain: AIProviderName[] = [aiConfig.provider];
  const fallback = aiConfig.fallbackProvider;
  if (fallback) chain.push(fallback);
  return chain;
}

/**
 * Run a text generation across the provider chain.
 *
 * Records every failure to providerDiag before moving on, so a fallback that
 * quietly rescues a broken primary provider still leaves evidence that the
 * primary is broken.
 */
async function generateWithChain(params: {
  task: AITask;
  systemPrompt: string;
  messages: AIMessage[];
  operation: string;
}): Promise<AITextResponse> {
  const chain = providerChain();
  let lastError: AIError | null = null;

  for (const name of chain) {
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
      return await provider.generateText({
        task: params.task,
        systemPrompt: params.systemPrompt,
        messages: params.messages,
      });
    } catch (err) {
      const classified = err instanceof AIError ? err : classifyAIError(name, err);
      lastError = classified;
      /*
       * Diagnostics go to the same buffer as payment provider failures, which
       * already scrubs digit runs and credential patterns. An AI failure is
       * operationally identical to a provider refusal: the customer gets a safe
       * sentence, and the operator needs the real reason without server logs.
       */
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
  /**
   * General-purpose assistant: product questions, how-to, troubleshooting.
   *
   * Never throws. The support surfaces that call this must keep working when the
   * model does not, so a failure becomes a safe sentence plus a reason code.
   */
  async askGeneralAssistant(params: {
    message: string;
    context?: GeneralAssistantContext | string;
    isAuthenticated?: boolean;
    /**
     * Curated answers from `support_kb_entries`, already selected for this question.
     *
     * Passed in rather than fetched here so this service stays free of database access, and
     * so the caller owns the retrieval decision. See `support/kbLookup.ts`.
     */
    curatedAnswers?: string;
    /**
     * The conversation so far, oldest first.
     *
     * Optional because a one-shot question is a legitimate use, but a SUPPORT chat must pass it:
     * without it the assistant re-reads only the newest sentence, asks a question the customer has
     * already answered, and — when pressed — apologises that "this is the start of our conversation
     * on my end". It is repaired and bounded by `conversationFor`, never trusted as sent.
     */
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
        /*
         * Stripped of markdown, not just asked for without it.
         *
         * The support chat bubble has no renderer, so a reply formatted in markdown reached the
         * customer with the markers showing: "1. **Choose your distribution company**". The prompt now
         * forbids it too, but a prompt is a request — this is the part that cannot quietly stop
         * working after a model swap or a prompt edit. Fin is deliberately untouched: its client DOES
         * render these markers.
         */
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

  /**
   * Fin: analysis of the customer's own money.
   *
   * The caller supplies the financial context; this method decides nothing about
   * what the customer's numbers are. It cannot write to any record, and its
   * output is text — no part of PulsePay interprets a model reply as an
   * instruction to move money or change a limit.
   *
   * Never throws. When no model answers, the customer still gets their figures,
   * computed by PulsePay, with `degraded: true` — the analysis is the model's
   * contribution, the numbers are not.
   */
  async analyzeFinancialData(params: {
    message: string;
    context: FinancialContext;
    history?: AIMessage[];
  }): Promise<AssistantReply> {
    const { text: safeMessage, redactions } = prepareForModel(params.message);
    if (redactions.length) {
      console.warn(`[AI] redacted from Fin input: ${redactions.join(", ")}`);
    }

    const systemPrompt = buildFinSystemPrompt(params.context);
    const { text: safeSystemPrompt, redactions: promptRedactions } = prepareForModel(systemPrompt);
    if (promptRedactions.length) {
      // The context builder should never produce these. If it does, the redactor
      // caught it and the prompt builder needs fixing.
      console.warn(`[AI] redacted from Fin context: ${promptRedactions.join(", ")}`);
    }

    /*
     * Replay more of the thread than before.
     *
     * Six turns was too short once conversations persisted across sessions: a
     * follow-up like "and last month?" three exchanges later had nothing to bind to.
     * Bounded because the financial context block is already substantial.
     */
    const messages: AIMessage[] = [
      ...(params.history ?? []).slice(-12).map((m) => ({
        role: m.role,
        text: prepareForModel(m.text).text,
      })),
      { role: "user" as const, text: safeMessage },
    ];

    try {
      const response = await generateWithChain({
        task: "fin",
        systemPrompt: safeSystemPrompt,
        messages,
        operation: "analyzeFinancialData",
      });

      /*
       * Strip a sentinel the prompt no longer asks for.
       *
       * Fin used to append [ESCALATE] for matters needing a person, and the route
       * turned that into a support ticket. Escalation was removed on the product
       * owner's instruction — Fin answers questions, it does not file cases. The
       * strip stays because the instruction is gone from the prompt but the habit
       * may not be gone from the model, and a customer must never see the marker.
       */
      const cleaned = response.text.replace(/\[ESCALATE\]\s*$/i, "").trim();

      /*
       * Deterministic cleanup.
       *
       * Two habits survived three rounds of explicit instruction in live testing —
       * closing with "Is there anything else I can help with?" and self-correcting
       * mid-reply. A prompt is a request; for a rule that must hold every time, code
       * is the only thing that holds it. See finPolish.ts for what it will and will
       * not touch.
       */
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

  /**
   * PulseAssist working inside a support case.
   *
   * Separate from askGeneralAssistant because the assistant is given the case
   * file: what the customer reported, the attached transaction and the thread so
   * far. That is the difference between a chatbot and support — the customer
   * should not have to explain their problem a second time.
   *
   * Returns `handover: true` when the assistant judged the case needs a person.
   * The caller decides what to do about it, because escalation changes ticket
   * state and that is not the AI layer's business.
   */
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

  /** Health of the active provider, for status and diagnostics endpoints. */
  async health(): Promise<AIHealth & { activeProvider: AIProviderName; fallbackProvider: AIProviderName | null }> {
    const active = aiConfig.provider;
    const snapshot = await AIProviderFactory.getProvider(active).healthCheck();
    return { ...snapshot, activeProvider: active, fallbackProvider: aiConfig.fallbackProvider };
  },

  /** Configuration summary for admin diagnostics. Contains no secret values. */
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
