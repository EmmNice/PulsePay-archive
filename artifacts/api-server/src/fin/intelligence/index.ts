/*
 * Fin's financial intelligence, assembled for one message.
 *
 *   profile.ts    who the customer is financially, with the source of every figure
 *   planner.ts    what the question needs; deterministic calculations; what is missing
 *   knowledge/    curated, sourced, dated financial knowledge
 *   brief.ts      the analysis as a prompt section, a fallback reply, and a provenance note
 *   truth.ts      the reply check: no untraceable figures, no false claims of success
 *   routing.ts    which model answers
 *
 * Everything here is pure except for the inputs the route already reads, so it runs the same in
 * the chat route, the tests and the benchmark.
 */

import type { FinancialContext } from "../../ai/prompts/fin.js";
import type { StoredDebt } from "../debts.js";
import { renderBriefForPrompt } from "./brief.js";
import { planForMessage, type PlanningBrief } from "./planner.js";
import { buildFinancialProfile, type FinancialProfile } from "./profile.js";

export interface FinIntelligence {
  profile: FinancialProfile;
  brief: PlanningBrief;
  promptSection: string;
}

export function prepareFinIntelligence(params: {
  message: string;
  context: FinancialContext;
  statedMonthlyIncome?: number | null;
  debts?: readonly StoredDebt[];
  now?: Date;
}): FinIntelligence {
  const profile = buildFinancialProfile(params.context, {
    statedMonthlyIncome: params.statedMonthlyIncome ?? null,
    debts: params.debts ?? [],
  });
  const brief = planForMessage(params.message, profile, { now: params.now });
  return { profile, brief, promptSection: renderBriefForPrompt(brief) };
}

export type { PlanningBrief } from "./planner.js";
export type { FinancialProfile } from "./profile.js";
