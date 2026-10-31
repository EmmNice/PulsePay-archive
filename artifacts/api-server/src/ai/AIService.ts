import { recordProviderFailure } from "../providerDiag.js";
import { polishFinReply, stripEmoji, stripMarkup, stripTrailingOffer } from "./finPolish.js";
import { SentenceSplitter } from "@workspace/fin-voice";
import { guardAssistantIdentity, isIdentityLeak } from "./identityGuard.js";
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
import { provenanceNote, renderBriefReply } from "../fin/intelligence/brief.js";
import type { PlanningBrief } from "../fin/intelligence/planner.js";
import { correctionNote, verifyReply, type TruthReport } from "../fin/intelligence/truth.js";

/** Leave at least this long for a corrective rewrite to be worth attempting. */
const FIN_CORRECTION_MIN_MS = 15_000;

/** Used when the support assistant's whole reply was a vendor self-introduction. */
const SUPPORT_INTRODUCTION =
  "I'm PulsePay's in-app assistant. Tell me what you need help with on your account.";

export interface AssistantReply {
  reply: string;
  degraded: boolean;
  reason?: string;
  provider?: string;
  model?: string;
  /** The reply check for a Fin turn: what was found and what was done about it. */
  verification?: FinVerification;
  /** Sentences already released to the client while the reply was being written. */
  streamedSentences?: string[];
}

