import { AIService } from "../../ai/index.js";
import { premiumVipGrantFrom } from "../../limits.js";
import { findCuratedAnswers, recordCuratedUse } from "../kbLookup.js";
import type { VerifiedKnowledge } from "./triage.js";

export interface AssistantTurn {
  role: "user" | "assistant";
  text: string;
}

export interface AssistantOutcome {
  reply: string;
  handover: boolean;
  degraded: boolean;
  verifiedKnowledge: VerifiedKnowledge[];
}

const TIER_NAMES: Record<number, string> = {
  0: "Unverified",
  1: "Tier 1 (BVN verified)",
  2: "Tier 2 — Pro (Full KYC)",
  3: "Tier 3 — Premium",
};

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

  const curated = await findCuratedAnswers(message);

  const result = await AIService.askGeneralAssistant({
    message,
    context: contextFor(params.user),
    isAuthenticated: true,
    curatedAnswers: curated.text,
    history: params.history,
  });

  if (!result.degraded) recordCuratedUse(curated.selected);

  const handover = /\[HANDOVER\]\s*$/i.test(result.reply);
  return {
    reply: result.reply.replace(/\[HANDOVER\]\s*$/i, "").trim(),
    handover,
    degraded: result.degraded,
    verifiedKnowledge: curated.selected.map(({ entry }) => ({
      id: entry.id,
      question: entry.question,
      answer: entry.answer,
      category: entry.category ?? null,
    })),
  };
}
