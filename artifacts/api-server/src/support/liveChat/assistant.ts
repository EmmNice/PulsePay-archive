/**
 * Asking the assistant for a reply.
 *
 * Lifted out of the chat route so that the route, the session endpoints and anything added later all
 * get the same context block, the same curated-answer lookup and the same handover detection. It was
 * inline in one handler, which is why a second entry point would have quietly had none of it.
 *
 * Knows nothing about sessions, transports or storage: it is handed the conversation and returns
 * text plus whether a person is needed.
 */
import { AIService } from "../../ai/index.js";
import { premiumVipGrantFrom } from "../../limits.js";
import { findCuratedAnswers, recordCuratedUse } from "../kbLookup.js";

export interface AssistantTurn {
  role: "user" | "assistant";
  text: string;
}

export interface AssistantOutcome {
  reply: string;
  /** The model judged this needs a person. */
  handover: boolean;
  /** No model answered; `reply` is the safe fallback sentence. */
  degraded: boolean;
}

const TIER_NAMES: Record<number, string> = {
  0: "Unverified",
  1: "Tier 1 (BVN verified)",
  2: "Tier 2 — Pro (Full KYC)",
  3: "Tier 3 — Premium",
};

/**
 * The one-line account summary the assistant is given.
 *
 * Grant-aware: without it the line read "Tier 3 — Premium" for a customer holding a ₦5,000,000
 * grant, and the assistant would then explain the ₦2,000,000 tier limit to somebody who does not
 * have it.
 */
export function contextFor(user: any): string {
  const kycLine = premiumVipGrantFrom(user) !== null
    ? "Ultimate (Tier 3 with compliance-approved raised limits — up to ₦5,000,000 daily)"
    : (TIER_NAMES[user?.kycTier ?? 0] ?? "Unverified");

  return [
    `User: ${user?.firstName || "User"}`,
    `KYC: ${kycLine}`,
    `BVN verified: ${user?.bvnVerified ? "Yes" : "No"}`,
    `NIN verified: ${user?.ninVerified ? "Yes" : "No"}`,
  ].join(" | ");
}

export async function assistantReply(params: {
  user: any;
  message: string;
  history: AssistantTurn[];
}): Promise<AssistantOutcome> {
  const message = params.message.trim();

  /*
   * Curated answers outrank the built-in documentation, because support wrote them precisely where
   * the built-in text was wrong. Never throws: a corpus that cannot be read degrades to the built-in
   * knowledge, which is what the assistant had before the corpus existed.
   */
  const curated = await findCuratedAnswers(message);

  const result = await AIService.askGeneralAssistant({
    message,
    context: contextFor(params.user),
    isAuthenticated: true,
    curatedAnswers: curated.text,
    history: params.history,
  });

  // Analytics only, and only when a model actually answered: an entry that fed a failed reply was
  // not "served". Fire-and-forget by design.
  if (!result.degraded) recordCuratedUse(curated.selected);

  const handover = /\[HANDOVER\]\s*$/i.test(result.reply);
  return {
    reply: result.reply.replace(/\[HANDOVER\]\s*$/i, "").trim(),
    handover,
    degraded: result.degraded,
  };
}