export interface FinVerification {
  firstDraft: TruthReport;
  corrected: boolean;
  /** The model's reply was replaced with one built only from the calculated analysis. */
  replacedWithAnalysis: boolean;
  final: TruthReport;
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
  /** Bedrock model override for this request. Other providers use their configured model. */
  model?: string;
  /**
   * Receive the text as it is written. Once any text has been delivered, a failure is not retried on
   * the next provider: that would splice two different answers together.
   */
  onDelta?: (text: string) => void;
}): Promise<AITextResponse> {
  const chain = providerChain();
  let lastError: AIError | null = null;
  let delivered = false;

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

      const request = {
        task: params.task,
        systemPrompt: params.systemPrompt,
        messages: params.messages,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(params.model && name === "bedrock" ? { model: params.model } : {}),
      };
      if (params.onDelta && provider.generateTextStream) {
        const onDelta = params.onDelta;
        return await provider.generateTextStream(request, (t) => {
          delivered = true;
          onDelta(t);
        });
      }
      const whole = await provider.generateText(request);
      // A provider that cannot stream still feeds the stream, all at once.
      if (params.onDelta) {
        delivered = true;
        params.onDelta(whole.text);
      }
      return whole;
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
      if (delivered) break;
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
- Answer in the language the note on the customer's message names. Speak Nigerian Pidgin only when it says Pidgin; otherwise speak English, even if the transcript contains a word that sounds like Pidgin.`;

/**
 * Releases a reply sentence by sentence while the model writes it.
 *
 * A sentence goes out only when it is complete, cleaned the way the whole reply will be (no emoji,
 * no markdown), not an identity leak, and passes `ok` (the reply check). A sentence that looks like a
 * trailing offer ("Would you like me to…?") is held until another follows it, because the final
 * polish removes such a sentence when it is the last. The first sentence that fails a check stops
 * the stream for good.
 */
export function createSentenceStreamer(emit: (s: string) => void, ok: (s: string) => boolean) {
  const splitter = new SentenceSplitter();
  const emitted: string[] = [];
  let held: string[] = [];
  let broken = false;
  const release = (s: string) => {
    emitted.push(s);
    try {
      emit(s);
    } catch {}
  };
  const handle = (raw: string, isLast: boolean) => {
    if (broken) return;
    const clean = stripMarkup(stripEmoji(raw).text).text.trim();
    if (!clean) return;
    if (isIdentityLeak(clean) || !ok(clean)) {
      broken = true;
      held = [];
      return;
    }
    if (stripTrailingOffer(`x. ${clean}`).stripped) {
      held.push(clean);
      return;
    }
    for (const h of held) release(h);
    held = [];
    void isLast;
    release(clean);
  };
  return {
    emitted,
    push: (delta: string) => {
      if (broken) return;
      for (const s of splitter.push(delta)) handle(s, false);
    },
    end: () => {
      for (const s of splitter.flush()) handle(s, true);
      // Offer-like sentences still held at the end are left for the final reply to decide.
      held = [];
    },
    get broken() {
      return broken;
    },
  };
}

/** Whether a reply asks the customer for something, as a question or as a request ("Tell me each debt…"). */
export function asksForInformation(reply: string): boolean {
  return /\?|\b(?:tell me|let me know|i need (?:to know|a few|some|the|these|those|your)|share (?:with me|your|the|each)|send me|give me (?:the|your))\b/i.test(reply);
}

/** Remove a "How I worked this out" section the model wrote itself, from its heading to the end. */
export function stripModelProvenance(reply: string): string {
  const m = /(?:^|\n)[ \t]*(?:#+\s*)?(?:\*\*)?how i worked (?:this|it) out:?(?:\*\*)?:?[ \t]*\n/i.exec(reply);
  return m ? reply.slice(0, m.index).trimEnd() : reply;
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
    /** The calculated analysis for this message (fin/intelligence). Its prompt section is in context.turnInstructions. */
    brief?: PlanningBrief | null;
    /** Bedrock model chosen for this turn by fin/intelligence/routing.ts. */
    model?: string;
    /**
     * Receive the reply sentence by sentence while it is written, so speech can start early. Each
     * sentence is released only after it passes the same checks as the whole reply (traceable
     * figures, no false claim of success, no vendor identity). The first sentence that fails stops
     * the stream; the corrected reply then arrives as the final reply.
     */
    onSentence?: (text: string) => void;
  }): Promise<AssistantReply> {
    const { text: safeMessage, redactions } = prepareForModel(params.message);
    if (redactions.length) {
      console.warn(`[AI] redacted from Fin input: ${redactions.join(", ")}`);
    }
    const brief = params.brief ?? null;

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
      const groundedAffordability = buildGroundedAffordabilityReply(params.context, safeMessage);
      const customerText = messages.filter((m) => m.role === "user").map((m) => m.text);
      const streamGrounding = [safeSystemPrompt, safeMessage, ...customerText];
      // When the reply is the grounded affordability answer, the model's words are not used, so none
      // of them may be streamed.
      const streamer = params.onSentence && !groundedAffordability
        ? createSentenceStreamer(params.onSentence, (sentence) =>
            verifyReply({
              reply: sentence,
              groundingText: streamGrounding,
              customerText,
              extraFigures: brief?.figures ?? [],
              hasConfirmedActions: Boolean(params.context.completedActions?.length),
            }).ok,
          )
        : null;

      let response = await generateWithChain({
        task: "fin",
        systemPrompt: safeSystemPrompt,
        messages,
        operation: "analyzeFinancialData",
        deadlineAt: providerDeadlineAt,
        model: params.model,
        ...(streamer ? { onDelta: streamer.push } : {}),
      });
      streamer?.end();
      const finish = (text: string) => {
        const cleaned = text.replace(/\[ESCALATE\]\s*$/i, "").trim();
        const { text: polishedDraft, report } = polishFinReply(groundedAffordability ?? cleaned);
        const identity = guardAssistantIdentity(polishedDraft);
        if (identity.replaced) {
          console.warn(`[Fin] reply described Fin as a vendor's product (model ${response.model}) — replaced`);
        }
        if (report.selfCorrected || report.bulletCount > 5) {
          console.warn(
            `[Fin] reply broke the voice standard — selfCorrected=${report.selfCorrected} bullets=${report.bulletCount}`,
          );
        }
        return identity.text;
      };

      /*
       * The reply check. Every naira figure must trace to the records, the calculated analysis, the
       * knowledge entries or the customer's own words, and nothing may be claimed as done that was
       * not. One rewrite is asked for if time allows. A planning reply that still fails is replaced
       * by one written from the analysis alone; any other reply is kept and the failure logged.
       */
      const grounding = [
        safeSystemPrompt,
        safeMessage,
        ...messages.filter((m) => m.role === "user").map((m) => m.text),
      ];
      const check = (text: string) =>
        verifyReply({
          reply: text,
          groundingText: grounding,
          customerText: messages.filter((m) => m.role === "user").map((m) => m.text),
          extraFigures: brief?.figures ?? [],
          hasConfirmedActions: Boolean(params.context.completedActions?.length),
        });

      let reply = finish(response.text);
      const firstDraft = check(reply);
      let final = firstDraft;
      let corrected = false;
      let replacedWithAnalysis = false;
      if (!firstDraft.ok && !groundedAffordability) {
        const remaining = providerDeadlineAt - Date.now();
        // A rewrite costs a second model call. It is spent where the check is reliable: a planning
        // reply whose figures were all prepared, or any claim that something was done. An ordinary
        // reply that adds up its own records (a total for a week, say) is kept and logged instead.
        // A knowledge answer counts too: a model quoting NDIC cover as "₦500,000" (the old limit) when
        // the verified entry says otherwise was measured in the live evaluation.
        const worthRewriting =
          firstDraft.falseSuccessClaims.length > 0 ||
          Boolean(brief && (brief.calculations.length || brief.blocking || brief.knowledge.length));
        if (worthRewriting && remaining > FIN_CORRECTION_MIN_MS) {
          try {
            response = await generateWithChain({
              task: "fin",
              systemPrompt: safeSystemPrompt,
              messages: [
                ...messages,
                { role: "assistant", text: reply },
                { role: "user", text: `(Note from PulsePay, not the customer: ${correctionNote(firstDraft)} Reply to the customer's previous message again.)` },
              ],
              operation: "analyzeFinancialData.correction",
              deadlineAt: providerDeadlineAt,
              model: params.model,
            });
            const retry = finish(response.text);
            const retryCheck = check(retry);
            corrected = true;
            if (retryCheck.ok || retryCheck.unverifiedFigures.length < firstDraft.unverifiedFigures.length) {
              reply = retry;
              final = retryCheck;
            }
          } catch (err) {
            console.warn(`[Fin] corrective rewrite failed: ${(err as Error)?.message}`);
          }
        }
        if (!final.ok && brief && (brief.calculations.length || brief.blocking)) {
          reply = renderBriefReply(brief);
          final = check(reply);
          replacedWithAnalysis = true;
        }
        console.warn(
          `[Fin] reply check: unverified=${firstDraft.unverifiedFigures.length} claims=${firstDraft.falseSuccessClaims.length} ` +
            `corrected=${corrected} replaced=${replacedWithAnalysis} finalOk=${final.ok} model=${response.model}`,
        );
      }

      // A plan that needs answers first must actually ask for them.
      if (brief?.blocking && !asksForInformation(reply)) {
        reply = `${reply}\n\nTo work this out properly I need to know: ${brief.questions.join(" ")}`;
      }
      if (brief && !params.voice) {
        const note = provenanceNote(brief);
        // The model sometimes imitates the note and writes its own; the customer should see one.
        if (note) reply = stripModelProvenance(reply) + note;
      }

      return {
        reply,
        degraded: false,
        provider: response.provider,
        model: response.model,
        verification: { firstDraft, corrected, replacedWithAnalysis, final },
        ...(streamer ? { streamedSentences: streamer.emitted } : {}),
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
